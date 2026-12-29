# Emoji Pack Maker

A modular Telegram bot for turning batches of animated TGS files into Telegram custom emoji packs.

> **Project status:** Planning / initial scaffold. The bot is not deployed yet.

## Initial workflow

1. A user starts a new pack with `/newpack`.
2. The bot asks for the pack title and collects TGS files across one or more messages.
3. The user sends `/done` when uploads are complete.
4. The bot validates the files and reports any rejected items.
5. The bot creates the custom emoji pack through the supported Telegram Bot API methods.
6. The bot returns the resulting pack link and a processing summary.

Initial target: 10–200 TGS files per pack, subject to Telegram's current API limits and validation rules.

## Planned architecture

Keep Telegram handlers, pack-building logic, storage, and deployment adapters separate so new features can be added without rewriting the core.

- **Bot interface:** commands, upload collection, progress and user-facing messages.
- **Pack service:** validation, deduplication, ordering and pack creation.
- **Telegram API adapter:** isolated calls for creating and updating sticker/emoji sets.
- **Storage layer:** temporary file references and persistent job state.
- **Job runner:** resumable, bounded processing suitable for serverless execution.
- **Configuration:** environment variables only; never commit bot tokens or secrets.

## Planned extensions

The design should leave room for future features such as:

- Multiple pack formats and pack types.
- Pack cover / icon selection and custom ordering.
- Previewing files before creation.
- Renaming, adding to, or managing previously created packs where Telegram permits.
- Per-user pack history and job history.
- Admin tools, usage limits and access controls.
- Multilingual messages and configurable bot branding.
- More upload formats if supported by Telegram.

## Development principles

- Build in small, testable modules.
- Keep provider-specific and Telegram-specific behavior behind adapters.
- Make long-running jobs resumable; do not assume one serverless invocation can process all files.
- Validate file type, size and count before attempting pack creation.
- Handle Telegram API errors and partial failures clearly.
- Store secrets in the deployment platform's secret/environment-variable manager.

## Security

Never commit `BOT_TOKEN`, API credentials, private user files, or production environment files. Use a local `.env` file only for development and keep it ignored by Git.

## Roadmap

- [ ] Define the runtime and serverless provider.
- [ ] Implement bot setup and conversation state.
- [ ] Implement TGS upload collection and `/done`.
- [ ] Add file validation and duplicate detection.
- [ ] Implement custom emoji pack creation and result delivery.
- [ ] Add tests, deployment configuration and operational documentation.
