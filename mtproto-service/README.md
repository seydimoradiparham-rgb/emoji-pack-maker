# Emoji World MTProto Scheduler

This persistent Node.js service schedules channel posts through Telegram's native **Scheduled Messages** queue using the same bot identity over MTProto. It does not use a local timer.

## Required environment variables

Configure these as private Railway service variables. Never commit or paste secrets into GitHub issues or chat.

| Variable | Description |
| --- | --- |
| `BOT_TOKEN` | The existing Emoji World bot token |
| `API_ID` | Numeric Telegram application ID |
| `API_HASH` | Telegram application hash |
| `MT_PROTO_SECRET` | Random shared secret, at least 32 characters |
| `ALLOWED_CHANNELS` | Comma-separated channel usernames/IDs. Each value must exactly match the channel string selected in Emoji World (for example `@mychannel` or `-1001234567890`). |
| `PORT` | Optional; defaults to `8080` |
| `SESSION_STORAGE` | Optional; defaults to `/app/data/emoji-world-mtproto` |

## Railway deployment

1. Create a dedicated Railway service from this repository (do not reuse an unrelated app service).
2. Set the service **Root Directory** to `/mtproto-service`. Railway will use the included `railway.json` and Dockerfile.
3. Add a persistent Railway volume mounted at **`/app/data`**. This is required to retain the MTProto bot session across restarts and redeploys.
4. Set every required environment variable above. Set `ALLOWED_CHANNELS` to the exact channel value shown by the bot's channel configuration.
5. Generate a long random `MT_PROTO_SECRET` privately and set the exact same value in Railway and as the Cloudflare Worker secret. Do not reuse the Telegram bot token as this secret.
6. Deploy and wait until Railway reports the deployment as **SUCCESS** and its `/health` check is healthy.
7. Copy the service's HTTPS public domain (no path) into the Cloudflare Worker variable `MT_PROTO_URL`. Set the Worker secret `MT_PROTO_SECRET` to the same shared secret.

The Worker still needs its normal `BOT_TOKEN`, `WEBHOOK_SECRET`, Durable Object bindings and webhook setup. The scheduler does not replace the Worker.

## Endpoints

- `GET /health`: initializes the MTProto client and checks that Telegram responds. Returns HTTP 200 only when connected; otherwise HTTP 503.
- `POST /schedule`: bearer-authenticated endpoint used by the Worker. Accepts only the exact dot post body, an allow-listed channel, and up to 8 HTTPS URL buttons. It schedules the message 86,400 seconds ahead in Telegram's own queue.

## Important

- The bot must be an administrator in the selected channel and have permission to publish messages.
- The `ALLOWED_CHANNELS` entry must match the selected channel identifier exactly.
- Keep the volume mounted at `/app/data`; losing it can require reinitializing the MTProto session.
- Do not expose `MT_PROTO_SECRET` in client-side code, logs, screenshots, or public repositories.
- A green CI run validates the code and container build, not the live Telegram account. A real end-to-end check requires the configured service and a test channel.
