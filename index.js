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

    if (streams.hls_aac_160_url) {
        return streams.hls_aac_160_url;
    }

    if (Array.isArray(streams.transcodings)) {
        const hls = streams.transcodings.find(item =>
            item.format &&
            item.format.protocol === "hls" &&
            item.format.mime_type === "audio/mpegurl"
        );

        if (hls) return hls.url;
    }

    throw new Error("Kein geeigneter HLS-Stream verfügbar.");
}

function normalizeTracks(data) {
    if (Array.isArray(data)) return data;
    if (Array.isArray(data.collection)) {
        return data.collection.map(item => item.track || item);
    }
    return [];
}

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

async function playTrack(handlerInput, track) {
    const accessToken = await getLinkedAccessToken(handlerInput);

    if (!accessToken) {
        return handlerInput.responseBuilder
            .speak("Bitte verbinde zuerst dein SoundCloud-Konto mit Alexa.")
            .getResponse();
    }

    const soundcloudToken = await getSoundCloudToken();
    const streamUrl = await getTrackStream(track, soundcloudToken);

    const title = track.title || "Unbekannter Titel";
    const artist = track.user?.username || "SoundCloud";

    return handlerInput.responseBuilder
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
}

// Alexa Start
const LaunchRequestHandler = {
    canHandle(input) {
        return Alexa.getRequestType(input.requestEnvelope) === "LaunchRequest";
    },
    handle(input) {
        return input.responseBuilder
            .speak("Willkommen bei deinem SoundCloud Musikassistenten. Was möchtest du hören?")
            .reprompt("Du kannst sagen: Spiele meine Likes.")
            .getResponse();
    }
};

// SoundCloud Likes
const PlayLikesIntentHandler = {
    canHandle(input) {
        return Alexa.getRequestType(input.requestEnvelope) === "IntentRequest" &&
            Alexa.getIntentName(input.requestEnvelope) === "PlayLikesIntent";
    },
    async handle(input) {
        const linkedToken = await getLinkedAccessToken(input);

        if (!linkedToken) {
            return input.responseBuilder
                .speak("Bitte verbinde zuerst dein SoundCloud-Konto.")
                .getResponse();
        }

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

        return playTrack(input, tracks[0]);
    }
};

// Einzelnen Titel suchen
const PlayTrackIntentHandler = {
    canHandle(input) {
        return Alexa.getRequestType(input.requestEnvelope) === "IntentRequest" &&
            Alexa.getIntentName(input.requestEnvelope) === "PlayTrackIntent";
    },
    async handle(input) {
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
        return Alexa.getRequestType(input.requestEnvelope) === "PlaybackController.PauseCommand" ||
            Alexa.getRequestType(input.requestEnvelope) === "PlaybackController.StopCommand";
    },
    handle(input) {
        return input.responseBuilder
            .addAudioPlayerStopDirective()
            .getResponse();
    }
};

const ErrorHandler = {
    canHandle() {
        return true;
    },
    handle(input, error) {
        console.error("Alexa Fehler:", error);
        return input.responseBuilder
            .speak("Entschuldigung, es ist ein Fehler aufgetreten.")
            .getResponse();
    }
};

const skill = Alexa.SkillBuilders.custom()
    .addRequestHandlers(
        LaunchRequestHandler,
        PlayLikesIntentHandler,
        PlayTrackIntentHandler,
        StopIntentHandler,
        HelpIntentHandler,
        PlaybackStoppedHandler
    )
    .addErrorHandlers(ErrorHandler)
    .create();

// Alexa request verification enabled
const adapter = new ExpressAdapter(skill, true, true);

// Alexa OAuth authorization
app.get("/alexa/authorize", async (req, res) => {
    try {
        const {
            client_id,
            redirect_uri,
            response_type,
            state,
            code_challenge,
            code_challenge_method
        } = req.query;

        if (
            client_id !== process.env.ALEXA_CLIENT_ID ||
            !getAllowedRedirects().includes(redirect_uri) ||
            response_type !== "code" ||
            !state ||
            !code_challenge ||
            code_challenge_method !== "S256"
        ) {
            return res.status(400).send("Ungültige Alexa-Anfrage.");
        }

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

        const url = new URL("https://secure.soundcloud.com/authorize");
        url.searchParams.set("client_id", process.env.SOUNDCLOUD_CLIENT_ID);
        url.searchParams.set("redirect_uri", SOUNDCLOUD_REDIRECT_URI);
        url.searchParams.set("response_type", "code");
        url.searchParams.set("code_challenge", pkceChallenge(soundcloudVerifier));
        url.searchParams.set("code_challenge_method", "S256");
        url.searchParams.set("state", soundcloudState);

        res.redirect(url.toString());
    } catch (error) {
        console.error("Authorize Fehler:", error);
        res.status(500).send("Autorisierung fehlgeschlagen.");
    }
});

// SoundCloud OAuth callback
app.get("/auth/callback", async (req, res) => {
    try {
        const { code, state, error } = req.query;

        if (error || !code || !state) {
            return res.status(400).send("SoundCloud-Anmeldung fehlgeschlagen.");
        }

        const pending = await pool.query(`
            SELECT * FROM alexa_pending_auth
            WHERE soundcloud_state = $1 AND expires_at > $2
        `, [state, Date.now()]);

        if (!pending.rows.length) {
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
            console.error("SoundCloud Token Fehler:", await response.text());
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
        console.error("SoundCloud Callback Fehler:", error);
        res.status(500).send("Anmeldung fehlgeschlagen.");
    }
});

// Consent and redirect back to Alexa
app.post("/alexa/consent", express.urlencoded({ extended: false }), async (req, res) => {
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

        res.redirect(redirect.toString());
    } catch (error) {
        console.error("Consent Fehler:", error);
        res.status(500).send("Verknüpfung fehlgeschlagen.");
    }
});

// Alexa token endpoint
app.post("/alexa/token", express.urlencoded({ extended: false }), async (req, res) => {
    try {
        if (!checkBasicAuth(req)) {
            return res.status(401).json({ error: "invalid_client" });
        }

        const { grant_type } = req.body;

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
                    access_token_hash, refresh_token_hash,
                    client_id, expires_at
                )
                VALUES ($1,$2,$3,$4)
            `, [
                hash(accessToken),
                hash(refreshToken),
                process.env.ALEXA_CLIENT_ID,
                Date.now() + 3600 * 1000
            ]);

            return res.json({
                access_token: accessToken,
                token_type: "bearer",
                expires_in: 3600,
                refresh_token: refreshToken
            });
        }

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
                return res.status(400).json({ error: "invalid_grant" });
            }

            const accessToken = randomToken();
            const newRefreshToken = randomToken();

            await pool.query(`
                UPDATE alexa_tokens
                SET access_token_hash = $1,
                    refresh_token_hash = $2,
                    expires_at = $3
                WHERE refresh_token_hash = $4
            `, [
                hash(accessToken),
                hash(newRefreshToken),
                Date.now() + 3600 * 1000,
                hash(refresh_token)
            ]);

            return res.json({
                access_token: accessToken,
                token_type: "bearer",
                expires_in: 3600,
                refresh_token: newRefreshToken
            });
        }

        return res.status(400).json({ error: "unsupported_grant_type" });
    } catch (error) {
        console.error("Token Fehler:", error);
        res.status(500).json({ error: "server_error" });
    }
});

// Health check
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
        console.error("Status Fehler:", error);
        res.status(500).json({ server: "online", database: "error" });
    }
});

// Alexa skill endpoint
app.post("/", adapter.getRequestHandlers());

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

    console.log("DATABASE: OAuth-Tabellen bereit");
}

initializeDatabase()
    .then(() => {
        app.listen(PORT, () => {
            console.log("Server läuft auf Port " + PORT);
        });
    })
    .catch(error => {
        console.error("Datenbankinitialisierung fehlgeschlagen:", error);
        process.exit(1);
    });
