import { createServer } from 'node:http';
import { TelegramClient, BotKeyboard } from '@mtcute/node';

const { BOT_TOKEN, API_ID, API_HASH, MT_PROTO_SECRET } = process.env;
const PORT = Number(process.env.PORT || 8080);
const OWNER_CHANNELS = new Set((process.env.ALLOWED_CHANNELS || '').split(',').map(x => x.trim()).filter(Boolean));

if (!BOT_TOKEN || !API_ID || !API_HASH || !MT_PROTO_SECRET || OWNER_CHANNELS.size === 0) {
  throw new Error('Missing required scheduler environment variables, including ALLOWED_CHANNELS');
}

const tg = new TelegramClient({ apiId: Number(API_ID), apiHash: API_HASH, storage: process.env.SESSION_STORAGE || './data/emoji-world-mtproto' });
let ready;
async function getClient() {
  if (!ready) ready = tg.start({ botToken: BOT_TOKEN });
  await ready;
  return tg;
}

function json(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

const server = createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/health') return json(res, 200, { ok: true });
  if (req.method !== 'POST' || req.url !== '/schedule') return json(res, 404, { ok: false });
  if (req.headers.authorization !== 'Bearer ' + MT_PROTO_SECRET) return json(res, 401, { ok: false, error: 'Unauthorized' });

  try {
    let raw = '';
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > 32_768) return json(res, 413, { ok: false, error: 'Payload too large' });
    }
    const input = JSON.parse(raw);
    const channel = String(input.channel || '');
    const buttons = Array.isArray(input.buttons) ? input.buttons : [];
    if (!channel || !OWNER_CHANNELS.has(channel)) return json(res, 403, { ok: false, error: 'Channel is not allow-listed' });
    if (input.text !== '.') return json(res, 400, { ok: false, error: 'Post text must be exactly one dot' });
    if (buttons.length > 8 || buttons.some(b => typeof b.text !== 'string' || !b.text.trim() || typeof b.url !== 'string' || !/^https:\/\//i.test(b.url))) {
      return json(res, 400, { ok: false, error: 'Invalid inline buttons' });
    }

    const client = await getClient();
    const rows = buttons.map(button => [BotKeyboard.url(button.text.slice(0, 64), button.url, button.style ? { style: button.style } : undefined)]);
    const scheduledAt = Math.floor(Date.now() / 1000) + 86400;
    const message = await client.sendText(channel, '.', {
      schedule: new Date(scheduledAt * 1000),
      ...(rows.length ? { replyMarkup: BotKeyboard.inline(rows) } : {}),
    });
    return json(res, 200, { ok: true, scheduledAt, messageId: message.id });
  } catch (error) {
    return json(res, 502, { ok: false, error: error instanceof Error ? error.message : 'Scheduling failed' });
  }
});

server.listen(PORT, '0.0.0.0');
process.on('SIGTERM', async () => { server.close(); try { await tg.close(); } finally { process.exit(0); } });
