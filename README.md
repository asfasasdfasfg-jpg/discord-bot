# Discord Music Bot

Plays YouTube songs in a voice channel. Search by name or paste a URL.

## Commands

- `/play query:<song name or YouTube URL>` — play (or queue) a song
- `/queue` — show what is playing and what is up next
- `/skip` — skip the current song
- `/stop` — clear the queue and leave the voice channel

Songs play back-to-back with a 2-second gap. After the queue runs dry the bot waits 60 seconds, then leaves.

## Setup

1. [Create a Discord application](https://discord.com/developers/applications) → **Bot** tab → **Reset Token** → copy it. No privileged intents needed.
2. Copy the token into `.env` (see `.env.example`).
3. Invite the bot: **OAuth2 → URL Generator** → scopes `bot` + `applications.commands` → bot permissions `Connect`, `Speak`, `Send Messages`. Open the generated URL and add it to your server.
4. Start it:

```
npm install
npm start
```

## How it works

`index.js` — the whole bot. `yt-dlp.exe` (bundled, from [yt-dlp releases](https://github.com/yt-dlp/yt-dlp/releases)) searches YouTube and streams the best audio; the bundled `ffmpeg` converts it to Opus and `@discordjs/voice` plays it. Nothing is saved to disk.

**If playback suddenly breaks**, YouTube changed something — replace `yt-dlp.exe` with the latest release from GitHub (or run `.\yt-dlp.exe -U`).
