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

export function isAnimatedTgsSticker(sticker: { is_animated?: boolean; is_video?: boolean; format?: "static" | "animated" | "video" }): boolean {
  // Bot API now exposes Sticker.format; older API responses used is_animated/is_video.
  return sticker.format === "animated" || (sticker.format === undefined && sticker.is_animated === true && sticker.is_video !== true);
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

  if (message.sticker && isAnimatedTgsSticker(message.sticker)) {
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


export type TgsAnalysis = {
  width: number;
  height: number;
  frameRate: number;
  frames: number;
  durationSeconds: number;
  layers: number;
  assets: number;
  version: string;
};

/**
 * Decompress and inspect a gzip-based Telegram TGS payload.
 * The expanded JSON is capped to protect the Worker from oversized payloads.
 */
export async function analyzeTgsPayload(bytes: Uint8Array): Promise<TgsAnalysis> {
  if (bytes.byteLength < 3 || bytes.byteLength > 64 * 1024) {
    throw new Error("TGS file size is outside the supported range");
  }
  if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) {
    throw new Error("File does not have a gzip header");
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const stream = new Blob([copy.buffer]).stream().pipeThrough(new DecompressionStream("gzip"));
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      total += part.value.byteLength;
      if (total > 1024 * 1024) {
        await reader.cancel();
        throw new Error("Expanded TGS data exceeds the 1 MiB safety limit");
      }
      chunks.push(part.value);
    }
  } finally {
    reader.releaseLock();
  }
  const jsonBytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    jsonBytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  let document: unknown;
  try {
    document = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(jsonBytes));
  } catch {
    throw new Error("TGS JSON is invalid");
  }
  if (!document || typeof document !== "object" || Array.isArray(document)) {
    throw new Error("TGS animation structure is invalid");
  }
  const data = document as Record<string, unknown>;
  const width = Number(data.w);
  const height = Number(data.h);
  const frameRate = Number(data.fr);
  const inPoint = Number(data.ip);
  const outPoint = Number(data.op);
  if (
    !Number.isFinite(width) || !Number.isFinite(height) ||
    !Number.isFinite(frameRate) || !Number.isFinite(inPoint) ||
    !Number.isFinite(outPoint) || width <= 0 || height <= 0 ||
    width > 4096 || height > 4096 || frameRate <= 0 ||
    outPoint <= inPoint || !Array.isArray(data.layers)
  ) {
    throw new Error("TGS animation metadata is incomplete or invalid");
  }
  const frames = Math.max(1, Math.round(outPoint - inPoint));
  return {
    width: Math.round(width),
    height: Math.round(height),
    frameRate: Math.round(frameRate * 100) / 100,
    frames,
    durationSeconds: Math.round((frames / frameRate) * 100) / 100,
    layers: data.layers.length,
    assets: Array.isArray(data.assets) ? data.assets.length : 0,
    version: typeof data.v === "string" ? data.v : "نامشخص",
  };
}

/** Normalize Persian reply-keyboard labels without Unicode property escapes. */
export function normalizeMenuLabel(value: string): string {
  return value.normalize("NFKC").toLocaleLowerCase("fa").replace(/[^a-z0-9\u0600-\u06FF]/gi, "");
}

/** Parse a whole-pack or one/many numbered sticker selection. Returns zero-based indices. */
export function parseStickerSelection(input: string, total: number): number[] | null {
  if (!Number.isInteger(total) || total < 1 || total > 200) return null;
  const normalized = input.trim().toLocaleLowerCase("fa").replace(/[۰-۹]/g, (digit) => String("۰۱۲۳۴۵۶۷۸۹".indexOf(digit)));
  if (["all", "همه", "کل", "کل پک", "همه پک"].includes(normalized)) return Array.from({ length: total }, (_, index) => index);
  if (!/^[0-9۰-۹\s,،؛;\-]+$/.test(input.trim())) return null;
  const result = new Set<number>();
  for (const raw of input.split(/[,،؛;\s]+/).filter(Boolean)) {
    const part = raw.replace(/[۰-۹]/g, (digit) => String("۰۱۲۳۴۵۶۷۸۹".indexOf(digit)));
    const range = part.match(/^(\d+)-(\d+)$/);
    if (range) { const start = Number(range[1]); const end = Number(range[2]); if (start < 1 || end < start || end > total || end - start > 199) return null; for (let value = start; value <= end; value++) result.add(value - 1); }
    else { if (!/^\d+$/.test(part)) return null; const value = Number(part); if (value < 1 || value > total) return null; result.add(value - 1); }
  }
  return result.size ? [...result].sort((a, b) => a - b) : null;
}

/** Remove only the selected emoji fallback, tolerating Unicode presentation selectors. */
export function stripMatchingEmojiFallback(value: string, expectedEmoji: string): string {
  const normalize = (input: string) => input.normalize("NFC").replace(/[\uFE0E\uFE0F]/g, "");
  const expected = normalize(expectedEmoji);
  if (!expected || !normalize(value).startsWith(expected)) return value;
  let offset = 0;
  for (const point of Array.from(value)) {
    offset += point.length;
    const prefix = value.slice(0, offset);
    if (normalize(prefix) === expected) break;
  }
  // Presentation selectors may occur immediately after the visible glyph.
  while (value.codePointAt(offset) === 0xfe0e || value.codePointAt(offset) === 0xfe0f) offset += 1;
  while (offset < value.length && /\s/.test(value[offset])) offset += 1;
  return value.slice(offset);
}

/** Remove the leading Unicode emoji fallback when a premium icon is rendered separately. */
export function stripLeadingEmojiFallback(value: string): string {
  const isEmoji = (point: number | undefined): point is number =>
    point !== undefined && ((point >= 0x1f000 && point <= 0x1faff) || (point >= 0x2600 && point <= 0x27ff));
  const readPoint = (offset: number) => {
    const point = value.codePointAt(offset);
    return point === undefined ? { point, size: 0 } : { point, size: point > 0xffff ? 2 : 1 };
  };
  let first = readPoint(0);
  if (!isEmoji(first.point)) return value;
  let offset = first.size;
  const consumeModifiers = () => {
    let next = readPoint(offset);
    while ([0xfe0e, 0xfe0f, 0x1f3fb, 0x1f3fc, 0x1f3fd, 0x1f3fe, 0x1f3ff, 0x20e3].includes(next.point ?? -1)) {
      offset += next.size;
      next = readPoint(offset);
    }
  };
  consumeModifiers();
  if (first.point >= 0x1f1e6 && first.point <= 0x1f1ff) {
    const next = readPoint(offset);
    if (next.point !== undefined && next.point >= 0x1f1e6 && next.point <= 0x1f1ff) { offset += next.size; consumeModifiers(); }
  }
  while (readPoint(offset).point === 0x200d) {
    offset += 1;
    const joined = readPoint(offset);
    if (!isEmoji(joined.point)) break;
    offset += joined.size;
    consumeModifiers();
  }
  while (offset < value.length && /\s/.test(value[offset])) offset += 1;
  return value.slice(offset);
}

/** Accept only small HTML documents for the owner-managed Mini App upload. */
export function isHtmlDocument(fileName: string, content: string): boolean {
  if (!/\.html?$/i.test(fileName) || !content.trim() || content.length > 512 * 1024) return false;
  return /<\s*(?:!doctype\s+html|html|head|body|main|div)\b/i.test(content);
}
