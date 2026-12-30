import type { TelegramResult } from "./types.ts";
import { stripLeadingEmojiFallback } from "./validation.ts";

export class TelegramApiError extends Error {
  constructor(
    message: string,
    readonly retryAfter?: number,
    readonly retryable = false,
  ) {
    super(message);
  }
}

type ThemeEmoji = { id: string; emoji: string };
let themeCache: { items: ThemeEmoji[]; expiresAt: number } | undefined;
let themeLoading: Promise<ThemeEmoji[]> | undefined;

// Load the owner's NewsEmoji pack once per Worker isolate and reuse it for
// every bot message and keyboard. A short cache avoids an API lookup per send.
async function getThemeEmojiItems(token: string): Promise<ThemeEmoji[]> {
  if (themeCache && themeCache.expiresAt > Date.now()) return themeCache.items;
  if (themeLoading) return themeLoading;
  themeLoading = (async () => {
    try {
      const response = await fetch(`https://api.telegram.org/bot${token}/getStickerSet`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "NewsEmoji" }),
      });
      const body = await response.json() as {
        ok?: boolean;
        result?: { stickers?: Array<{ type?: string; custom_emoji_id?: string; emoji?: string }> };
      };
      const items = body.ok
        ? (body.result?.stickers ?? [])
            .filter((item) => item.type === "custom_emoji" && !!item.custom_emoji_id && !!item.emoji)
            .map((item) => ({ id: item.custom_emoji_id!, emoji: item.emoji! }))
        : [];
      themeCache = { items, expiresAt: Date.now() + 5 * 60 * 1000 };
      return items;
    } catch {
      return themeCache?.items ?? [];
    } finally {
      themeLoading = undefined;
    }
  })();
  return themeLoading;
}

const semanticEmojiHints: Array<{ words: string[]; emoji: string[] }> = [
  { words: ["ساخت", "ایجاد", "new", "create"], emoji: ["🧩", "✨", "➕"] },
  { words: ["دانلود", "دریافت", "download", "get"], emoji: ["📥", "⬇️", "📦"] },
  { words: ["پک", "مجموعه", "pack", "collection"], emoji: ["🗂", "📦", "🧩"] },
  { words: ["ادغام", "ترکیب", "merge", "combine"], emoji: ["🔗", "🔀"] },
  { words: ["تبدیل", "convert"], emoji: ["🎭", "🔄"] },
  { words: ["تحلیل", "بررسی", "analyze", "check"], emoji: ["🔎", "📊"] },
  { words: ["آمار", "stats"], emoji: ["📊", "📈"] },
  { words: ["وضعیت", "پیشرفت", "status", "progress"], emoji: ["📈", "⏳"] },
  { words: ["پایان", "تکمیل", "done", "finish"], emoji: ["✅", "🏁"] },
  { words: ["لغو", "حذف", "cancel", "remove", "delete"], emoji: ["❌", "🗑"] },
  { words: ["راهنما", "آموزش", "help", "tutorial"], emoji: ["❔", "📚"] },
  { words: ["بازگشت", "قبلی", "back", "previous"], emoji: ["↩️", "⬅️"] },
  { words: ["بعدی", "next"], emoji: ["➡️", "⏭"] },
  { words: ["مدیر", "ادمین", "admin"], emoji: ["🛡", "👑"] },
  { words: ["کاربر", "users"], emoji: ["👥", "👤"] },
  { words: ["تنظیم", "ویرایش", "edit", "setting"], emoji: ["⚙️", "✏️"] },
  { words: ["پست", "انتشار", "کانال", "publish", "post", "channel"], emoji: ["📣", "📢"] },
  { words: ["ایموجی", "emoji"], emoji: ["😀", "✨"] },
  { words: ["استیکر", "sticker"], emoji: ["🎞", "🧸"] },
  { words: ["فایل", "file"], emoji: ["📄", "📁"] },
  { words: ["تأیید", "تایید", "approve", "confirm"], emoji: ["✅", "☑️"] },
  { words: ["خطا", "ناموفق", "error", "failed"], emoji: ["⚠️", "❗"] },
];
function normalizeEmoji(value: string): string {
  return value.normalize("NFC").replace(/[\uFE0E\uFE0F]/g, "");
}

function leadingThemeEmoji(label: string, items: ThemeEmoji[]): ThemeEmoji | undefined {
  const normalizedLabel = normalizeEmoji(label);
  return items
    .filter((item) => normalizedLabel.startsWith(normalizeEmoji(item.emoji)))
    .sort((a, b) => b.emoji.length - a.emoji.length)[0];
}

function semanticThemeMatch(label: string, items: ThemeEmoji[]): ThemeEmoji | undefined {
  const normalized = label.toLocaleLowerCase();
  for (const hint of semanticEmojiHints) {
    if (!hint.words.some((word) => normalized.includes(word))) continue;
    for (const glyph of hint.emoji) {
      const match = items.find((item) => normalizeEmoji(item.emoji) === normalizeEmoji(glyph));
      if (match) return match;
    }
  }
  return undefined;
}

function decorateMessagePayload(payload: Record<string, unknown>, items: ThemeEmoji[]): Record<string, unknown> {
  if (!items.length) return payload;
  const next: Record<string, unknown> = { ...payload };
  for (const [contentField, entityField] of [["text", "entities"], ["caption", "caption_entities"]] as const) {
    const content = payload[contentField];
    if (typeof content !== "string") continue;
    const existing = Array.isArray(payload[entityField]) ? payload[entityField] as Array<Record<string, unknown>> : [];
    const additions: Array<Record<string, unknown>> = [];
    const occupied = existing
      .filter((entity) => Number.isInteger(entity.offset) && Number.isInteger(entity.length))
      .map((entity) => [Number(entity.offset), Number(entity.offset) + Number(entity.length)] as const);
    const candidates = [...items].sort((a, b) => b.emoji.length - a.emoji.length);
    for (const item of candidates) {
      let from = 0;
      while (from < content.length && additions.length < 100) {
        const offset = content.indexOf(item.emoji, from);
        if (offset < 0) break;
        const end = offset + item.emoji.length;
        const overlaps = occupied.some(([start, stop]) => offset < stop && end > start) ||
          additions.some((entity) => offset < Number(entity.offset) + Number(entity.length) && end > Number(entity.offset));
        if (!overlaps) additions.push({ type: "custom_emoji", offset, length: item.emoji.length, custom_emoji_id: item.id });
        from = end;
      }
    }
    if (additions.length) {
      next[entityField] = [...existing, ...additions].sort((a, b) => Number(a.offset) - Number(b.offset));
    } else if (!existing.length) {
      // Give otherwise emoji-free bot messages a contextual Premium marker.
      // The glyph and its entity are inserted together, so no duplicate remains.
      const semantic = semanticThemeMatch(content, items);
      if (semantic) {
        next[contentField] = semantic.emoji + " " + content;
        next[entityField] = [{
          type: "custom_emoji",
          offset: 0,
          length: semantic.emoji.length,
          custom_emoji_id: semantic.id,
        }];
      }
    }
  }

  const markup = payload.reply_markup;
  if (markup && typeof markup === "object") {
    const source = markup as Record<string, unknown>;
    const updated: Record<string, unknown> = { ...source };
    for (const field of ["keyboard", "inline_keyboard"]) {
      const rows = source[field];
      if (!Array.isArray(rows)) continue;
      updated[field] = rows.map((row) => Array.isArray(row) ? row.map((button) => {
        if (!button || typeof button !== "object") return button;
        const value = button as Record<string, unknown>;
        const label = value.text;
        if (typeof label !== "string") return button;
        // A button icon is rendered separately by Telegram. Remove the same
        // leading Unicode glyph from its text to avoid showing it twice.
        const leadingMatch = leadingThemeEmoji(label, items);
        const match = leadingMatch ?? semanticThemeMatch(label, items);
        const updatedButton: Record<string, unknown> = { ...value };
        if (field === "inline_keyboard" && !updatedButton.style) {
          updatedButton.style = "primary";
        }
        if (match) {
          if (!updatedButton.icon_custom_emoji_id) updatedButton.icon_custom_emoji_id = match.id;
          // Only remove a glyph when that exact glyph was visibly at the start.
          // Semantic matches supply an icon without changing the button wording.
          if (leadingMatch) {
            updatedButton.text = stripLeadingEmojiFallback(label);
          } else if (typeof updatedButton.icon_custom_emoji_id === "string" && updatedButton.icon_custom_emoji_id) {
            // A manually configured icon may not be present in the cached pack;
            // still remove its Unicode fallback from the visible button label.
            updatedButton.text = stripLeadingEmojiFallback(label);
          }
        }
        return updatedButton;
      }) : row);
    }
    next.reply_markup = updated;
  }
  return next;
}

export async function decorateTelegramFormData(token: string, form: FormData): Promise<void> {
  const caption = form.get("caption");
  if (typeof caption !== "string") return;
  const items = await getThemeEmojiItems(token);
  const decorated = decorateMessagePayload({ caption }, items);
  const nextCaption = decorated.caption;
  const entities = decorated.caption_entities;
  if (typeof nextCaption === "string" && nextCaption !== caption) form.set("caption", nextCaption);
  if (Array.isArray(entities) && entities.length) form.set("caption_entities", JSON.stringify(entities));
}

export async function telegram<T>(
  token: string,
  method: string,
  payload: Record<string, unknown>,
): Promise<T> {
  const request = async (body: Record<string, unknown>): Promise<{ response: Response; parsed: TelegramResult<T> }> => {
    let response: Response;
    try {
      response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    } catch (error) {
      throw new TelegramApiError(error instanceof Error ? error.message : "Network error", undefined, true);
    }
    let parsed: TelegramResult<T>;
    try {
      parsed = await response.json() as TelegramResult<T>;
    } catch {
      throw new TelegramApiError("Telegram returned an unreadable response", undefined, true);
    }
    return { response, parsed };
  };

  let attemptPayload = payload;
  let decorated = false;
  const themeableMethods = new Set([
    "sendMessage", "editMessageText", "editMessageCaption",
    "sendPhoto", "sendVideo", "sendAnimation", "sendDocument",
    "sendAudio", "sendVoice", "sendVideoNote", "sendRichMessage", "sendWidget",
  ]);
  if (themeableMethods.has(method)) {
    const items = await getThemeEmojiItems(token);
    const candidate = decorateMessagePayload(payload, items);
    decorated = candidate !== payload && (
      candidate.entities !== payload.entities ||
      candidate.caption_entities !== payload.caption_entities ||
      candidate.reply_markup !== payload.reply_markup
    );
    if (decorated) attemptPayload = candidate;
  }

  let { response, parsed } = await request(attemptPayload);
  // If Telegram rejects a stale/unsupported NewsEmoji ID, retry the exact
  // original message so custom theming can never block a bot workflow.
  if ((!response.ok || !parsed.ok) && decorated) {
    ({ response, parsed } = await request(payload));
  }
  if (!response.ok || !parsed.ok) {
    const code = parsed.ok ? response.status : parsed.error_code ?? response.status;
    const retryAfter = parsed.ok ? undefined : parsed.parameters?.retry_after;
    const message = parsed.ok ? response.statusText : parsed.description ?? "Telegram API error";
    throw new TelegramApiError(message, retryAfter, code === 429 || code >= 500);
  }
  return parsed.result;
}
