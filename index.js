require("dotenv").config();
const { Pool } = require("pg");
const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: {
        rejectUnauthorized: false
    }
});
const express = require("express");
const Alexa = require("ask-sdk-core");
const { ExpressAdapter } = require("ask-sdk-express-adapter");

const app = express();
const PORT = process.env.PORT || 3000;

// Start
const LaunchRequestHandler = {
    canHandle(handlerInput) {
        return Alexa.getRequestType(handlerInput.requestEnvelope) === "LaunchRequest";
    },
    handle(handlerInput) {
        return handlerInput.responseBuilder
            .speak("Willkommen bei deinem SoundCloud Musikassistenten. Was möchtest du hören?")
            .reprompt("Du kannst zum Beispiel sagen: Spiele meine Likes.")
            .getResponse();
    }
};

// Likes
const PlayLikesIntentHandler = {
    canHandle(handlerInput) {
        return Alexa.getRequestType(handlerInput.requestEnvelope) === "IntentRequest"
            && Alexa.getIntentName(handlerInput.requestEnvelope) === "PlayLikesIntent";
    },
    handle(handlerInput) {
        return handlerInput.responseBuilder
            .speak("Deine SoundCloud Likes sind noch nicht mit der Wiedergabe verbunden.")
            .getResponse();
    }
};

// Einzelnen Titel suchen
const PlayTrackIntentHandler = {
    canHandle(handlerInput) {
        return Alexa.getRequestType(handlerInput.requestEnvelope) === "IntentRequest"
            && Alexa.getIntentName(handlerInput.requestEnvelope) === "PlayTrackIntent";
    },
    handle(handlerInput) {
        const track = Alexa.getSlotValue(handlerInput.requestEnvelope, "trackQuery");

        return handlerInput.responseBuilder
            .speak(`Du möchtest ${track || "einen Titel"} hören. Die SoundCloud Wiedergabe ist noch nicht eingerichtet.`)
            .getResponse();
    }
};

// Stop
const StopIntentHandler = {
    canHandle(handlerInput) {
        return Alexa.getRequestType(handlerInput.requestEnvelope) === "IntentRequest"
            && ["AMAZON.StopIntent", "AMAZON.CancelIntent"].includes(
                Alexa.getIntentName(handlerInput.requestEnvelope)
            );
    },
    handle(handlerInput) {
        return handlerInput.responseBuilder
            .speak("Auf Wiedersehen!")
            .getResponse();
    }
};

// Hilfe
const HelpIntentHandler = {
    canHandle(handlerInput) {
        return Alexa.getRequestType(handlerInput.requestEnvelope) === "IntentRequest"
            && Alexa.getIntentName(handlerInput.requestEnvelope) === "AMAZON.HelpIntent";
    },
    handle(handlerInput) {
        return handlerInput.responseBuilder
            .speak("Du kannst sagen: Spiele meine Likes oder spiele einen bestimmten Song.")
            .getResponse();
    }
};

const ErrorHandler = {
    canHandle() {
        return true;
    },
    handle(handlerInput, error) {
        console.error("Alexa Fehler:", error);
        return handlerInput.responseBuilder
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
        HelpIntentHandler
    )
    .addErrorHandlers(ErrorHandler)
    .create();

const adapter = new ExpressAdapter(skill, false, false);

app.get("/", (req, res) => {
    res.send("SoundCloud Alexa Skill Server läuft!");
});

app.get("/status", async (req, res) => {
    try {
        await pool.query("SELECT NOW()");
        res.json({
            server: "online",
            soundcloudCredentials: Boolean(
                process.env.SOUNDCLOUD_CLIENT_ID &&
                process.env.SOUNDCLOUD_CLIENT_SECRET
            ),
            database: "connected"
        });
    } catch (error) {
        console.error("Datenbankfehler:", error);
        res.status(500).json({
            server: "online",
            database: "error"
        });
    }
});
       
app.post("/", adapter.getRequestHandlers());
async function initializeDatabase() {
    try {
        await pool.query(`
            CREATE TABLE IF NOT EXISTS soundcloud_tokens (
                id INTEGER PRIMARY KEY,
                access_token TEXT NOT NULL,
                refresh_token TEXT NOT NULL,
                expires_at BIGINT NOT NULL,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            )
        `);

        console.log("DATABASE TEST: Token-Tabelle erfolgreich erstellt");

    } catch (error) {
        console.error("DATABASE TEST FEHLER:", error);
    }
}

initializeDatabase();
`)
.then(() => console.log("SoundCloud Token-Tabelle bereit"))
.catch(error => console.error("Datenbankfehler:", error));
app.listen(PORT, () => {
       console.log(`Server läuft auf http://localhost:${PORT}`);
});
