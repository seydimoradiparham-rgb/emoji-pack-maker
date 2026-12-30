# Emoji World

A modular, serverless Telegram bot that collects animated **TGS** files and creates a Telegram **custom emoji** pack.

> **Status:** The Worker is deployed through GitHub Actions. CI typecheck and automated tests pass. Telegram end-to-end flows still need a real in-chat verification; deployment success alone is not treated as proof that every bot interaction works.

## User flow

1. Send `/start`.
2. You can either press **ساخت پک ایموجی** and enter a title, or simply send one or more `.tgs` files / animated TGS stickers; the bot collects them and asks for the pack title.
3. Send up to 200 TGS files in one or multiple messages.
4. Press **پایان ساخت پک**.
5. The bot validates the upload list, creates the pack, adds the remaining items in resumable steps, and returns the `t.me/addemoji/` link.

The button menu includes: create an emoji pack, download a pack as individual TGS files, merge a source pack into the pack being built, receive a TGS file from an animated sticker, inspect personal pack history and stats, check operation status, finish a pack, cancel, and open help. Owner commands: `/admin`, `/allow`, `/deny`, `/users`, `/promote`, `/demote`, `/admins`, `/settext`, `/texts`, `/setemoji`, `/choosechannel`, `/channel`, `/post`, `/button`, `/draft`, `/preview`, `/clearbuttons`, and `/publish`. Only the owner can promote or demote admins; approved admins can access the Mini App, while owner-only bot configuration remains protected. Each draft supports up to 8 URL buttons.

Owner controls include `/texts` to list editable message keys and `/settext key|message` to customize `welcome`, `ask_title`, `invalid_title`, `collecting`, and `idle_prompt`. `/setemoji key|CUSTOM_EMOJI_ID` stores premium custom emoji IDs for supported message/menu locations.

For channel publishing, make the bot an administrator with post permission, then use `/choosechannel` and pick the channel from Telegram’s native selector. You can also use `/channel @username` or a numeric channel ID. Draft a text post with `/post`, add URL buttons with `/button`, check `/preview`, and publish with `/publish`.

The bot creates the set with the first valid TGS file, then adds the remaining files one at a time with `addStickerToSet`. This avoids losing an entire initial batch if one file is invalid. Telegram currently allows up to 200 stickers in a custom emoji set. See the [official Bot API documentation](https://core.telegram.org/bots/api#stickers).

## TGS download and pack extraction

- Send an animated TGS sticker to the bot while no pack is being collected to receive its original TGS bytes as a standalone document.
- Send a `.tgs` document while idle to receive a technical report with dimensions, frame rate, frame count, duration, layers, assets, and Lottie version. Expanded JSON is capped at 1 MiB.
- Use `/getpack https://t.me/addemoji/PackName` to extract animated TGS files from a public sticker/emoji set. After the pack is read, choose **all**, one item number, comma-separated numbers such as `1,4,8`, or a range such as `3-7`. Each selected file is downloaded from Telegram and sent separately; the job is resumable and can be checked with `/status` or stopped with `/cancel`.
- Start `/newpack`, enter a title, then use `/mergepack https://t.me/addemoji/PackName` to add the source pack's animated TGS items into the destination pack. Duplicates are skipped and the 200-item Telegram limit is enforced. Finish with `/done`.
- `/mypacks` lists the latest 10 packs created by the user; `/stats` reports their saved pack count and total sticker count. The history is stored in that user's Durable Object.

## Emoji World Studio delivery

Set the optional Worker variable `STUDIO_URL` to the HTTPS URL of the hosted Mini App. Users can open it with `/studio`. The Studio HTML is uploaded by the owner from the bot using `/setstudiohtml`; the Worker stores the supplied HTML and serves it at `/studio` only after the Telegram admin gate. The Studio uploads a single `.tgs` file as `multipart/form-data` to `POST /api/studio/send-tgs`, with `initData` and `file` fields. The Worker validates Telegram Web App `initData`, checks the approved-admin list, accepts gzip-based TGS payloads up to 64 KiB, and sends the exact original bytes to the user's private chat with `sendDocument`. Files are sent individually, never ZIPped. The user can then start `/newpack`, send the received TGS files, and finish with `/done`.

## Architecture

- **Cloudflare Worker:** receives Telegram webhook updates.
- **Durable Object (SQLite-backed):** stores each user's upload session and resumes pack creation with alarms.
- **Telegram Bot API:** reuses Telegram-hosted `file_id` values, so no separate file bucket is needed for the initial version.
- **TypeScript modules:** `src/index.ts` handles webhook/session flow, `src/telegram.ts` wraps Bot API calls, `src/validation.ts` validates commands and TGS messages, and `src/types.ts` contains shared types.

The job runner deliberately processes the pack over multiple alarm executions rather than trying to add up to 200 files in one long serverless request.

## Requirements

- A Telegram bot token.
- A Cloudflare account with Workers and Durable Objects available.
- Node.js and npm for CLI deployment, or a Cloudflare Workers Git deployment configured to run the project's deploy script.

## Deploy

1. Install dependencies: `npm install`.
2. Set the Worker secrets (do not put real secrets in Git):
   - `BOT_TOKEN`: token from BotFather.
   - `WEBHOOK_SECRET`: a long random value containing only letters, numbers, underscores, and hyphens.
3. Deploy with `npm run deploy`.
4. Copy the deployed Worker URL, then register the Telegram webhook. Replace the placeholders and run this request from a trusted terminal:

   ```bash
   curl -X POST "https://api.telegram.org/bot<BOT_TOKEN>/setWebhook" \
     -d "url=https://<WORKER_HOST>/webhook" \
     -d "secret_token=<WEBHOOK_SECRET>"
   ```

5. Open `https://<WORKER_HOST>/health`; it should return `{"ok":true,"service":"emoji-world"}`.
6. Open the bot in Telegram and test with a small batch first.

For CLI deployment, secrets can be set with `npx wrangler secret put BOT_TOKEN` and `npx wrangler secret put WEBHOOK_SECRET`. For dashboard deployment, add them as Worker secrets in the Worker settings.

## Important implementation notes

- The webhook rejects non-private chats. Only users explicitly added to the access list (plus the owner) can use the bot. The owner can grant Mini App admin access with `/promote USER_ID`, remove admin status with `/demote USER_ID`, and list admins with `/admins`.
- Document uploads must have a `.tgs` filename; animated TGS stickers sent as stickers are also accepted.
- Duplicate files are ignored using Telegram's `file_unique_id`.
- Files larger than 64 KiB are rejected before pack creation.
- A custom emoji set requires an owner user ID. The bot creates the set for the user who started the conversation.
- Telegram validates the actual sticker payload. Invalid files are skipped individually, including while trying to create the initial set; the final summary reports failures. If no file is accepted, the job ends without a pack.
- The first valid file creates the set; invalid files are skipped one by one until Telegram accepts one or the list is exhausted.
- Do not commit `.dev.vars`, bot tokens, webhook secrets, or real user files.

## Local development

Copy `.dev.vars.example` to `.dev.vars`, fill in test credentials, then run:

```bash
npm install
npm run typecheck
npm run dev
```

Use a secure public HTTPS tunnel only for local webhook testing. For normal use, deploy the Worker and register its HTTPS URL.

## Roadmap

- [x] Serverless Worker and per-user Durable Object session
- [x] TGS collection, duplicate detection, and `/done`
- [x] Custom emoji pack creation in resumable steps
- [x] Add automated validation tests and CI
- [ ] Add optional per-file emoji assignment
- [ ] Add preview, ordering, and cover selection
- [ ] Add pack history and multi-pack management
- [x] Owner-only access list and initial command-based admin controls
- [x] Channel text-post publishing with URL buttons, optional custom-emoji button icons, and button styles
- [x] Native Telegram channel picker with administrator/post-permission validation
- [ ] Full visual admin dashboard and editable catalog for every bot message
- [ ] Add other formats only where Telegram's API supports them


## Interactive owner editor

The owner can send `/editor` to open a guided editor. It has separate sections for bot messages, the reply keyboard, and Inline keyboards. Reply-keyboard and Inline buttons have independent settings for their displayed text, custom emoji icon, and button style. The editor uses the owner-supplied `NewsEmoji` pack: it loads the set from Telegram, presents a paginated picker, supports removing an icon, and stores the selected custom emoji ID and Unicode fallback. The selected icon is kept separate from the button title to avoid duplicate ordinary + Premium emoji. Inline button settings are applied to the editor navigation, post wizard, admin controls, Studio launcher, and post preview/publish fallback buttons while retaining each button's original callback, URL, or Web App action.

The editor also shows built-in values for supported keys and the existing saved value before editing. The full catalog is not yet a guarantee that every hard-coded message in every workflow has been converted to editable configuration; remaining message coverage is still part of the implementation work.


## Emoji World admin security

The Mini App authentication endpoint is `POST /api/admin/verify`. It validates Telegram Web App `initData` with the bot token, rejects sessions older than five minutes, and checks the owner/admin list stored in the Access Durable Object. Every protected upload/download endpoint repeats signature and role verification. The owner uploads or replaces the HTML through `/setstudiohtml`; only approved admins can open `/studio`. The actual owner-supplied HTML has not yet been provided or reviewed, so its UI and feature completeness are not claimed.


## Telegram platform constraints

- The Telegram Bot API can publish a message immediately but does not expose a `schedule_date` field for creating an item in the channel's native Scheduled Messages queue. A Worker timer would be a different feature and would not create an editable scheduled item in Telegram. Emoji World therefore does not pretend that delayed Worker publishing is the same thing.
- Telegram Widgets are supported in private chats with the bot, not as channel posts. The current stats widget falls back to a compact table-like message when the widget method is unavailable.
- The Bot API's Premium custom emoji button-icon support applies to private Inline / reply keyboard buttons. Channel publication uses a compatible plain-text fallback where the channel Bot API interface does not accept a button custom emoji icon.
- The requested PNG-to-SVG image tracing/conversion is not implemented yet. Embedding a PNG inside an SVG is not a real vector conversion and is not presented as one.
- The actual owner-provided Mini App HTML is not included in the repository. The protected HTML upload/replace mechanism exists, but the user's HTML file is needed before its UI can be reviewed or claimed complete.


## PNG to SVG vectorization

Use the **تبدیل PNG به SVG** reply-keyboard button (or `/png2svg`) and send a PNG document. The Worker decodes the PNG pixels with UPNG and traces those pixels into actual SVG vector paths with ImageTracer; it does not wrap or embed the original PNG in an SVG. For bounded Worker CPU/memory, this first version accepts still PNGs up to 512×512 pixels and 5 MiB, rejects APNG, and caps the SVG output at 1 MiB. Vectorization is image-dependent: a traced SVG is not guaranteed to be smaller than its PNG source. The generated SVG is returned as a separate document.
