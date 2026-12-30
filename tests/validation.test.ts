import test from "node:test";
import assert from "node:assert/strict";
import { cleanCommand, isAnimatedTgsSticker, isTgs, parseStickerSetName, parseStickerSelection, safeTitle, stripLeadingEmojiFallback } from "../src/validation.ts";
import type { TelegramMessage } from "../src/types.ts";

const base: TelegramMessage = {
  message_id: 1,
  chat: { id: 123, type: "private" },
};

test("cleanCommand handles bot usernames and mixed case", () => {
  assert.equal(cleanCommand(" /NeWPaCk@ExampleBot "), "/newpack");
});

test("safeTitle trims and collapses whitespace", () => {
  assert.equal(safeTitle("  My   Emoji   Pack "), "My Emoji Pack");
  assert.equal(safeTitle(""), null);
  assert.equal(safeTitle("x".repeat(65)), null);
});

test("isTgs accepts TGS documents case-insensitively", () => {
  const result = isTgs({
    ...base,
    document: {
      file_id: "file-1",
      file_unique_id: "unique-1",
      file_name: "ANIMATION.TGS",
      file_size: 2048,
    },
  });
  assert.equal(result?.fileId, "file-1");
  assert.equal(result?.emoji, "😀");
});

test("isTgs rejects non-TGS documents", () => {
  assert.equal(isTgs({
    ...base,
    document: {
      file_id: "file-2",
      file_unique_id: "unique-2",
      file_name: "image.json",
    },
  }), null);
});

test("isTgs accepts animated non-video stickers", () => {
  const result = isTgs({
    ...base,
    sticker: {
      file_id: "sticker-1",
      file_unique_id: "sticker-unique-1",
      is_animated: true,
      is_video: false,
      emoji: "✨",
    },
  });
  assert.equal(result?.emoji, "✨");
});

test("isTgs rejects video and static stickers", () => {
  assert.equal(isTgs({
    ...base,
    sticker: {
      file_id: "video-1",
      file_unique_id: "video-unique-1",
      is_animated: false,
      is_video: true,
    },
  }), null);
});

test("isValidUpdate accepts Telegram updates with a valid update_id", async () => {
  const { isValidUpdate } = await import("../src/validation.ts");
  assert.equal(isValidUpdate({ update_id: 0 }), true);
  assert.equal(isValidUpdate({ update_id: 123, message: base }), true);
});

test("isValidUpdate rejects malformed update envelopes", async () => {
  const { isValidUpdate } = await import("../src/validation.ts");
  assert.equal(isValidUpdate(null), false);
  assert.equal(isValidUpdate([]), false);
  assert.equal(isValidUpdate({}), false);
  assert.equal(isValidUpdate({ update_id: -1 }), false);
  assert.equal(isValidUpdate({ update_id: 1.5 }), false);
  assert.equal(isValidUpdate({ update_id: "12" }), false);
});

test("parseStickerSetName accepts Telegram emoji and sticker links", () => {
  assert.equal(parseStickerSetName("https://t.me/addemoji/MyPack_123"), "MyPack_123");
  assert.equal(parseStickerSetName("t.me/addstickers/StickerPack?start=abc"), "StickerPack");
  assert.equal(parseStickerSetName("MyPack_123"), "MyPack_123");
});
test("parseStickerSetName rejects unsafe or malformed names", () => {
  assert.equal(parseStickerSetName("https://evil.example/addemoji/Pack"), null);
  assert.equal(parseStickerSetName("bad name"), null);
  assert.equal(parseStickerSetName(""), null);
});


test("analyzeTgsPayload reads dimensions, frame rate, duration and layer count", async () => {
  const { analyzeTgsPayload } = await import("../src/validation.ts");
  const source = JSON.stringify({
    v: "5.7.4", w: 512, h: 512, fr: 30, ip: 0, op: 60,
    layers: [{ ty: 4 }, { ty: 4 }], assets: [{ id: "asset_0" }],
  });
  const compressed = new Blob([source]).stream().pipeThrough(new CompressionStream("gzip"));
  const bytes = new Uint8Array(await new Response(compressed).arrayBuffer());
  const result = await analyzeTgsPayload(bytes);
  assert.deepEqual(result, {
    width: 512, height: 512, frameRate: 30, frames: 60,
    durationSeconds: 2, layers: 2, assets: 1, version: "5.7.4",
  });
});

test("analyzeTgsPayload rejects invalid gzip and malformed animation metadata", async () => {
  const { analyzeTgsPayload } = await import("../src/validation.ts");
  await assert.rejects(() => analyzeTgsPayload(new Uint8Array([1, 2, 3])), /gzip header/);
  const source = JSON.stringify({ w: 512, h: 512, fr: 0, ip: 0, op: 30, layers: [] });
  const compressed = new Blob([source]).stream().pipeThrough(new CompressionStream("gzip"));
  const bytes = new Uint8Array(await new Response(compressed).arrayBuffer());
  await assert.rejects(() => analyzeTgsPayload(bytes), /metadata/);
});

test("normalizeMenuLabel matches Persian reply-keyboard labels with emoji", async () => {
  const { normalizeMenuLabel } = await import("../src/validation.ts");
  assert.equal(normalizeMenuLabel("🧩 ساخت پک ایموجی"), normalizeMenuLabel("ساخت پک ایموجی"));
  assert.equal(normalizeMenuLabel("📥 دانلود پک"), normalizeMenuLabel("دانلود پک"));
  assert.equal(normalizeMenuLabel("پایان ساخت پک"), normalizeMenuLabel("پایان‌ ساخت پک"));
});

test("parseStickerSelection supports whole pack, one item, ranges and Persian digits", () => {
  assert.deepEqual(parseStickerSelection("همه", 5), [0, 1, 2, 3, 4]);
  assert.deepEqual(parseStickerSelection("3", 5), [2]);
  assert.deepEqual(parseStickerSelection("1, ۳، 5", 5), [0, 2, 4]);
  assert.deepEqual(parseStickerSelection("2-4", 5), [1, 2, 3]);
  assert.equal(parseStickerSelection("0", 5), null);
  assert.equal(parseStickerSelection("1-6", 5), null);
});

test("stripMatchingEmojiFallback removes the selected Premium icon fallback exactly once", async () => {
  const { stripMatchingEmojiFallback } = await import("../src/validation.ts");
  assert.equal(stripMatchingEmojiFallback("🧩 ساخت پک", "🧩"), "ساخت پک");
  assert.equal(stripMatchingEmojiFallback("❤️ تنظیمات", "❤"), "تنظیمات");
  assert.equal(stripMatchingEmojiFallback("👍🏽 ادامه", "👍🏽"), "ادامه");
  assert.equal(stripMatchingEmojiFallback("👨‍👩‍👧‍👦 خانواده", "👨‍👩‍👧‍👦"), "خانواده");
  assert.equal(stripMatchingEmojiFallback("📥 دانلود", "🧩"), "📥 دانلود");
});

test("stripLeadingEmojiFallback removes full flags, skin tones and joined emoji", async () => {
  const { stripLeadingEmojiFallback } = await import("../src/validation.ts");
  assert.equal(stripLeadingEmojiFallback("👍🏽 ادامه"), "ادامه");
  assert.equal(stripLeadingEmojiFallback("🇨🇦 کشور"), "کشور");
  assert.equal(stripLeadingEmojiFallback("👨‍👩‍👧‍👦 خانواده"), "خانواده");
  assert.equal(stripLeadingEmojiFallback("🧩 ساخت"), "ساخت");
});

test("stripLeadingEmojiFallback removes one leading emoji but keeps the label", async () => {
  const { stripLeadingEmojiFallback } = await import("../src/validation.ts");
  assert.equal(stripLeadingEmojiFallback("🧩 ساخت پک ایموجی"), "ساخت پک ایموجی");
  assert.equal(stripLeadingEmojiFallback("ساخت پک ایموجی"), "ساخت پک ایموجی");
});

test("isHtmlDocument accepts HTML and rejects wrong extensions or invalid content", async () => {
  const { isHtmlDocument } = await import("../src/validation.ts");
  assert.equal(isHtmlDocument("studio.html", "<!doctype html><html><body>ok</body></html>"), true);
  assert.equal(isHtmlDocument("studio.htm", "<html><main>ok</main></html>"), true);
  assert.equal(isHtmlDocument("studio.txt", "<html></html>"), false);
  assert.equal(isHtmlDocument("studio.html", "plain text"), false);
  assert.equal(isHtmlDocument("studio.html", " ".repeat(20)), false);
  assert.equal(isHtmlDocument("studio.html", "x".repeat(512 * 1024 + 1)), false);
});


test("isAnimatedTgsSticker supports current Telegram format and legacy flags", () => {
  assert.equal(isAnimatedTgsSticker({ format: "animated" }), true);
  assert.equal(isAnimatedTgsSticker({ format: "static", is_animated: true }), false);
  assert.equal(isAnimatedTgsSticker({ format: "video", is_video: true }), false);
  assert.equal(isAnimatedTgsSticker({ is_animated: true, is_video: false }), true);
  assert.equal(isAnimatedTgsSticker({ is_animated: false, is_video: false }), false);
});
