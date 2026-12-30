# Emoji World — Rebuild Specification

Status: requirements baseline for the clean rebuild. This document contains user-requested behavior only; it is not a claim that the features are implemented.

## Product and access
- Product name: Emoji World.
- The Telegram bot is the primary product and the center of all workflows. The Mini App is connected to the bot and is not a replacement for it.
- Private bot: only the owner and explicitly approved users/admins can use it. Owner Telegram ID: 7311727652.
- Main workflows should be discoverable through guided bot buttons and inline keyboards, with clear Persian explanations and predictable back/cancel steps.
- Use Telegram premium custom emoji where supported. Avoid rendering a Unicode fallback and a custom emoji together.
- Use Telegram button styles such as primary, success, and danger only where the Bot API/client supports them.

## Emoji and sticker workflows
- Create a custom emoji pack from TGS files sent one at a time or in multiple messages. The user finishes collection with /done. Minimum 1 item, maximum 200 items. Return the created pack link.
- Preserve the original TGS bytes when delivering a single file; send each file individually, not inside a ZIP, when that is the requested output.
- Accept a public Telegram custom emoji/sticker pack link, inspect its contents, and let the user choose one item, several selected items, or the whole pack for TGS download.
- Support adding/importing the contents of a source pack into a pack being assembled, with duplicate handling.
- Convert a single custom emoji to a regular sticker and convert a complete custom emoji pack to regular stickers. Validate the Telegram API constraints and report unsupported items clearly; never claim conversion succeeded unless Telegram accepted it.
- Support PNG to compact SVG through genuine vectorization (not an SVG wrapper that embeds the original raster). Also support the requested PNG/WEBP/SVG conversion and extraction/ZIP workflows where the formats and Telegram constraints permit.
- Requested pack utilities include preview, batch conversion, duplicate detection, merging and splitting packs, backup/version handling, and usage statistics. These must be implemented as real workflows, not placeholder buttons.

## Owner controls and editable content
- All bot texts, button labels, button emojis, inline-message emojis, and supported custom emoji IDs must be editable by the owner from inside the bot.
- Editing must be guided and field-selectable: show current/default value, let owner select the exact section/field, then edit text and emoji together or separately without losing the existing version.
- Owner can manage approved users and admins.
- The Mini App HTML is a file supplied by the owner and can be replaced from inside the bot. Only admins may access the Mini App and its management operations. Every protected endpoint must independently verify Telegram Web App initData and authorization.

## Mini App
- The Mini App is secondary to the Telegram bot and is primarily the studio/management surface.
- Owner/admin can upload or replace its HTML file from the bot.
- When a user creates or downloads an emoji in the Mini App, the original TGS file must be sent back to that user's private chat through the bot as a separate file, never bundled into a ZIP. The user can then collect those files in the bot and use /done to create a pack.

## Channel publishing
- Bot must be an administrator in the selected channel with the required posting permissions.
- The owner selects the channel inside the bot. The post body must be exactly the single character `.`; the bot must not ask the owner to write any other post text. The owner configures the remaining post elements, including inline URL buttons, optional supported button color/style, title, and URL. Support multiple buttons as requested.
- Preview the exact placeholder body and configured buttons before scheduling. Do not add helper text, labels, or explanatory text to the channel post.
- Requested manual scheduled-message behavior: create a native Telegram scheduled message in the channel with placeholder text `.`, exactly 24 hours later, so the owner can edit the message (including Premium emojis) in Telegram and send it earlier.
- Native scheduling is supported through Telegram MTProto: `messages.sendMessage` accepts `schedule_date`, and Telegram documents that both users and bots can use the method. Use the bot's MTProto authorization (API ID/hash plus the existing bot token) to place the dot-only post and inline URL buttons in the channel's native Scheduled Messages queue. Do not substitute a Worker timer.

## Quality and delivery rules
- Do not add assistant-invented features to the product scope.
- Do not present an unimplemented button as a completed feature.
- Verify API support before implementing a workflow, especially custom-emoji-to-sticker conversion and vectorization.
- Automated tests and typecheck must pass before a feature is marked implemented. Live Telegram/Cloudflare behavior must be separately tested before being called verified.
- Keep secrets out of Git. Never request the bot token, webhook secret, login codes, or personal Telegram sessions in chat.
