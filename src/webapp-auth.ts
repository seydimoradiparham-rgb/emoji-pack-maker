/** Verify Telegram Mini App initData using the official WebAppData HMAC scheme. */
export async function verifyWebAppUser(initData: string, token: string, nowSeconds = Math.floor(Date.now() / 1000)): Promise<number | null> {
  if (!initData || initData.length > 12_000 || !token) return null;
  const params = new URLSearchParams(initData);
  const suppliedHash = params.get("hash");
  const authDate = Number(params.get("auth_date"));
  const userRaw = params.get("user");
  if (!suppliedHash || !/^[a-f0-9]{64}$/i.test(suppliedHash) || !Number.isInteger(authDate) || !userRaw) return null;
  if (authDate > nowSeconds + 30 || nowSeconds - authDate > 300) return null;

  params.delete("hash");
  params.delete("signature");
  const checkString = [...params.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => key + "=" + value)
    .join("\n");

  const encoder = new TextEncoder();
  const secretKey = await crypto.subtle.importKey(
    "raw", encoder.encode("WebAppData"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  const secret = await crypto.subtle.sign("HMAC", secretKey, encoder.encode(token));
  const validationKey = await crypto.subtle.importKey(
    "raw", secret, { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  const digest = new Uint8Array(await crypto.subtle.sign("HMAC", validationKey, encoder.encode(checkString)));
  const calculated = [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  if (calculated !== suppliedHash.toLowerCase()) return null;

  try {
    const user = JSON.parse(userRaw) as { id?: unknown };
    return typeof user.id === "number" && Number.isSafeInteger(user.id) && user.id > 0 ? user.id : null;
  } catch {
    return null;
  }
}
