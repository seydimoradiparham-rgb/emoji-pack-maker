import { createServer } from 'node:http';
import { TelegramClient, BotKeyboard } from '@mtcute/node';

const { BOT_TOKEN, API_ID, API_HASH, MT_PROTO_SECRET } = process.env;
const PORT = Number(process.env.PORT || 8080);
const OWNER_CHANNELS = new Set((process.env.ALLOWED_CHANNELS || '').split(',').map(x => x.trim()).filter(Boolean));

const parsedApiId = Number(API_ID);
if (!BOT_TOKEN || !Number.isSafeInteger(parsedApiId) || parsedApiId <= 0 || !API_HASH ||
    !MT_PROTO_SECRET || MT_PROTO_SECRET.length < 32 || OWNER_CHANNELS.size === 0) {
  throw new Error('Missing or invalid scheduler environment variables; API_ID must be positive, MT_PROTO_SECRET at least 32 characters, and ALLOWED_CHANNELS non-empty');
}

const tg = new TelegramClient({
  apiId: parsedApiId,
  apiHash: API_HASH,
  storage: process.env.SESSION_STORAGE || '/app/data/emoji-world-mtproto',
});
let ready;
async function getClient() {
  if (!ready) {
    ready = tg.start({ botToken: BOT_TOKEN }).catch((error) => {
      ready = undefined;
      throw error;
    });
  }
  await ready;
  return tg;
}

function json(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

const server = createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/health') {
    try {
      const client = await getClient();
      await client.getMe();
      return json(res, 200, { ok: true, service: 'emoji-world-mtproto-scheduler', telegram: 'connected' });
    } catch {
      return json(res, 503, { ok: false, service: 'emoji-world-mtproto-scheduler', telegram: 'unavailable' });
    }
  }
  if (req.method !== 'POST' || req.url !== '/schedule') return json(res, 404, { ok: false });
  if (req.headers.authorization !== 'Bearer ' + MT_PROTO_SECRET) return json(res, 401, { ok: false, error: 'Unauthorized' });

  try {
    let raw = '';
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > 32_768) return json(res, 413, { ok: false, error: 'Payload too large' });
    }
    const input = JSON.parse(raw);
    const channel = typeof input.channel === 'string' ? input.channel.trim() : '';
    if (!channel || !OWNER_CHANNELS.has(channel)) return json(res, 403, { ok: false, error: 'Channel is not allow-listed' });
    if (input.text !== '.') return json(res, 400, { ok: false, error: 'Post text must be exactly one dot' });
    if (!Array.isArray(input.buttons) || input.buttons.length > 8) {
      return json(res, 400, { ok: false, error: 'Buttons must be an array containing at most 8 items' });
    }

    const buttons = input.buttons.map((button) => {
      if (!button || typeof button.text !== 'string' || !button.text.trim() || button.text.trim().length > 64 ||
          typeof button.url !== 'string' || button.url.length > 2048) {
        throw new Error('Each button needs a label (1–64 characters) and an HTTPS URL');
      }
      let target;
      try {
        target = new URL(button.url);
      } catch {
        throw new Error('A button URL is invalid');
      }
      if (target.protocol !== 'https:' || target.username || target.password) {
        throw new Error('Button URLs must use HTTPS and cannot contain embedded credentials');
      }
      if (button.style !== undefined && !['primary', 'success', 'danger'].includes(button.style)) {
        throw new Error('Button style must be primary, success, or danger');
      }
      return {
        text: button.text.trim(),
        url: target.toString(),
        ...(button.style ? { style: button.style } : {}),
      };
    });

    const client = await getClient();
    const rows = buttons.map(button => [
      BotKeyboard.url(button.text, button.url, button.style ? { style: button.style } : undefined),
    ]);
    const scheduledAt = Math.floor(Date.now() / 1000) + 86_400;
    const message = await client.sendText(channel, '.', {
      schedule: new Date(scheduledAt * 1000),
      ...(rows.length ? { replyMarkup: BotKeyboard.inline(rows) } : {}),
    });
    return json(res, 200, { ok: true, scheduledAt, messageId: message.id });
  } catch (error) {
    return json(res, 502, { ok: false, error: error instanceof Error ? error.message : 'Scheduling failed' });
  }
});

server.requestTimeout = 20_000;
server.headersTimeout = 25_000;
server.keepAliveTimeout = 5_000;
server.listen(PORT, '0.0.0.0', () => {
  console.log(`Emoji World MTProto scheduler listening on port ${PORT}`);
});

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Received ${signal}; shutting down gracefully`);
  const closed = new Promise((resolve) => server.close(resolve));
  const forceExit = setTimeout(() => process.exit(1), 10_000);
  forceExit.unref();
  try {
    await closed;
    if (ready) await tg.destroy();
    clearTimeout(forceExit);
    process.exit(0);
  } catch (error) {
    console.error('Graceful shutdown failed:', error);
    process.exit(1);
  }
}
process.once('SIGTERM', () => void shutdown('SIGTERM'));
process.once('SIGINT', () => void shutdown('SIGINT'));
