import { test } from "node:test";
import assert from "node:assert/strict";
import { vectorizePng } from "../src/vectorize.ts";

test("rejects non-PNG input before decoding", () => {
  assert.throws(() => vectorizePng(new Uint8Array(64)), /PNG/);
});

test("rejects files above the bounded input size", () => {
  assert.throws(() => vectorizePng(new Uint8Array(5 * 1024 * 1024 + 1)), /۵ مگابایت/);
});

test("rejects truncated PNG payloads", () => {
  const bytes = new Uint8Array(32);
  bytes.set([137,80,78,71,13,10,26,10]);
  assert.throws(() => vectorizePng(bytes), /ساختار PNG/);
});
