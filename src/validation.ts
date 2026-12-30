import type { TelegramMessage, TelegramUpdate } from "./types.ts";

export function isValidUpdate(value: unknown): value is TelegramUpdate {
  if (typeof value !== "object" || value === null) return false;
  const update = value as Record<string, unknown>;
  return Number.isSafeInteger(update.update_id) && (update.update_id as number) >= 0;
}

export function cleanCommand(text: string): string {
  return text.trim().split(/\s+/, 1)[0].split("@", 1)[0].toLowerCase();
}

export function safeTitle(value: string): string | null {
  const title = value.trim().replace(/\s+/g, " ");
  return title.length >= 1 && title.length <= 64 ? title : null;
}

export function isTgs(message: TelegramMessage): {
  fileId: string;
  uniqueId: string;
  fileSize?: number;
  fileName: string;
  emoji: string;
} | null {
  if (message.document) {
    const doc = message.document;
    if (!doc.file_name?.toLowerCase().endsWith(".tgs")) return null;
    return {
      fileId: doc.file_id,
      uniqueId: doc.file_unique_id,
      fileSize: doc.file_size,
      fileName: doc.file_name,
      emoji: "😀",
    };
  }

  if (message.sticker?.is_animated && !message.sticker.is_video) {
    return {
      fileId: message.sticker.file_id,
      uniqueId: message.sticker.file_unique_id,
      fileSize: message.sticker.file_size,
      fileName: "animated-sticker.tgs",
      emoji: message.sticker.emoji || "😀",
    };
  }
  return null;
}


export function parseStickerSetName(input: string): string | null {
  const value = input.trim();
  const match = value.match(/^(?:https?:\/\/)?(?:www\.)?t\.me\/(?:addemoji|addstickers)\/([A-Za-z0-9_]{1,64})(?:[/?#].*)?$/i);
  const name = match ? match[1] : value;
  return /^[A-Za-z0-9_]{1,64}$/.test(name) ? name : null;
}
