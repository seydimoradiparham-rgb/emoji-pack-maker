import { DurableObject } from "cloudflare:workers";

type Env = {
  BOT_TOKEN: string;
  WEBHOOK_SECRET: string;
  SESSIONS: DurableObjectNamespace<UserSession>;
};

type TelegramUser = { id: number; username?: string; first_name?: string };
type TelegramChat = { id: number; type: string };
type TelegramDocument = {
  file_id: string;
  file_unique_id: string;
  file_name?: string;
  file_size?: number;
  mime_type?: string;
};
type TelegramSticker = {
  file_id: string;
  file_unique_id: string;
  is_animated?: boolean;
  is_video?: boolean;
  file_size?: number;
  emoji?: string;
};
type TelegramMessage = {
  message_id: number;
  from?: TelegramUser;
  chat: TelegramChat;
  text?: string;
  document?: TelegramDocument;
  sticker?: TelegramSticker;
};
type TelegramUpdate = {
  update_id: number;
  message?: TelegramMessage;
  edited_message?: TelegramMessage;
};

type CollectedSticker = {
  fileId: string;
  uniqueId: string;
  emoji: string;
  fileName: string;
};

type Session =
  | { state: "idle" }
  | { state: "awaiting_title" }
  | {
      state: "collecting";
      title: string;
      stickers: CollectedSticker[];
    }
  | {
      state: "processing";
      title: string;
      stickers: CollectedSticker[];
      setName: string;
      nextIndex: number;
      failed: number;
      lastError?: string;
    };

type TelegramResult<T> = { ok: true; result: T } | {
  ok: false;
  description?: string;
  error_code?: number;
  parameters?: { retry_after?: number };
};

class TelegramApiError extends Error {
  constructor(
    message: string,
    readonly retryAfter?: number,
    readonly retryable = false,
  ) {
    super(message);
  }
}

async function telegram<T>(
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

  const body = await response.json() as TelegramResult<T>;
  if (!response.ok || !body.ok) {
    const code = body.ok ? response.status : body.error_code ?? response.status;
    const retryAfter = body.ok ? undefined : body.parameters?.retry_after;
    const message = body.ok ? response.statusText : body.description ?? "Telegram API error";
    throw new TelegramApiError(message, retryAfter, code === 429 || code >= 500);
  }
  return body.result;
}

function cleanCommand(text: string): string {
  return text.trim().split(/\s+/, 1)[0].split("@", 1)[0].toLowerCase();
}

function safeTitle(value: string): string | null {
  const title = value.trim().replace(/\s+/g, " ");
  return title.length >= 1 && title.length <= 64 ? title : null;
}

function isTgs(message: TelegramMessage): {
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

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/health") {
      return Response.json({ ok: true, service: "emoji-pack-maker" });
    }

    if (request.method !== "POST" || url.pathname !== "/webhook") {
      return new Response("Not found", { status: 404 });
    }

    if (!env.BOT_TOKEN || !env.WEBHOOK_SECRET) {
      return new Response("Worker secrets are not configured", { status: 503 });
    }

    const suppliedSecret = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
    if (suppliedSecret !== env.WEBHOOK_SECRET) {
      return new Response("Unauthorized", { status: 401 });
    }

    let update: TelegramUpdate;
    try {
      update = await request.json() as TelegramUpdate;
    } catch {
      return new Response("Invalid JSON", { status: 400 });
    }

    const message = update.message ?? update.edited_message;
    const userId = message?.from?.id;
    if (!userId) return Response.json({ ok: true, ignored: true });

    const id = env.SESSIONS.idFromName(String(userId));
    const session = env.SESSIONS.get(id);
    return session.fetch("https://session.internal/update", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(update),
    });
  },
};

export class UserSession extends DurableObject<Env> {
  private readonly storage: DurableObjectStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.storage = ctx.storage;
  }

  async fetch(request: Request): Promise<Response> {
    if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
    const update = await request.json() as TelegramUpdate;
    const lastUpdateId = await this.storage.get<number>("lastUpdateId");
    if (typeof lastUpdateId === "number" && update.update_id <= lastUpdateId) {
      return Response.json({ ok: true, duplicate: true });
    }
    await this.handleUpdate(update);
    await this.storage.put("lastUpdateId", update.update_id);
    return Response.json({ ok: true });
  }

  async alarm(): Promise<void> {
    const session = await this.storage.get<Session>("session");
    if (!session || session.state !== "processing") return;

    try {
      await this.processOneStep(session);
    } catch (error) {
      if (error instanceof TelegramApiError && error.retryable) {
        const delay = Math.max(1000, (error.retryAfter ?? 2) * 1000);
        await this.storage.setAlarm(Date.now() + delay);
        return;
      }

      session.lastError = error instanceof Error ? error.message : "Unknown error";
      if (session.nextIndex === 0) {
        const owner = await this.storage.get<number>("ownerId");
        await this.storage.put("session", { state: "idle" } satisfies Session);
        if (owner) {
          await this.send(owner, `تلگرام نتونست پک رو ایجاد کنه.\nخطا: ${session.lastError}\n\nفایل‌ها رو بررسی کن و دوباره تلاش کن.`);
        }
        await this.storage.deleteAlarm();
        return;
      }
      session.failed += 1;
      session.nextIndex += 1;
      await this.storage.put("session", session);
      await this.storage.setAlarm(Date.now() + 1000);
    }
  }

  private async handleUpdate(update: TelegramUpdate): Promise<void> {
    const message = update.message ?? update.edited_message;
    if (!message?.from || message.chat.type !== "private") return;

    const userId = message.from.id;
    const text = message.text?.trim() ?? "";
    const command = text.startsWith("/") ? cleanCommand(text) : "";

    if (command === "/start") {
      await this.send(userId,
        "سلام! به Emoji Pack Maker خوش اومدی.\n\nبرای ساخت پک ایموجی متحرک، /newpack رو بزن.");
      return;
    }

    if (command === "/newpack") {
      const current = await this.storage.get<Session>("session");
      if (current?.state === "processing") {
        await this.send(userId, "یک پک در حال ساخته. لطفاً تا پایان پردازش صبر کن.");
        return;
      }
      await this.storage.put("session", { state: "awaiting_title" } satisfies Session);
      await this.send(userId, "اسم پک رو بفرست. عنوان باید بین ۱ تا ۶۴ کاراکتر باشه.");
      return;
    }

    if (command === "/cancel") {
      const current = await this.storage.get<Session>("session");
      if (current?.state === "processing") {
        await this.send(userId, "ساخت پک شروع شده و از این مرحله قابل لغو نیست.");
        return;
      }
      await this.storage.put("session", { state: "idle" } satisfies Session);
      await this.send(userId, "عملیات لغو شد.");
      return;
    }

    if (command === "/status") {
      const current = await this.storage.get<Session>("session");
      if (current?.state === "collecting") {
        await this.send(userId, `تعداد فایل‌های دریافت‌شده: ${current.stickers.length}/200\nبرای شروع ساخت، /done رو بفرست.`);
      } else if (current?.state === "processing") {
        await this.send(userId, `پک در حال ساخته: ${Math.min(current.nextIndex, current.stickers.length)}/${current.stickers.length}`);
      } else {
        await this.send(userId, "فعلاً عملیات فعالی نداری. برای شروع /newpack رو بزن.");
      }
      return;
    }

    if (command === "/done") {
      const current = await this.storage.get<Session>("session");
      if (!current || current.state !== "collecting") {
        await this.send(userId, "اول با /newpack یک پک جدید بساز و فایل‌ها رو بفرست.");
        return;
      }
      if (current.stickers.length < 10) {
        await this.send(userId, `فعلاً ${current.stickers.length} فایل داری. برای ساخت پک حداقل ۱۰ فایل TGS لازمه.`);
        return;
      }

      const me = await telegram<{ id: number; username: string }>(
        this.env.BOT_TOKEN, "getMe", {},
      );
      const suffix = `_by_${me.username}`;
      const randomPart = crypto.randomUUID().replace(/-/g, "").slice(0, 8);
      const prefix = `epm_${randomPart}`;
      const setName = `${prefix}${suffix}`.slice(0, 64);

      await this.storage.put("ownerId", userId);
      const job: Session = {
        state: "processing",
        title: current.title,
        stickers: current.stickers,
        setName,
        nextIndex: 0,
        failed: 0,
      };
      await this.storage.put("session", job);
      await this.send(userId,
        `ساخت پک شروع شد! 🎉\nتعداد فایل‌ها: ${job.stickers.length}\nاین کار مرحله‌ای انجام می‌شه؛ با /status می‌تونی وضعیت رو ببینی.`);
      await this.storage.setAlarm(Date.now() + 100);
      return;
    }

    const current = await this.storage.get<Session>("session");
    if (current?.state === "awaiting_title") {
      const title = safeTitle(text);
      if (!title) {
        await this.send(userId, "عنوان نامعتبره؛ یک عنوان ۱ تا ۶۴ کاراکتری بفرست.");
        return;
      }
      await this.storage.put("session", {
        state: "collecting",
        title,
        stickers: [],
      } satisfies Session);
      await this.send(userId,
        "حالا فایل‌های TGS رو بفرست؛ می‌تونی در چند پیام ارسال کنی.\nحداقل ۱۰ و حداکثر ۲۰۰ فایل. وقتی تموم شد /done رو بفرست.");
      return;
    }

    if (current?.state === "collecting") {
      const incoming = isTgs(message);
      if (!incoming) {
        await this.send(userId, "این فایل TGS متحرک نیست یا پسوندش .tgs نیست. لطفاً فایل TGS بفرست.");
        return;
      }
      if (incoming.fileSize !== undefined && incoming.fileSize > 64 * 1024) {
        await this.send(userId, `فایل ${incoming.fileName} از محدودیت ۶۴ کیلوبایت TGS بزرگ‌تره و اضافه نشد.`);
        return;
      }
      if (current.stickers.some((item) => item.uniqueId === incoming.uniqueId)) {
        await this.send(userId, "این فایل قبلاً دریافت شده؛ نسخه تکراری اضافه نشد.");
        return;
      }
      if (current.stickers.length >= 200) {
        await this.send(userId, "ظرفیت این پک ۲۰۰ فایل است. برای ساخت همین پک /done رو بفرست.");
        return;
      }

      current.stickers.push({
        fileId: incoming.fileId,
        uniqueId: incoming.uniqueId,
        emoji: incoming.emoji,
        fileName: incoming.fileName,
      });
      await this.storage.put("session", current);

      const count = current.stickers.length;
      if (count === 1 || count % 10 === 0 || count === 200) {
        await this.send(userId, `دریافت شد ✅\n${count}/200 فایل TGS`);
      }
      return;
    }

    if (text && !command) {
      await this.send(userId, "برای شروع ساخت پک /newpack رو بزن.");
    }
  }

  private async processOneStep(job: Extract<Session, { state: "processing" }>): Promise<void> {
    const owner = await this.storage.get<number>("ownerId");

    if (!owner) {
      await this.storage.put("session", { state: "idle" } satisfies Session);
      return;
    }

    if (job.nextIndex === 0) {
      const firstBatch = job.stickers.slice(0, 50).map((item) => ({
        sticker: item.fileId,
        format: "animated",
        emoji_list: [item.emoji || "😀"],
      }));
      await telegram<boolean>(this.env.BOT_TOKEN, "createNewStickerSet", {
        user_id: owner,
        name: job.setName,
        title: job.title,
        sticker_type: "custom_emoji",
        stickers: firstBatch,
      });
      job.nextIndex = firstBatch.length;
      await this.storage.put("session", job);
      if (job.nextIndex < job.stickers.length) {
        await this.storage.setAlarm(Date.now() + 1000);
      } else {
        await this.finish(job, owner);
      }
      return;
    }

    if (job.nextIndex >= job.stickers.length) {
      await this.finish(job, owner);
      return;
    }

    const item = job.stickers[job.nextIndex];
    await telegram<boolean>(this.env.BOT_TOKEN, "addStickerToSet", {
      user_id: owner,
      name: job.setName,
      sticker: {
        sticker: item.fileId,
        format: "animated",
        emoji_list: [item.emoji || "😀"],
      },
    });

    job.nextIndex += 1;
    await this.storage.put("session", job);

    if (job.nextIndex % 10 === 0 || job.nextIndex === job.stickers.length) {
      await this.send(owner,
        `در حال ساخت پک… ${job.nextIndex}/${job.stickers.length}`);
    }

    if (job.nextIndex < job.stickers.length) {
      await this.storage.setAlarm(Date.now() + 1000);
    } else {
      await this.finish(job, owner);
    }
  }

  private async finish(
    job: Extract<Session, { state: "processing" }>,
    userId: number,
  ): Promise<void> {
    const succeeded = job.stickers.length - job.failed;
    const link = `https://t.me/addemoji/${job.setName}`;
    await this.send(userId,
      `پک ایموجی آماده شد! 🎉\n\nعنوان: ${job.title}\nموفق: ${succeeded}\nناموفق: ${job.failed}\n\nلینک پک:\n${link}`);
    await this.storage.put("session", { state: "idle" } satisfies Session);
    await this.storage.deleteAlarm();
  }

  private async send(chatId: number, text: string): Promise<void> {
    try {
      await telegram(this.env.BOT_TOKEN, "sendMessage", {
        chat_id: chatId,
        text,
        disable_web_page_preview: true,
      });
    } catch {
      // A notification failure must not mark a successfully added sticker as failed.
    }
  }
}
