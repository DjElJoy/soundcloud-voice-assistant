const express = require("express");

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());

app.get("/", (req, res) => {
    res.send("SoundCloud Alexa Skill Server läuft!");
});

app.get("/status", (req, res) => {
    res.json({
        server: "online",
        soundcloudCredentials: Boolean(
            process.env.SOUNDCLOUD_CLIENT_ID &&
            process.env.SOUNDCLOUD_CLIENT_SECRET
        )
    });
});

app.listen(PORT, () => {
   console.log(`Server läuft auf Port ${PORT}`);
});
