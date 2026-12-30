# Emoji World MTProto Scheduler

This small Node service uses the same Telegram bot identity over MTProto and creates **native Telegram Scheduled Messages** (not a local timer).

## Environment
- `BOT_TOKEN`: the existing Emoji World bot token
- `API_ID` and `API_HASH`: Telegram application credentials from the official developer portal
- `MT_PROTO_SECRET`: a long random shared secret used only between the Worker and this service
- `ALLOWED_CHANNELS`: required comma-separated allow-list of channel usernames/IDs; the service refuses to start without it and rejects every channel not listed
- `PORT`: optional, defaults to 8080
- `SESSION_STORAGE`: optional SQLite session path, defaults to `./data/emoji-world-mtproto`

Never commit real credentials. Configure these as private service variables.

The Worker calls `POST /schedule` with channel, a literal dot body, and URL buttons. The service schedules the message exactly 86,400 seconds ahead using MTProto's `schedule_date`, so it appears in the channel's native Scheduled Messages queue and can be edited/sent early in Telegram.

Mount a persistent volume at `/app/data` so the MTProto authorization session survives restarts and redeploys. The service must be deployed as a persistent Node.js container. The existing Cloudflare Worker remains the bot/webhook and calls this service over HTTPS.
