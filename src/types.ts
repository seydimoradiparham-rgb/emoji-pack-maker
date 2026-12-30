export type Env = {
  BOT_TOKEN: string;
  WEBHOOK_SECRET: string;
  STUDIO_URL?: string;
  SESSIONS: DurableObjectNamespace;
  ACCESS: DurableObjectNamespace;
};

export type TelegramUser = { id: number; username?: string; first_name?: string };
export type TelegramChat = { id: number; type: string; title?: string; username?: string };
export type TelegramDocument = {
  file_id: string;
  file_unique_id: string;
  file_name?: string;
  file_size?: number;
  mime_type?: string;
};
export type TelegramSticker = {
  file_id: string;
  file_unique_id: string;
  is_animated?: boolean;
  is_video?: boolean;
  format?: "static" | "animated" | "video";
  file_size?: number;
  emoji?: string;
  type?: "regular" | "mask" | "custom_emoji";
  custom_emoji_id?: string;
};
export type TelegramStickerSet = { name: string; title: string; sticker_type?: "regular" | "mask" | "custom_emoji"; stickers: TelegramSticker[] };
export type TelegramMessage = {
  message_id: number;
  from?: TelegramUser;
  chat: TelegramChat;
  text?: string;
  entities?: Array<{ type: string; offset: number; length: number; custom_emoji_id?: string }>;
  document?: TelegramDocument;
  sticker?: TelegramSticker;
  chat_shared?: { request_id: number; chat_id: number; title?: string; username?: string };
};
export type TelegramCallbackQuery = { id: string; from: TelegramUser; data?: string; message?: { message_id: number; chat: TelegramChat } };
export type TelegramUpdate = {
  update_id: number;
  message?: TelegramMessage;
  edited_message?: TelegramMessage;
  callback_query?: TelegramCallbackQuery;
};
export type CollectedSticker = {
  fileId: string;
  uniqueId: string;
  emoji: string;
  fileName: string;
};
export type Session =
  | { state: "idle" }
  | { state: "awaiting_title" }
  | { state: "awaiting_extract_selection"; packName: string; title: string; stickers: CollectedSticker[]; purpose?: "download" | "convert" }
  | { state: "collecting"; title: string; stickers: CollectedSticker[] }
  | { state: "extracting"; packName: string; stickers: CollectedSticker[]; nextIndex: number; failed: number; outputMode?: "individual" | "zip" }
  | {
      state: "processing";
      title: string;
      stickers: CollectedSticker[];
      setName: string;
      nextIndex: number;
      created: boolean;
      failed: number;
      lastError?: string;
      stickerType?: "custom_emoji" | "regular";
      linkType?: "addemoji" | "addstickers";
    };
export type TelegramResult<T> =
  | { ok: true; result: T }
  | {
      ok: false;
      description?: string;
      error_code?: number;
      parameters?: { retry_after?: number };
    };
