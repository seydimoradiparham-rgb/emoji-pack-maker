import test from "node:test";
import assert from "node:assert/strict";
import { cleanCommand, isTgs, parseStickerSetName, safeTitle } from "../src/validation.ts";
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
