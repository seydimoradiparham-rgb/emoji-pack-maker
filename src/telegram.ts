import type { TelegramResult } from "./types.ts";

export class TelegramApiError extends Error {
  constructor(
    message: string,
    readonly retryAfter?: number,
    readonly retryable = false,
  ) {
    super(message);
  }
}

export async function telegram<T>(
  token: string,
  method: string,
  payload: Record<string, unknown>,
): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
  } catch (error) {
    throw new TelegramApiError(
      error instanceof Error ? error.message : "Network error",
      undefined,
      true,
    );
  }

  let body: TelegramResult<T>;
  try {
    body = await response.json() as TelegramResult<T>;
  } catch {
    throw new TelegramApiError("Telegram returned an unreadable response", undefined, true);
  }

  if (!response.ok || !body.ok) {
    const code = body.ok ? response.status : body.error_code ?? response.status;
    const retryAfter = body.ok ? undefined : body.parameters?.retry_after;
    const message = body.ok ? response.statusText : body.description ?? "Telegram API error";
    throw new TelegramApiError(message, retryAfter, code === 429 || code >= 500);
  }
  return body.result;
}
