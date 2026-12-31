require("dotenv").config();

const crypto = require("crypto");
const express = require("express");
const { Pool } = require("pg");
const Alexa = require("ask-sdk-core");
const { ExpressAdapter } = require("ask-sdk-express-adapter");

const app = express();

const PORT = process.env.PORT || 3000;
const BASE_URL = "https://soundcloud-voice-assistant.onrender.com";
const SOUNDCLOUD_REDIRECT_URI = `${BASE_URL}/auth/callback`;

const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false }
});

// =====================================================
// DIAGNOSE: EINGEHENDE HTTP-ANFRAGEN
// =====================================================

app.use((req, res, next) => {
    const timestamp = new Date().toISOString();

    console.log("[HTTP REQUEST]", JSON.stringify({
        timestamp,
        method: req.method,
        path: req.path,
        queryParameterNames: Object.keys(req.query || {}),
        contentType: req.headers["content-type"] || null,
        userAgent: req.headers["user-agent"] || null
    }));

    res.on("finish", () => {
        console.log("[HTTP RESPONSE]", JSON.stringify({
            timestamp: new Date().toISOString(),
            method: req.method,
            path: req.path,
            status: res.statusCode
        }));
    });

    next();
});

// =====================================================
// HILFSFUNKTIONEN
// =====================================================

function hash(value) {
    return crypto.createHash("sha256").update(value).digest("hex");
}

function randomToken(bytes = 32) {
    return crypto.randomBytes(bytes).toString("hex");
}

function pkceChallenge(verifier) {
    return crypto.createHash("sha256")
        .update(verifier)
        .digest("base64url");
}

function verifyPKCE(verifier, challenge) {
    return pkceChallenge(verifier) === challenge;
}

function htmlPage(title, message, form = "") {
    return `<!doctype html>
<html lang="de">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>
body{font-family:Arial,sans-serif;max-width:480px;margin:50px auto;padding:20px;line-height:1.5}
button{background:#ff5500;color:white;border:0;padding:14px 22px;border-radius:8px;font-size:16px}
</style>
</head>
<body>
<h2>${title}</h2>
<p>${message}</p>
${form}
</body>
</html>`;
}

function getAllowedRedirects() {
    return (process.env.ALEXA_REDIRECT_URLS || "")
        .split(",")
        .map(value => value.trim())
        .filter(Boolean);
}

function checkBasicAuth(req) {
    const header = req.headers.authorization || "";

    if (!header.startsWith("Basic ")) return false;

    try {
        const decoded = Buffer.from(header.slice(6), "base64").toString();
        const separator = decoded.indexOf(":");

        if (separator < 0) return false;

        const clientId = decoded.slice(0, separator);
        const clientSecret = decoded.slice(separator + 1);

        return clientId === process.env.ALEXA_CLIENT_ID &&
            clientSecret === process.env.ALEXA_CLIENT_SECRET;
    } catch {
        return false;
    }
}

// =====================================================
// SOUNDCLOUD API
// =====================================================

async function soundcloudRequest(path, accessToken) {
    const response = await fetch(`https://api.soundcloud.com${path}`, {
        headers: {
            Accept: "application/json; charset=utf-8",
            Authorization: `OAuth ${accessToken}`
        }
    });

    if (!response.ok) {
        throw new Error(`SoundCloud API Fehler: ${response.status}`);
    }

    return response.json();
}

async function getSoundCloudToken() {
    const result = await pool.query(
        "SELECT * FROM soundcloud_tokens WHERE id = 1"
    );

    if (!result.rows.length) {
        throw new Error("SoundCloud ist noch nicht verbunden.");
    }

    let token = result.rows[0];

    if (Number(token.expires_at) > Date.now() + 60000) {
        return token.access_token;
    }

    const body = new URLSearchParams({
        grant_type: "refresh_token",
        client_id: process.env.SOUNDCLOUD_CLIENT_ID,
        client_secret: process.env.SOUNDCLOUD_CLIENT_SECRET,
        refresh_token: token.refresh_token
    });

    const response = await fetch(
        "https://secure.soundcloud.com/oauth/token",
        {
            method: "POST",
            headers: {
                "Content-Type": "application/x-www-form-urlencoded",
                Accept: "application/json"
            },
            body
        }
    );

    if (!response.ok) {
        throw new Error("SoundCloud Token-Erneuerung fehlgeschlagen.");
    }

    const data = await response.json();

    await pool.query(`
        UPDATE soundcloud_tokens
        SET access_token = $1,
            refresh_token = $2,
            expires_at = $3,
            updated_at = CURRENT_TIMESTAMP
        WHERE id = 1
    `, [
        data.access_token,
        data.refresh_token,
        Date.now() + data.expires_in * 1000
    ]);

    return data.access_token;
}

async function getTrackStream(track, accessToken) {
    const urn = track.urn;

    if (!urn) {
        throw new Error("Track besitzt keine gültige URN.");
    }

    const streams = await soundcloudRequest(
        `/tracks/${encodeURIComponent(urn)}/streams`,
        accessToken
    );

    console.log("[STREAM DEBUG]", JSON.stringify({
    keys: Object.keys(streams || {}),
    hls_aac_160_url: Boolean(streams?.hls_aac_160_url),
    transcodings: streams?.transcodings?.map(item => ({
        url: item.url,
        protocol: item.format?.protocol,
        mime_type: item.format?.mime_type
    }))
}, null, 2));

const candidates = [];

// 1. HLS AAC – bisher bevorzugtes Format
if (streams.hls_aac_160_url) {
    candidates.push({
        url: streams.hls_aac_160_url,
        format: "HLS AAC 160"
    });
}

// 2. HLS MP3
if (streams.hls_mp3_128_url) {
    candidates.push({
        url: streams.hls_mp3_128_url,
        format: "HLS MP3 128"
    });
}

// 3. Weitere vollständige HLS-Transcodings
if (Array.isArray(streams.transcodings)) {
    for (const item of streams.transcodings) {
        if (
            item.format?.protocol === "hls" &&
            item.url &&
            !candidates.some(candidate => candidate.url === item.url)
        ) {
            candidates.push({
                url: item.url,
                format: item.format?.mime_type || "HLS"
            });
        }
    }
}

if (!candidates.length) {
    throw new Error("Kein geeigneter vollständiger Stream verfügbar.");
}

let finalUrl = null;

for (const candidate of candidates) {
    try {
        console.log("[STREAM] Teste Format:", candidate.format);

        const response = await fetch(candidate.url, {
            method: "GET",
            headers: {
                "Authorization": `OAuth ${accessToken}`,
                "Accept": "*/*"
            },
            redirect: "follow"
        });

        const resolvedUrl = response.url;
        const contentType = response.headers.get("content-type");

        await response.body?.cancel();

        if (
            response.ok &&
            new URL(resolvedUrl).hostname !== "api.soundcloud.com" &&
            contentType?.includes("mpegurl")
        ) {
            finalUrl = resolvedUrl;

            console.log("[STREAM] Format erfolgreich:", {
                format: candidate.format,
                contentType,
                hostname: new URL(finalUrl).hostname
            });

            break;
        }

        console.log("[STREAM] Format nicht verwendbar:", candidate.format);

    } catch (error) {
        console.log("[STREAM] Format fehlgeschlagen:", {
            format: candidate.format,
            error: error.message
        });
    }
}

if (!finalUrl) {
    throw new Error("Kein verwendbarer HLS-Stream gefunden.");
}

return finalUrl;

if (!streamUrl && Array.isArray(streams.transcodings)) {
    const hls = streams.transcodings.find(item =>
        item.format?.protocol === "hls"
    );

    if (hls) {
        streamUrl = hls.url;
    }
}
    if (!streamUrl) {
        throw new Error("Kein geeigneter HLS-Stream verfügbar.");
    }

    console.log("[STREAM] Löse SoundCloud-Stream auf.");

    const streamResponse = await fetch(streamUrl, {
        method: "GET",
        headers: {
            "Authorization": `OAuth ${accessToken}`,
            "Accept": "*/*"
        },
        redirect: "follow"
    });

    
}

function normalizeTracks(data) {
    if (Array.isArray(data)) return data;

    if (Array.isArray(data.collection)) {
        return data.collection.map(item => item.track || item);
    }

    return [];
}

// =====================================================
// ALEXA ACCOUNT LINKING
// =====================================================

async function getLinkedAccessToken(handlerInput) {
    const token = handlerInput.requestEnvelope
        .context?.System?.user?.accessToken;

    if (!token) return null;

    const result = await pool.query(
        "SELECT access_token_hash FROM alexa_tokens WHERE access_token_hash = $1 AND expires_at > $2",
        [hash(token), Date.now()]
    );

    return result.rows.length ? token : null;
}

// =====================================================
// MUSIKWIEDERGABE
// =====================================================

async function playTrack(handlerInput, track, resolvedStreamUrl = null) {
    const accessToken = await getLinkedAccessToken(handlerInput);

    if (!accessToken) {
        return handlerInput.responseBuilder
            .speak("Bitte verbinde zuerst dein SoundCloud-Konto mit Alexa.")
            .getResponse();
    }

    const soundcloudToken = await getSoundCloudToken();
   const streamUrl = resolvedStreamUrl || await getTrackStream(track, soundcloudToken);

    const title = track.title || "Unbekannter Titel";
    const artist = track.user?.username || "SoundCloud";

    const response = handlerInput.responseBuilder
        .speak(`Ich spiele ${title} von ${artist}.`)
        .addAudioPlayerPlayDirective(
            "REPLACE_ALL",
            streamUrl,
            String(track.urn),
            0,
            null,
            {
                title,
                subtitle: artist
            }
        )
        .getResponse();
    
    response.shouldEndSession = true;
    
    console.log("[AUDIO] Play-Direktive erstellt", {
        title,
        artist,
        streamUrlPresent: Boolean(streamUrl)
    });

    return response;
}
// =====================================================
// ALEXA HANDLER
// =====================================================

const LaunchRequestHandler = {
    canHandle(input) {
        return Alexa.getRequestType(input.requestEnvelope) === "LaunchRequest";
    },
    handle(input) {
        console.log("[ALEXA] LaunchRequest");

        return input.responseBuilder
            .speak("Willkommen bei deinem SoundCloud Musikassistenten. Was möchtest du hören?")
            .reprompt("Du kannst sagen: Spiele meine Likes.")
            .getResponse();
    }
};

async function skipPlaylistTrack(handlerInput, direction) {
    const userId =
        handlerInput.requestEnvelope.context.System.user.userId;

    const currentToken =
        handlerInput.requestEnvelope.context.AudioPlayer?.token;

console.log("[PLAYLIST CONTROL] Token-Diagnose:", {
    currentToken,
    audioPlayerContext: handlerInput.requestEnvelope.context.AudioPlayer,
    requestType: Alexa.getRequestType(handlerInput.requestEnvelope)
});
    
    if (!currentToken) {
        return handlerInput.responseBuilder
            .speak("Ich kann den aktuellen Titel gerade nicht erkennen.")
            .getResponse();
    }

    const result = await pool.query(
        `SELECT tracks FROM alexa_playlists WHERE user_id = $1`,
        [userId]
    );

    if (!result.rows.length) {
        return handlerInput.responseBuilder
            .speak("Es läuft momentan keine gespeicherte Playlist.")
            .getResponse();
    }

    const tracks = result.rows[0].tracks;

    const currentIndex = tracks.findIndex(
        track => String(track.urn) === String(currentToken)
    );

    if (currentIndex === -1) {
        return handlerInput.responseBuilder
            .speak("Den aktuellen Titel konnte ich nicht in deiner Playlist finden.")
            .getResponse();
    }

    const token = await getSoundCloudToken();

    for (
        let i = currentIndex + direction;
        i >= 0 && i < tracks.length;
        i += direction
    ) {
        const track = tracks[i];

        try {
            console.log("[PLAYLIST CONTROL] Prüfe:", track.title);

            const streamUrl = await getTrackStream(track, token);

            await pool.query(
                `UPDATE alexa_playlists
                 SET current_index = $1,
                     last_enqueued_from_token = NULL,
                     updated_at = CURRENT_TIMESTAMP
                 WHERE user_id = $2`,
                [i + 1, userId]
            );

            console.log("[PLAYLIST CONTROL] Spiele:", track.title);

            return handlerInput.responseBuilder
    .addAudioPlayerPlayDirective(
        "REPLACE_ALL",
        streamUrl,
        String(track.urn),
        0,
        null,
        {
            title: track.title || "Unbekannter Titel",
            subtitle: track.user?.username || "SoundCloud"
        }
    )
    .getResponse();

        } catch (error) {
            console.log(
                "[PLAYLIST CONTROL] Überspringe:",
                track.title,
                error.message
            );
        }
    }

    return handlerInput.responseBuilder
        .speak(
            direction === 1
                ? "Das Ende deiner Likes ist erreicht."
                : "Du bist bereits beim ersten Titel."
        )
        .getResponse();
}

const PlayLikesIntentHandler = {
    canHandle(input) {
        return Alexa.getRequestType(input.requestEnvelope) === "IntentRequest" &&
            Alexa.getIntentName(input.requestEnvelope) === "PlayLikesIntent";
    },

    async handle(input) {
        console.log("[ALEXA] PlayLikesIntent");

        const linkedToken = await getLinkedAccessToken(input);

        if (!linkedToken) {
            return input.responseBuilder
                .speak("Bitte verbinde zuerst dein SoundCloud-Konto.")
                .getResponse();
        }

        const userId = input.requestEnvelope.context.System.user.userId;
        const token = await getSoundCloudToken();

        const data = await soundcloudRequest(
            "/me/likes/tracks?limit=20&linked_partitioning=true",
            token
        );

        const tracks = normalizeTracks(data);

        if (!tracks.length) {
            return input.responseBuilder
                .speak("Ich konnte keine gelikten Songs finden.")
                .getResponse();
        }

        for (let i = 0; i < tracks.length; i++) {
            const track = tracks[i];

            try {
                console.log("[LIKES] Prüfe:", track.title);

                const streamUrl = await getTrackStream(track, token);

                console.log("[LIKES] Abspielbarer Song gefunden:", track.title);

                await pool.query(
                    `INSERT INTO alexa_playlists
                        (user_id, tracks, current_index, last_enqueued_from_token)
                     VALUES ($1, $2::jsonb, $3, NULL)
                     ON CONFLICT (user_id)
                     DO UPDATE SET
                        tracks = EXCLUDED.tracks,
                        current_index = EXCLUDED.current_index,
                        last_enqueued_from_token = NULL,
                        updated_at = CURRENT_TIMESTAMP`,
                    [userId, JSON.stringify(tracks), i + 1]
                );

                console.log("[PLAYLIST] Gespeichert:", {
                    totalTracks: tracks.length,
                    currentTrack: track.title,
                    nextIndex: i + 1
                });

                return playTrack(input, track, streamUrl);

            } catch (error) {
                console.log(
                    "[LIKES] Überspringe nicht abspielbaren Song:",
                    track.title,
                    error.message
                );
            }
        }

        return input.responseBuilder
            .speak("Leider konnte ich unter deinen Likes keinen direkt abspielbaren Song finden.")
            .getResponse();
    }
};

const PlayTrackIntentHandler = {
    canHandle(input) {
        return Alexa.getRequestType(input.requestEnvelope) === "IntentRequest" &&
            Alexa.getIntentName(input.requestEnvelope) === "PlayTrackIntent";
    },
    async handle(input) {
        console.log("[ALEXA] PlayTrackIntent");

        const linkedToken = await getLinkedAccessToken(input);

        if (!linkedToken) {
            return input.responseBuilder
                .speak("Bitte verbinde zuerst dein SoundCloud-Konto.")
                .getResponse();
        }

        const query = Alexa.getSlotValue(
            input.requestEnvelope,
            "trackQuery"
        );

        if (!query) {
            return input.responseBuilder
                .speak("Welchen Titel möchtest du hören?")
                .getResponse();
        }

        const token = await getSoundCloudToken();

        const data = await soundcloudRequest(
            `/tracks?q=${encodeURIComponent(query)}&access=playable&limit=5`,
            token
        );

        const tracks = normalizeTracks(data);

        if (!tracks.length) {
            return input.responseBuilder
                .speak("Ich konnte diesen Titel nicht finden.")
                .getResponse();
        }

        return playTrack(input, tracks[0]);
    }
};

const StopIntentHandler = {
    canHandle(input) {
        return Alexa.getRequestType(input.requestEnvelope) === "IntentRequest" &&
            [
                "AMAZON.StopIntent",
                "AMAZON.CancelIntent"
            ].includes(Alexa.getIntentName(input.requestEnvelope));
    },
    handle(input) {
        return input.responseBuilder
            .addAudioPlayerStopDirective()
            .speak("Wiedergabe beendet.")
            .getResponse();
    }
};

const HelpIntentHandler = {
    canHandle(input) {
        return Alexa.getRequestType(input.requestEnvelope) === "IntentRequest" &&
            Alexa.getIntentName(input.requestEnvelope) === "AMAZON.HelpIntent";
    },
    handle(input) {
        return input.responseBuilder
            .speak("Du kannst sagen: Spiele meine Likes oder spiele einen bestimmten Song.")
            .getResponse();
    }
};

const PlaybackStoppedHandler = {
    canHandle(input) {
        const requestType = Alexa.getRequestType(input.requestEnvelope);

        return requestType === "AudioPlayer.PlaybackStopped" ||
            requestType === "PlaybackController.PauseCommand" ||
            requestType === "PlaybackController.StopCommand";
    },

    handle(input) {
        const requestType = Alexa.getRequestType(input.requestEnvelope);

        console.log("[AUDIO EVENT] PlaybackStopped / Controller:", requestType);

        if (requestType === "AudioPlayer.PlaybackStopped") {
            return input.responseBuilder.getResponse();
        }

        return input.responseBuilder
            .addAudioPlayerStopDirective()
            .getResponse();
    }
};
const FallbackIntentHandler = {
    canHandle(input) {
        return Alexa.getRequestType(input.requestEnvelope) === "IntentRequest" &&
            Alexa.getIntentName(input.requestEnvelope) === "AMAZON.FallbackIntent";
    },

    handle(input) {
        console.log("[ALEXA] FallbackIntent");

        return input.responseBuilder
            .speak("Das habe ich nicht verstanden. Du kannst sagen: Spiele meine Likes oder spiele einen bestimmten Song.")
            .reprompt("Welchen Song möchtest du hören?")
            .getResponse();
    }
};
const ErrorHandler = {
    canHandle() {
        return true;
    },

    handle(input, error) {
        const request = input.requestEnvelope.request;

        console.error("[ALEXA ERROR]", error);

        console.error("[UNKNOWN REQUEST]", JSON.stringify({
            type: request.type,
            intent: request.intent?.name,
            slots: request.intent?.slots,
            requestId: request.requestId
        }, null, 2));

        return input.responseBuilder
            .speak("Diese Anfrage kann ich momentan nicht verarbeiten.")
            .getResponse();
    }
};
const AudioPlaybackStartedHandler = {
    canHandle(handlerInput) {
        return Alexa.getRequestType(handlerInput.requestEnvelope) ===
            "AudioPlayer.PlaybackStarted";
    },
    handle(handlerInput) {
        console.log("[AUDIO EVENT] PlaybackStarted");
        return handlerInput.responseBuilder.getResponse();
    }
};

const AudioPlaybackNearlyFinishedHandler = {
    canHandle(handlerInput) {
        return Alexa.getRequestType(handlerInput.requestEnvelope) ===
            "AudioPlayer.PlaybackNearlyFinished";
    },

    async handle(handlerInput) {
        console.log("[AUDIO EVENT] PlaybackNearlyFinished");

        const userId =
            handlerInput.requestEnvelope.context.System.user.userId;

        const currentToken =
            handlerInput.requestEnvelope.request.token;

        if (!userId || !currentToken) {
            console.log("[PLAYLIST] Benutzer oder Token fehlt");
            return handlerInput.responseBuilder.getResponse();
        }

        try {
            const result = await pool.query(
                `SELECT tracks, current_index, last_enqueued_from_token
                 FROM alexa_playlists
                 WHERE user_id = $1`,
                [userId]
            );

            if (!result.rows.length) {
                console.log("[PLAYLIST] Keine Playlist gefunden");
                return handlerInput.responseBuilder.getResponse();
            }

            const playlist = result.rows[0];
            const tracks = playlist.tracks;

            if (playlist.last_enqueued_from_token === currentToken) {
                console.log("[PLAYLIST] Nächster Song bereits eingereiht");
                return handlerInput.responseBuilder.getResponse();
            }

            const token = await getSoundCloudToken();

            for (
                let i = playlist.current_index;
                i < tracks.length;
                i++
            ) {
                const track = tracks[i];

                try {
                    console.log("[PLAYLIST] Prüfe nächsten Song:", track.title);

                    const streamUrl = await getTrackStream(track, token);

                    const artist = track.user?.username || "SoundCloud";
                    const title = track.title || "Unbekannter Titel";

                    const update = await pool.query(
                        `UPDATE alexa_playlists
                         SET current_index = $1,
                             last_enqueued_from_token = $2,
                             updated_at = CURRENT_TIMESTAMP
                         WHERE user_id = $3
                           AND last_enqueued_from_token IS DISTINCT FROM $2`,
                        [i + 1, currentToken, userId]
                    );

                    if (update.rowCount === 0) {
                        console.log("[PLAYLIST] Bereits eingereiht");
                        return handlerInput.responseBuilder.getResponse();
                    }

                    console.log("[PLAYLIST] Reihe Song ein:", title);

                    return handlerInput.responseBuilder
                        .addAudioPlayerPlayDirective(
                            "ENQUEUE",
                            streamUrl,
                            String(track.urn),
                            0,
                            currentToken,
                            {
                                title,
                                subtitle: artist
                            }
                        )
                        .getResponse();

                } catch (error) {
                    console.log(
                        "[PLAYLIST] Überspringe:",
                        track.title,
                        error.message
                    );
                }
            }

            console.log("[PLAYLIST] Ende der Like-Liste erreicht");

        } catch (error) {
            console.error("[PLAYLIST ERROR]", error);
        }

        return handlerInput.responseBuilder.getResponse();
    }
};

const AudioPlaybackFinishedHandler = {
    canHandle(handlerInput) {
        return Alexa.getRequestType(handlerInput.requestEnvelope) ===
            "AudioPlayer.PlaybackFinished";
    },

    handle(handlerInput) {
        console.log("[AUDIO EVENT] PlaybackFinished");

        return handlerInput.responseBuilder.getResponse();
    }
};

const AudioPlaybackFailedHandler = {
    canHandle(handlerInput) {
        return Alexa.getRequestType(handlerInput.requestEnvelope) ===
            "AudioPlayer.PlaybackFailed";
    },

    async handle(handlerInput) {
        const request = handlerInput.requestEnvelope.request;

        console.error("[AUDIO EVENT] PlaybackFailed", {
            token: request.token,
            error: request.error,
            currentPlaybackState: request.currentPlaybackState
        });

        const userId =
            handlerInput.requestEnvelope.context.System.user.userId;

        const failedToken = request.token;

        if (!userId || !failedToken) {
            console.log("[PLAYLIST ERROR] Benutzer oder Token fehlt");
            return handlerInput.responseBuilder.getResponse();
        }

        try {
            const result = await pool.query(
                `SELECT tracks FROM alexa_playlists WHERE user_id = $1`,
                [userId]
            );

            if (!result.rows.length) {
                console.log("[PLAYLIST ERROR] Keine Playlist gefunden");
                return handlerInput.responseBuilder.getResponse();
            }

            const tracks = result.rows[0].tracks;

            const failedIndex = tracks.findIndex(
                track => String(track.urn) === String(failedToken)
            );

            if (failedIndex === -1) {
                console.log("[PLAYLIST ERROR] Titel nicht in Playlist gefunden");
                return handlerInput.responseBuilder.getResponse();
            }

            const token = await getSoundCloudToken();

            for (let i = failedIndex + 1; i < tracks.length; i++) {
                const track = tracks[i];

                try {
                    console.log("[PLAYLIST ERROR] Prüfe nächsten Titel:", track.title);

                    const streamUrl = await getTrackStream(track, token);

                    await pool.query(
                        `UPDATE alexa_playlists
                         SET current_index = $1,
                             last_enqueued_from_token = NULL,
                             updated_at = CURRENT_TIMESTAMP
                         WHERE user_id = $2`,
                        [i + 1, userId]
                    );

                    console.log("[PLAYLIST ERROR] Starte Ersatz:", track.title);

                    return await playTrack(handlerInput, track, streamUrl);

                } catch (error) {
                    console.log(
                        "[PLAYLIST ERROR] Überspringe:",
                        track.title,
                        error.message
                    );
                }
            }

            console.log("[PLAYLIST ERROR] Kein weiterer abspielbarer Titel");

        } catch (error) {
            console.error("[PLAYLIST ERROR]", error);
        }

        return handlerInput.responseBuilder.getResponse();
    }
};
const SystemExceptionHandler = {
    canHandle(handlerInput) {
        return Alexa.getRequestType(handlerInput.requestEnvelope) ===
            "System.ExceptionEncountered";
    },
    handle(handlerInput) {
        const request = handlerInput.requestEnvelope.request;

        console.error("[ALEXA SYSTEM ERROR]", {
            error: request.error,
            cause: request.cause
        });

        return handlerInput.responseBuilder.getResponse();
    }
};

const NextIntentHandler = {
    canHandle(input) {
        return Alexa.getRequestType(input.requestEnvelope) === "IntentRequest" &&
            Alexa.getIntentName(input.requestEnvelope) === "AMAZON.NextIntent";
    },

    async handle(input) {
        console.log("[ALEXA] NextIntent");

        return skipPlaylistTrack(input, 1);
    }
};

const PreviousIntentHandler = {
    canHandle(input) {
        return Alexa.getRequestType(input.requestEnvelope) === "IntentRequest" &&
            Alexa.getIntentName(input.requestEnvelope) === "AMAZON.PreviousIntent";
    },

    async handle(input) {
        console.log("[ALEXA] PreviousIntent");

        return skipPlaylistTrack(input, -1);
    }
};

const skill = Alexa.SkillBuilders.custom()
    .addRequestHandlers(
        LaunchRequestHandler,
        PlayLikesIntentHandler,
        PlayTrackIntentHandler,
        StopIntentHandler,
        HelpIntentHandler,
        PlaybackStoppedHandler,
        AudioPlaybackStartedHandler,
        AudioPlaybackNearlyFinishedHandler,
        AudioPlaybackFinishedHandler,
        AudioPlaybackFailedHandler,
        SystemExceptionHandler,
        FallbackIntentHandler,
        NextIntentHandler,
        PreviousIntentHandler
    )
    .addErrorHandlers(ErrorHandler)
    .create();

const adapter = new ExpressAdapter(skill, true, true);

// =====================================================
// ALEXA AUTHORIZATION ENDPOINT
// =====================================================

app.get("/alexa/authorize", async (req, res) => {
    console.log("[OAUTH AUTHORIZE] Anfrage eingegangen");

    try {
        const {
            client_id,
            redirect_uri,
            response_type,
            state,
            code_challenge,
            code_challenge_method
        } = req.query;

        const allowedRedirects = getAllowedRedirects();

        let redirectHost = null;

        if (typeof redirect_uri === "string") {
            try {
                redirectHost = new URL(redirect_uri).host;
            } catch {
                redirectHost = "INVALID_URL";
            }
        }

        const diagnostics = {
            clientIdPresent: Boolean(client_id),
            clientIdMatches: client_id === process.env.ALEXA_CLIENT_ID,
            redirectUriPresent: Boolean(redirect_uri),
            redirectHost,
            redirectAllowed: typeof redirect_uri === "string" &&
                allowedRedirects.includes(redirect_uri),
            responseType: response_type || null,
            statePresent: Boolean(state),
            codeChallengePresent: Boolean(code_challenge),
            codeChallengeMethod: code_challenge_method || null,
            allowedRedirectCount: allowedRedirects.length
        };

        console.log("[OAUTH AUTHORIZE] Parameterprüfung:", JSON.stringify(diagnostics));

        const errors = [];

        if (client_id !== process.env.ALEXA_CLIENT_ID) {
            errors.push("CLIENT_ID stimmt nicht");
        }

        if (
            typeof redirect_uri !== "string" ||
            !allowedRedirects.includes(redirect_uri)
        ) {
            errors.push("REDIRECT_URI ist nicht freigegeben");
        }

        if (response_type !== "code") {
            errors.push("RESPONSE_TYPE ist nicht code");
        }

        if (!state) {
            errors.push("STATE fehlt");
        }

        if (!code_challenge) {
            errors.push("CODE_CHALLENGE fehlt");
        }

        if (code_challenge_method !== "S256") {
            errors.push("CODE_CHALLENGE_METHOD ist nicht S256");
        }

        if (errors.length) {
            console.error("[OAUTH AUTHORIZE] ABGELEHNT:", errors.join(" | "));
            return res.status(400).send("Ungültige Alexa-Anfrage.");
        }

        console.log("[OAUTH AUTHORIZE] Parameter gültig");

        const requestId = randomToken();
        const soundcloudState = randomToken();
        const soundcloudVerifier = randomToken();

        await pool.query(`
            INSERT INTO alexa_pending_auth (
                request_id, client_id, redirect_uri, state,
                code_challenge, code_challenge_method,
                soundcloud_state, soundcloud_verifier, expires_at
            )
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
        `, [
            requestId,
            client_id,
            redirect_uri,
            state,
            code_challenge,
            code_challenge_method,
            soundcloudState,
            soundcloudVerifier,
            Date.now() + 10 * 60 * 1000
        ]);

        console.log("[OAUTH AUTHORIZE] Vorgang in Datenbank gespeichert");

        const url = new URL("https://secure.soundcloud.com/authorize");

        url.searchParams.set("client_id", process.env.SOUNDCLOUD_CLIENT_ID);
        url.searchParams.set("redirect_uri", SOUNDCLOUD_REDIRECT_URI);
        url.searchParams.set("response_type", "code");
        url.searchParams.set("code_challenge", pkceChallenge(soundcloudVerifier));
        url.searchParams.set("code_challenge_method", "S256");
        url.searchParams.set("state", soundcloudState);

        console.log("[OAUTH AUTHORIZE] Weiterleitung zu SoundCloud");

        res.redirect(url.toString());

    } catch (error) {
        console.error("[OAUTH AUTHORIZE] Fehler:", error);
        res.status(500).send("Autorisierung fehlgeschlagen.");
    }
});

// =====================================================
// SOUNDCLOUD CALLBACK
// =====================================================

app.get("/auth/callback", async (req, res) => {
    console.log("[SOUNDCLOUD CALLBACK] Anfrage eingegangen");

    try {
        const { code, state, error } = req.query;

        if (error || !code || !state) {
            console.error("[SOUNDCLOUD CALLBACK] Fehlende Parameter oder OAuth-Fehler");
            return res.status(400).send("SoundCloud-Anmeldung fehlgeschlagen.");
        }

        const pending = await pool.query(`
            SELECT * FROM alexa_pending_auth
            WHERE soundcloud_state = $1 AND expires_at > $2
        `, [state, Date.now()]);

        if (!pending.rows.length) {
            console.error("[SOUNDCLOUD CALLBACK] Kein passender Vorgang gefunden");
            return res.status(400).send("Ungültiger oder abgelaufener Vorgang.");
        }

        const auth = pending.rows[0];

        const body = new URLSearchParams({
            grant_type: "authorization_code",
            client_id: process.env.SOUNDCLOUD_CLIENT_ID,
            client_secret: process.env.SOUNDCLOUD_CLIENT_SECRET,
            redirect_uri: SOUNDCLOUD_REDIRECT_URI,
            code_verifier: auth.soundcloud_verifier,
            code
        });

        const response = await fetch(
            "https://secure.soundcloud.com/oauth/token",
            {
                method: "POST",
                headers: {
                    "Content-Type": "application/x-www-form-urlencoded",
                    Accept: "application/json"
                },
                body
            }
        );

        if (!response.ok) {
            console.error("[SOUNDCLOUD CALLBACK] Token-Fehler:", response.status);
            return res.status(502).send("SoundCloud-Token konnte nicht abgerufen werden.");
        }

        const tokens = await response.json();

        await pool.query(`
            INSERT INTO soundcloud_tokens
                (id, access_token, refresh_token, expires_at)
            VALUES (1,$1,$2,$3)
            ON CONFLICT (id) DO UPDATE SET
                access_token = EXCLUDED.access_token,
                refresh_token = EXCLUDED.refresh_token,
                expires_at = EXCLUDED.expires_at,
                updated_at = CURRENT_TIMESTAMP
        `, [
            tokens.access_token,
            tokens.refresh_token,
            Date.now() + tokens.expires_in * 1000
        ]);

        console.log("[SOUNDCLOUD CALLBACK] SoundCloud-Konto verbunden");

        const form = `
            <form method="POST" action="/alexa/consent">
                <input type="hidden" name="request_id" value="${auth.request_id}">
                <button type="submit">Konto mit Alexa verbinden</button>
            </form>
        `;

        res.send(htmlPage(
            "SoundCloud verbunden",
            "Erlaube jetzt die Verbindung deines SoundCloud-Kontos mit Alexa.",
            form
        ));

    } catch (error) {
        console.error("[SOUNDCLOUD CALLBACK] Fehler:", error);
        res.status(500).send("Anmeldung fehlgeschlagen.");
    }
});

// =====================================================
// CONSENT
// =====================================================

app.post("/alexa/consent", express.urlencoded({ extended: false }), async (req, res) => {
    console.log("[OAUTH CONSENT] Anfrage eingegangen");

    try {
        const { request_id } = req.body;

        const pending = await pool.query(`
            SELECT * FROM alexa_pending_auth
            WHERE request_id = $1 AND expires_at > $2
        `, [request_id, Date.now()]);

        if (!pending.rows.length) {
            return res.status(400).send("Anmeldevorgang abgelaufen.");
        }

        const auth = pending.rows[0];
        const code = randomToken();

        await pool.query(`
            INSERT INTO alexa_auth_codes (
                code_hash, client_id, redirect_uri,
                code_challenge, code_challenge_method, expires_at
            )
            VALUES ($1,$2,$3,$4,$5,$6)
        `, [
            hash(code),
            auth.client_id,
            auth.redirect_uri,
            auth.code_challenge,
            auth.code_challenge_method,
            Date.now() + 5 * 60 * 1000
        ]);

        await pool.query(
            "DELETE FROM alexa_pending_auth WHERE request_id = $1",
            [request_id]
        );

        const redirect = new URL(auth.redirect_uri);
        redirect.searchParams.set("code", code);
        redirect.searchParams.set("state", auth.state);

        console.log("[OAUTH CONSENT] Weiterleitung zurück zu Alexa");

        res.redirect(redirect.toString());

    } catch (error) {
        console.error("[OAUTH CONSENT] Fehler:", error);
        res.status(500).send("Verknüpfung fehlgeschlagen.");
    }
});

// =====================================================
// ALEXA TOKEN ENDPOINT
// =====================================================

app.post("/alexa/token", express.urlencoded({ extended: false }), async (req, res) => {
    console.log("[OAUTH TOKEN] Anfrage eingegangen");

    try {
        if (!checkBasicAuth(req)) {
            console.error("[OAUTH TOKEN] Basic Authentication fehlgeschlagen");
            return res.status(401).json({ error: "invalid_client" });
        }

        const { grant_type } = req.body;

        console.log("[OAUTH TOKEN] Grant Type:", grant_type || "FEHLT");

        // ==========================================
        // AUTHORIZATION CODE
        // ==========================================
        if (grant_type === "authorization_code") {
            const { code, code_verifier, redirect_uri } = req.body;

            if (!code || !code_verifier || !redirect_uri) {
                return res.status(400).json({ error: "invalid_request" });
            }

            const result = await pool.query(`
                SELECT * FROM alexa_auth_codes
                WHERE code_hash = $1
                  AND client_id = $2
                  AND redirect_uri = $3
                  AND expires_at > $4
            `, [
                hash(code),
                process.env.ALEXA_CLIENT_ID,
                redirect_uri,
                Date.now()
            ]);

            if (!result.rows.length) {
                return res.status(400).json({ error: "invalid_grant" });
            }

            const auth = result.rows[0];

            if (!verifyPKCE(code_verifier, auth.code_challenge)) {
                return res.status(400).json({ error: "invalid_grant" });
            }

            await pool.query(
                "DELETE FROM alexa_auth_codes WHERE code_hash = $1",
                [hash(code)]
            );

            const accessToken = randomToken();
            const refreshToken = randomToken();

            await pool.query(`
                INSERT INTO alexa_tokens (
                    access_token_hash,
                    refresh_token_hash,
                    client_id,
                    expires_at
                )
                VALUES ($1, $2, $3, $4)
            `, [
                hash(accessToken),
                hash(refreshToken),
                process.env.ALEXA_CLIENT_ID,
                Date.now() + 3600 * 1000
            ]);

            console.log("[OAUTH TOKEN] Authorization Code erfolgreich eingelöst");

            return res.json({
                access_token: accessToken,
                token_type: "bearer",
                expires_in: 3600,
                refresh_token: refreshToken
            });
        }

        // ==========================================
        // REFRESH TOKEN
        // ==========================================
        if (grant_type === "refresh_token") {
            const { refresh_token } = req.body;

            if (!refresh_token) {
                return res.status(400).json({ error: "invalid_request" });
            }

            const result = await pool.query(`
                SELECT * FROM alexa_tokens
                WHERE refresh_token_hash = $1
                  AND client_id = $2
            `, [
                hash(refresh_token),
                process.env.ALEXA_CLIENT_ID
            ]);

            if (!result.rows.length) {
                console.error("[OAUTH TOKEN] Refresh-Token nicht gefunden");
                return res.status(400).json({ error: "invalid_grant" });
            }

            const accessToken = randomToken();

            await pool.query(`
                UPDATE alexa_tokens
                SET access_token_hash = $1,
                    expires_at = $2
                WHERE refresh_token_hash = $3
                  AND client_id = $4
            `, [
                hash(accessToken),
                Date.now() + 3600 * 1000,
                hash(refresh_token),
                process.env.ALEXA_CLIENT_ID
            ]);

            console.log("[OAUTH TOKEN] Refresh erfolgreich – Refresh-Token beibehalten");

            return res.json({
                access_token: accessToken,
                token_type: "bearer",
                expires_in: 3600,
                refresh_token: refresh_token
            });
        }

        // ==========================================
        // UNSUPPORTED GRANT TYPE
        // ==========================================
        return res.status(400).json({
            error: "unsupported_grant_type"
        });

    } catch (error) {
        console.error("[OAUTH TOKEN] Fehler:", error);

        return res.status(500).json({
            error: "server_error"
        });
    }
});

// =====================================================
// HEALTH CHECK
// =====================================================

app.get("/", (req, res) => {
    res.send("SoundCloud Alexa Skill Server läuft!");
});

app.get("/status", async (req, res) => {
    try {
        await pool.query("SELECT NOW()");

        const tables = await pool.query(`
            SELECT table_name
            FROM information_schema.tables
            WHERE table_schema = 'public'
        `);

        res.json({
            server: "online",
            database: "connected",
            soundcloudCredentials: Boolean(
                process.env.SOUNDCLOUD_CLIENT_ID &&
                process.env.SOUNDCLOUD_CLIENT_SECRET
            ),
            tables: tables.rows.map(row => row.table_name)
        });

    } catch (error) {
        console.error("[STATUS] Fehler:", error);
        res.status(500).json({ server: "online", database: "error" });
    }
});

// =====================================================
// ALEXA SKILL ENDPOINT
// =====================================================

app.post("/", adapter.getRequestHandlers());

// =====================================================
// DATENBANK INITIALISIEREN
// =====================================================

async function initializeDatabase() {
    await pool.query(`
        CREATE TABLE IF NOT EXISTS soundcloud_tokens (
            id INTEGER PRIMARY KEY,
            access_token TEXT NOT NULL,
            refresh_token TEXT NOT NULL,
            expires_at BIGINT NOT NULL,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
    `);

    await pool.query(`
        CREATE TABLE IF NOT EXISTS alexa_auth_codes (
            code_hash TEXT PRIMARY KEY,
            client_id TEXT NOT NULL,
            redirect_uri TEXT NOT NULL,
            code_challenge TEXT NOT NULL,
            code_challenge_method TEXT NOT NULL,
            expires_at BIGINT NOT NULL
        )
    `);

    await pool.query(`
        CREATE TABLE IF NOT EXISTS alexa_tokens (
            access_token_hash TEXT PRIMARY KEY,
            refresh_token_hash TEXT UNIQUE NOT NULL,
            client_id TEXT NOT NULL,
            expires_at BIGINT NOT NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
    `);

    await pool.query(`
        CREATE TABLE IF NOT EXISTS alexa_pending_auth (
            request_id TEXT PRIMARY KEY,
            client_id TEXT NOT NULL,
            redirect_uri TEXT NOT NULL,
            state TEXT NOT NULL,
            code_challenge TEXT NOT NULL,
            code_challenge_method TEXT NOT NULL,
            soundcloud_state TEXT NOT NULL,
            soundcloud_verifier TEXT NOT NULL,
            expires_at BIGINT NOT NULL
        )
    `);
    
    await pool.query(`
        CREATE TABLE IF NOT EXISTS alexa_playlists (
            user_id TEXT PRIMARY KEY,
            tracks JSONB NOT NULL,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
    `);
    
    await pool.query(`
        ALTER TABLE alexa_playlists
        ADD COLUMN IF NOT EXISTS current_index INTEGER NOT NULL DEFAULT 1
    `);
    
    await pool.query(`
        ALTER TABLE alexa_playlists
        ADD COLUMN IF NOT EXISTS last_enqueued_from_token TEXT
    `);

console.log("DATABASE: Playlist-Warteschlange bereit");
console.log("DATABASE: Playlist-Tabelle bereit");
    console.log("DATABASE: OAuth-Tabellen bereit");
}

// =====================================================
// SERVER STARTEN
// =====================================================

initializeDatabase()
    .then(() => {
        app.listen(PORT, () => {
            console.log("Server läuft auf Port " + PORT);
            console.log("HTTP-Diagnose ist aktiviert");
        });
    })
    .catch(error => {
        console.error("Datenbankinitialisierung fehlgeschlagen:", error);
        process.exit(1);
    });
