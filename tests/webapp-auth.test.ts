import test from "node:test";
import assert from "node:assert/strict";
import { verifyWebAppUser } from "../src/webapp-auth.ts";

async function makeInitData(token: string, user: unknown, authDate: number): Promise<string> {
  const params = new URLSearchParams({ auth_date: String(authDate), query_id: "AAE-test", user: JSON.stringify(user) });
  const checkString = [...params.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => k + "=" + v).join("\n");
  const encoder = new TextEncoder();
  const secretKey = await crypto.subtle.importKey("raw", encoder.encode("WebAppData"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const secret = await crypto.subtle.sign("HMAC", secretKey, encoder.encode(token));
  const validationKey = await crypto.subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const digest = new Uint8Array(await crypto.subtle.sign("HMAC", validationKey, encoder.encode(checkString)));
  params.set("hash", [...digest].map((b) => b.toString(16).padStart(2, "0")).join(""));
  return params.toString();
}

test("verifyWebAppUser accepts correctly signed, fresh Telegram initData", async () => {
  const now = 1_800_000_000;
  const data = await makeInitData("test-token", { id: 7311727652 }, now);
  assert.equal(await verifyWebAppUser(data, "test-token", now), 7311727652);
});

test("verifyWebAppUser rejects a changed payload and a wrong token", async () => {
  const now = 1_800_000_000;
  const data = await makeInitData("test-token", { id: 42 }, now);
  assert.equal(await verifyWebAppUser(data + "&query_id=changed", "test-token", now), null);
  assert.equal(await verifyWebAppUser(data, "wrong-token", now), null);
});

test("verifyWebAppUser rejects stale, future, malformed and invalid-user payloads", async () => {
  const now = 1_800_000_000;
  assert.equal(await verifyWebAppUser(await makeInitData("test-token", { id: 42 }, now - 301), "test-token", now), null);
  assert.equal(await verifyWebAppUser(await makeInitData("test-token", { id: 42 }, now + 31), "test-token", now), null);
  assert.equal(await verifyWebAppUser("hash=bad&auth_date=1&user=%7B%7D", "test-token", now), null);
  assert.equal(await verifyWebAppUser(await makeInitData("test-token", { id: "42" }, now), "test-token", now), null);
});
