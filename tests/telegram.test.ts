import test from "node:test";
import assert from "node:assert/strict";
import { TelegramApiError, telegram } from "../src/telegram.ts";

const originalFetch = globalThis.fetch;

test("telegram returns the result for a successful Bot API response", async () => {
  globalThis.fetch = async (input, init) => {
    assert.equal(String(input), "https://api.telegram.org/bot123:token/getMe");
    assert.equal(init?.method, "POST");
    assert.equal(init?.headers && (init.headers as Record<string, string>)["content-type"], "application/json");
    assert.deepEqual(JSON.parse(String(init?.body)), { test: true });
    return Response.json({ ok: true, result: { id: 7, username: "test_bot" } });
  };
  try {
    assert.deepEqual(await telegram("123:token", "getMe", { test: true }), {
      id: 7,
      username: "test_bot",
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("telegram marks rate limits as retryable and preserves retry_after", async () => {
  globalThis.fetch = async () => Response.json({
    ok: false,
    error_code: 429,
    description: "Too Many Requests",
    parameters: { retry_after: 8 },
  }, { status: 429 });
  try {
    await assert.rejects(
      telegram("token", "sendMessage", {}),
      (error: unknown) => error instanceof TelegramApiError
        && error.retryable
        && error.retryAfter === 8
        && error.message === "Too Many Requests",
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("telegram does not retry ordinary client errors", async () => {
  globalThis.fetch = async () => Response.json({
    ok: false,
    error_code: 400,
    description: "Bad Request: invalid sticker",
  }, { status: 400 });
  try {
    await assert.rejects(
      telegram("token", "addStickerToSet", {}),
      (error: unknown) => error instanceof TelegramApiError
        && !error.retryable
        && error.message.includes("invalid sticker"),
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("telegram retries server errors", async () => {
  globalThis.fetch = async () => Response.json({
    ok: false,
    error_code: 502,
    description: "Bad Gateway",
  }, { status: 502 });
  try {
    await assert.rejects(
      telegram("token", "getMe", {}),
      (error: unknown) => error instanceof TelegramApiError && error.retryable,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("telegram treats network failures as retryable", async () => {
  globalThis.fetch = async () => {
    throw new Error("network unavailable");
  };
  try {
    await assert.rejects(
      telegram("token", "getMe", {}),
      (error: unknown) => error instanceof TelegramApiError
        && error.retryable
        && error.message === "network unavailable",
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("telegram treats unreadable responses as retryable", async () => {
  globalThis.fetch = async () => new Response("not-json", { status: 200 });
  try {
    await assert.rejects(
      telegram("token", "getMe", {}),
      (error: unknown) => error instanceof TelegramApiError
        && error.retryable
        && error.message.includes("unreadable"),
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});
