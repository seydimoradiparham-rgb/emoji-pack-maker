import { DurableObject } from "cloudflare:workers";
import type { Env, Session, TelegramUpdate } from "./types.ts";
import { TelegramApiError, telegram } from "./telegram.ts";
import { cleanCommand, isTgs, isValidUpdate, safeTitle } from "./validation.ts";
import { AccessControl, OWNER_ID } from "./access.ts";

export { AccessControl };

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/health") {
      return Response.json({ ok: true, service: "emoji-pack-maker" });
    }

    // One-time setup page: the webhook secret is submitted in the HTTPS POST
    // body, never placed in the URL or browser history.
    if (request.method === "GET" && url.pathname === "/setup") {
      return new Response(`<!doctype html>
<html lang="en"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Emoji Pack Maker setup</title>
<style>body{font:16px system-ui;max-width:480px;margin:40px auto;padding:0 18px}input,button{box-sizing:border-box;width:100%;padding:13px;margin:8px 0}#result{white-space:pre-wrap}</style>
<h2>Connect Telegram webhook</h2>
<p>Enter the WEBHOOK_SECRET saved in Cloudflare. It will be sent securely in the request body and will not be stored by this page.</p>
<form id="f"><input id="s" type="password" autocomplete="off" placeholder="WEBHOOK_SECRET" required><button>Connect bot</button></form>
<p id="result"></p>
<script>
document.getElementById('f').addEventListener('submit',async e=>{e.preventDefault();const out=document.getElementById('result');out.textContent='Connecting…';try{const r=await fetch('/setup',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({secret:document.getElementById('s').value})});const j=await r.json();out.textContent=j.ok?'Webhook connected successfully. You can close this page.':(j.error||'Setup failed');if(j.ok){document.getElementById('s').value='';}}catch(_){out.textContent='Network error. Please try again.';}});
</script></html>`, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
    }

    if (request.method === "POST" && url.pathname === "/setup") {
      if (!env.BOT_TOKEN || !env.WEBHOOK_SECRET) {
        return Response.json({ ok: false, error: "Worker secrets are not configured" }, { status: 503 });
      }
      try {
        const body = await request.json() as { secret?: unknown };
        if (typeof body.secret !== "string" || body.secret !== env.WEBHOOK_SECRET) {
          return Response.json({ ok: false, error: "Secret did not match" }, { status: 401 });
        }
        await telegram<boolean>(env.BOT_TOKEN, "setWebhook", {
          url: `${url.origin}/webhook`,
          secret_token: env.WEBHOOK_SECRET,
          allowed_updates: ["message", "edited_message", "callback_query"],
        });
        return Response.json({ ok: true });
      } catch {
        return Response.json({ ok: false, error: "Telegram webhook setup failed. Check the bot token and try again." }, { status: 502 });
      }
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
      const body: unknown = await request.json();
      if (!isValidUpdate(body)) return new Response("Invalid Telegram update", { status: 400 });
      update = body;
    } catch {
      return new Response("Invalid JSON", { status: 400 });
    }

    const message = update.message ?? update.edited_message;
    const userId = message?.from?.id ?? update.callback_query?.from.id;
    if (!userId) return Response.json({ ok: true, ignored: true });

    // Refresh Telegram's allowed update types when the owner opens admin.
    // Older webhook registrations may not include callback_query, which makes inline editor buttons appear unresponsive.
    if (userId === OWNER_ID && cleanCommand(message?.text ?? "") === "/admin") {
      try {
        await telegram<boolean>(env.BOT_TOKEN, "setWebhook", {
          url: `${url.origin}/webhook`,
          secret_token: env.WEBHOOK_SECRET,
          allowed_updates: ["message", "edited_message", "callback_query"],
        });
      } catch {
        // Keep the admin panel usable; webhook errors can be diagnosed separately.
      }
    }

    const access = env.ACCESS.get(env.ACCESS.idFromName("global"));
    const permission = await access.fetch("https://access.internal/check?userId=" + userId);
    const accessResult = await permission.json() as { allowed: boolean };
    if (!accessResult.allowed) {
      if (message?.text?.trim().startsWith("/start")) await telegram(env.BOT_TOKEN, "sendMessage", { chat_id: userId, text: "⛔ دسترسی شما به این بات فعال نیست." });
      return Response.json({ ok: true, denied: true });
    }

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
      session.failed += 1;
      session.nextIndex += 1;
      if (!session.created && session.nextIndex >= session.stickers.length) {
        const owner = await this.storage.get<number>("ownerId");
        await this.storage.put("session", { state: "idle" } satisfies Session);
        await this.storage.deleteAlarm();
        if (owner) {
          await this.send(owner,
            "تلگرام هیچ‌کدام از فایل‌ها رو برای ساخت پک قبول نکرد. فایل‌های TGS رو بررسی کن و دوباره تلاش کن.");
        }
        return;
      }
      await this.storage.put("session", session);
      await this.storage.setAlarm(Date.now() + 1000);
    }
  }

  private async handleUpdate(update: TelegramUpdate): Promise<void> {
    const message = update.message ?? update.edited_message;
    const callback = update.callback_query;
    const userId = message?.from?.id ?? callback?.from.id;
    if (!userId) return;
    if (callback) {
      if (userId !== OWNER_ID || !callback.data?.startsWith("editor:")) { await telegram(this.env.BOT_TOKEN, "answerCallbackQuery", { callback_query_id: callback.id, text: "این گزینه در دسترس نیست." }); return; }
      const action = callback.data.slice(7);
      if (action === "home") {
        await this.storage.delete("editorState");
        await telegram(this.env.BOT_TOKEN, "answerCallbackQuery", { callback_query_id: callback.id });
        await telegram(this.env.BOT_TOKEN, "sendMessage", { chat_id: userId, text: "🧩 ویرایشگر حرفه‌ای\nاز کدام بخش می‌خواهی شروع کنی؟", reply_markup: { inline_keyboard: [[{ text: "💬 پیام‌ها", callback_data: "editor:messages" }], [{ text: "⌨️ دکمه‌های منو", callback_data: "editor:menus" }], [{ text: "📣 پیش‌نویس پست کانال", callback_data: "editor:post" }]] } }); return;
      }
      if (action === "messages" || action === "menus" || action === "post") {
        const rows: Array<[string,string]> = action === "messages" ? [["welcome","👋 خوش‌آمدگویی"],["ask_title","🏷 درخواست نام پک"],["invalid_title","⚠️ عنوان نامعتبر"],["collecting","📥 راهنمای دریافت فایل"],["idle_prompt","💡 پیام حالت عادی"]] : action === "menus" ? [["newpack","➕ ساخت پک"],["status","📊 وضعیت"],["cancel","✖️ لغو"],["admin","⚙️ مدیریت"]] : [["post","📝 متن پست"]];
        const keyboard = rows.map(([key,label]) => [{ text: label, callback_data: "editor:pick:" + action + ":" + key }]); keyboard.push([{ text: "↩️ بازگشت", callback_data: "editor:home" }]);
        await telegram(this.env.BOT_TOKEN, "answerCallbackQuery", { callback_query_id: callback.id });
        await telegram(this.env.BOT_TOKEN, "sendMessage", { chat_id: userId, text: action === "messages" ? "پیامی را برای ویرایش انتخاب کن:" : action === "menus" ? "دکمه‌ای را برای ویرایش انتخاب کن:" : "متن پیش‌نویس پست را ویرایش کن:", reply_markup: { inline_keyboard: keyboard } }); return;
      }
      if (action.startsWith("pick:")) {
        const [,group,key] = action.split(":");
        const access = this.env.ACCESS.get(this.env.ACCESS.idFromName("global")); const response = await access.fetch("https://access.internal/config"); const {config} = await response.json() as {config:Record<string,unknown>};
        if (group === "post") { const draft = await this.storage.get<{text:string;entities?:Array<{type:string;offset:number;length:number;custom_emoji_id?:string}>;buttons:Array<{text:string;url:string}>}>("channelDraft"); if (!draft) { await this.send(userId,"اول با /post یک پیش‌نویس بساز."); return; } await this.storage.put("editorState",{target:"post",field:"post_text"}); await telegram(this.env.BOT_TOKEN,"answerCallbackQuery",{callback_query_id:callback.id}); await telegram(this.env.BOT_TOKEN,"sendMessage",{chat_id:userId,text:"نسخه فعلی پست:\n\n"+draft.text+"\n\nمتن و ایموجی را با هم در یک پیام بفرست؛ ایموجی سفارشی را مستقیماً داخل پیام قرار بده."}); return; }
        const menu = group === "menus"; const textKey = menu ? "menu_text_" + key : "text_" + key; const emojiKey = menu ? "emoji_menu_" + key : "emoji_" + key;
        const fallback:Record<string,string> = {welcome:"✨ به Emoji Pack Maker خوش اومدی!\n\nبرای ساخت پک /newpack رو بزن.",ask_title:"اسم پک رو بفرست. عنوان باید بین ۱ تا ۶۴ کاراکتر باشه.",invalid_title:"عنوان نامعتبره؛ یک عنوان ۱ تا ۶۴ کاراکتری بفرست.",collecting:"حالا فایل‌های TGS رو بفرست؛ وقتی تموم شد /done رو بفرست.",idle_prompt:"برای شروع ساخت پک /newpack رو بزن.",newpack:"/newpack",status:"/status",cancel:"/cancel",admin:"/admin"};
        const current = typeof config[textKey] === "string" && config[textKey] ? String(config[textKey]) : fallback[key]; const emoji = typeof config[emojiKey] === "string" && config[emojiKey] ? String(config[emojiKey]) : "تنظیم نشده"; const style = typeof config["menu_style_" + key] === "string" ? String(config["menu_style_" + key]) : "primary";
        await telegram(this.env.BOT_TOKEN,"answerCallbackQuery",{callback_query_id:callback.id});
        await telegram(this.env.BOT_TOKEN,"sendMessage",{chat_id:userId,text:"نسخه فعلی:\n\n"+current+"\n\nایموجی‌های سفارشی فعلی هم داخل متن ذخیره می‌شوند.\n\nمتن جدید را همراه ایموجی(های) پریمیوم در یک پیام بفرست؛ نیازی به ارسال شناسه نیست."+(menu ? "\nرنگ دکمه: "+style : ""),reply_markup:{inline_keyboard:[[ {text:"✏️ ویرایش متن + ایموجی",callback_data:"editor:field:"+(menu?"menu_label:":"message_text:")+key} ],...(menu ? [[{text:"🎨 رنگ دکمه",callback_data:"editor:field:menu_style:"+key}]] : []),[{text:"↩️ برگشت",callback_data:"editor:"+group}]]}}); return;
      }
      if (action.startsWith("field:")) { const [,field,key] = action.split(":"); await this.storage.put("editorState",{target:key,field}); const prompts:Record<string,string>={message_text:"متن جدید را در پیام بعدی بفرست.",message_emoji:"شناسه ایموجی سفارشی را بفرست؛ برای حذف «حذف» را بفرست.",menu_label:"عنوان جدید دکمه را بفرست.",menu_emoji:"شناسه ایموجی سفارشی را بفرست؛ برای حذف «حذف» را بفرست.",menu_style:"یکی از این رنگ‌ها را بفرست: primary ، success یا danger."}; await telegram(this.env.BOT_TOKEN,"answerCallbackQuery",{callback_query_id:callback.id}); await this.send(userId,prompts[field] ?? "مقدار جدید را بفرست."); return; }
      await telegram(this.env.BOT_TOKEN, "answerCallbackQuery", { callback_query_id: callback.id }); return;
    }
    if (!message?.from || message.chat.type !== "private") return;
    
    if (message.chat_shared) {
      const shared = message.chat_shared;
      if (userId !== OWNER_ID || shared.request_id !== 73117) return;
      try {
        const me = await telegram<{ id: number }>(this.env.BOT_TOKEN, "getMe", {});
        const member = await telegram<{ status: string; can_post_messages?: boolean }>(this.env.BOT_TOKEN, "getChatMember", { chat_id: shared.chat_id, user_id: me.id });
        if ((member.status !== "administrator" && member.status !== "creator") || (member.status === "administrator" && member.can_post_messages === false)) {
          await telegram(this.env.BOT_TOKEN, "sendMessage", { chat_id: userId, text: "🔴 بات در این کانال مدیر نیست یا مجوز ارسال پست ندارد. دسترسی‌ها را اصلاح کن و دوباره انتخاب کن." });
          return;
        }
        const access = this.env.ACCESS.get(this.env.ACCESS.idFromName("global"));
        await access.fetch("https://access.internal/config", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ actorId: userId, patch: { channel: String(shared.chat_id), channel_title: shared.title ?? shared.username ?? String(shared.chat_id) } }) });
        await telegram(this.env.BOT_TOKEN, "sendMessage", { chat_id: userId, text: "🟢 کانال انتخاب و تأیید شد: " + (shared.title ?? shared.username ?? shared.chat_id) + "\nحالا با /post متن پست را بساز." });
      } catch {
        await telegram(this.env.BOT_TOKEN, "sendMessage", { chat_id: userId, text: "🔴 بررسی کانال ناموفق بود. مطمئن شو بات مدیر کانال است و دوباره تلاش کن." });
      }
      return;
    }
    const text = message.text?.trim() ?? "";
    const command = text.startsWith("/") ? cleanCommand(text) : "";
    if (userId === OWNER_ID && command === "/editor") { await this.storage.delete("editorState"); await telegram(this.env.BOT_TOKEN,"sendMessage",{chat_id:userId,text:"🧩 ویرایشگر حرفه‌ای\nنسخه فعلی هر بخش را می‌بینی و فقط همان قسمت را تغییر می‌دهی.",reply_markup:{inline_keyboard:[[ {text:"💬 پیام‌های بات",callback_data:"editor:messages"} ],[{text:"⌨️ دکمه‌های منو",callback_data:"editor:menus"}],[{text:"📣 پیش‌نویس پست کانال",callback_data:"editor:post"}]]}}); return; }
    const editorState = await this.storage.get<{target:string;field:string}>("editorState");
    if (userId === OWNER_ID && editorState && text && !command) {
      if (editorState.field === "post_text") { const draft = await this.storage.get<{text:string;buttons:Array<{text:string;url:string;icon_custom_emoji_id?:string;style?:string}>}>("channelDraft"); if (!draft) { await this.storage.delete("editorState"); await this.send(userId,"پیش‌نویسی وجود ندارد؛ اول /post را بساز."); return; } draft.text = text.slice(0,3900); await this.storage.put("channelDraft",draft); }
      else { const menu = editorState.field.startsWith("menu_"); const key = editorState.target; const patch:Record<string,unknown>={}; if (editorState.field === "message_text") patch["text_"+key] = text.slice(0,3500); if (editorState.field === "menu_label") patch["menu_text_"+key] = text.slice(0,64); if (editorState.field === "message_emoji" || editorState.field === "menu_emoji") { if (text !== "حذف" && !/^\\d{5,30}$/.test(text)) { await this.send(userId,"شناسه معتبر نیست؛ عدد شناسه ایموجی را بفرست یا «حذف» را ارسال کن."); return; } patch[(menu?"emoji_menu_":"emoji_")+key] = text === "حذف" ? "" : text; } if (editorState.field === "menu_style") { if (!["primary","success","danger"].includes(text)) { await this.send(userId,"رنگ معتبر نیست؛ primary یا success یا danger را بفرست."); return; } patch["menu_style_"+key] = text; } if (Object.keys(patch).length) { const access=this.env.ACCESS.get(this.env.ACCESS.idFromName("global")); await access.fetch("https://access.internal/config",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({actorId:userId,patch})}); } }
      await this.storage.delete("editorState"); await this.send(userId,"🟢 تغییر ذخیره شد. برای دیدن نتیجه /editor را باز کن."); return;
    }

    if (command === "/allow" || command === "/deny") {
      if (userId !== OWNER_ID) { await this.send(userId, "⛔ این دستور فقط برای مالک بات فعاله."); return; }
      const targetId = Number(text.split(/\s+/)[1]);
      if (!Number.isSafeInteger(targetId) || targetId <= 0) { await this.send(userId, "فرمت درست: " + command + " 123456789"); return; }
      const access = this.env.ACCESS.get(this.env.ACCESS.idFromName("global"));
      const result = await access.fetch("https://access.internal" + command, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ actorId: userId, userId: targetId }) });
      const data = await result.json() as { ok?: boolean; error?: string };
      await this.send(userId, data.ok ? (command === "/allow" ? "🟢 دسترسی کاربر " + targetId + " فعال شد." : "🔴 دسترسی کاربر " + targetId + " حذف شد.") : (data.error ?? "عملیات انجام نشد."));
      return;
    }

    if (command === "/users") {
      if (userId !== OWNER_ID) { await this.send(userId, "⛔ فقط مالک بات."); return; }
      const access = this.env.ACCESS.get(this.env.ACCESS.idFromName("global"));
      const response = await access.fetch("https://access.internal/users");
      const data = await response.json() as { users: number[] };
      await this.send(userId, data.users.length ? "👥 کاربران مجاز (" + data.users.length + ")\n\n" + data.users.map((id) => "• " + id).join("\n") : "هنوز کاربری اضافه نشده.");
      return;
    }

    if (command === "/texts") {
      if (userId !== OWNER_ID) { await this.send(userId, "⛔ فقط مالک بات."); return; }
      await this.send(userId, "✍️ کلیدهای متن قابل ویرایش:\n• welcome\n• ask_title\n• invalid_title\n• collecting\n• idle_prompt\n\nویرایش یکجای متن و ایموجی:\n/editmessage ask_title | متن دلخواه | CUSTOM_EMOJI_ID\nویرایش یکجای دکمه منو:\n/editmenu newpack | ساخت پک | CUSTOM_EMOJI_ID | success\nنمونه قدیمی:\n/settext ask_title|متن دلخواه");
      return;
    }

    if (command === "/settext") {
      if (userId !== OWNER_ID) { await this.send(userId, "⛔ فقط مالک بات."); return; }
      const value = text.slice(text.indexOf(" ") + 1);
      const split = value.indexOf("|");
      const key = value.slice(0, split).trim();
      const content = value.slice(split + 1).trim();
      if (split < 0 || !/^[a-z0-9_]{2,32}$/.test(key) || !content || content.length > 3500) {
        await this.send(userId, "فرمت: /settext welcome|متن جدید\nکلید فقط حروف انگلیسی، عدد و _ باشد.");
        return;
      }
      const access = this.env.ACCESS.get(this.env.ACCESS.idFromName("global"));
      await access.fetch("https://access.internal/config", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ actorId: userId, patch: { ["text_" + key]: content } }) });
      await this.send(userId, "🟢 متن «" + key + "» ذخیره شد.");
      return;
    }

    if (command === "/setemoji") {
      if (userId !== OWNER_ID) { await this.send(userId, "⛔ فقط مالک بات."); return; }
      const value = text.slice(text.indexOf(" ") + 1);
      const split = value.indexOf("|");
      const key = value.slice(0, split).trim();
      const emojiId = value.slice(split + 1).trim();
      if (split < 0 || !/^[a-z0-9_]{2,32}$/.test(key) || !/^\d{5,30}$/.test(emojiId)) {
        await this.send(userId, "فرمت: /setemoji welcome|CUSTOM_EMOJI_ID");
        return;
      }
      const access = this.env.ACCESS.get(this.env.ACCESS.idFromName("global"));
      await access.fetch("https://access.internal/config", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ actorId: userId, patch: { ["emoji_" + key]: emojiId } }) });
      await this.send(userId, "🟢 شناسه ایموجی پریمیوم برای «" + key + "» ذخیره شد.");
      return;
    }

    if (command === "/editmessage") {
      if (userId !== OWNER_ID) { await this.send(userId, "⛔ فقط مالک بات."); return; }
      const parts = text.slice(text.indexOf(" ") + 1).split("|").map((part) => part.trim());
      const [key, content, emojiId] = parts;
      if (!key || !/^[a-z0-9_]{2,32}$/.test(key) || !content || content.length > 3500 || (emojiId && !/^\\d{5,30}$/.test(emojiId))) {
        await this.send(userId, "فرمت یکپارچه: /editmessage welcome | متن پیام | CUSTOM_EMOJI_ID اختیاری");
        return;
      }
      const access = this.env.ACCESS.get(this.env.ACCESS.idFromName("global"));
      await access.fetch("https://access.internal/config", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ actorId: userId, patch: { ["text_" + key]: content, ["emoji_" + key]: emojiId || "" } }) });
      await this.send(userId, "🟢 متن و ایموجی پیام «" + key + "» با هم ذخیره شدند.");
      return;
    }

    if (command === "/editmenu") {
      if (userId !== OWNER_ID) { await this.send(userId, "⛔ فقط مالک بات."); return; }
      const parts = text.slice(text.indexOf(" ") + 1).split("|").map((part) => part.trim());
      const [key, label, emojiId, style] = parts;
      if (!key || !["newpack", "status", "cancel", "admin"].includes(key) || !label || label.length > 64 || (emojiId && !/^\\d{5,30}$/.test(emojiId)) || (style && !["primary", "success", "danger"].includes(style))) {
        await this.send(userId, "فرمت یکپارچه: /editmenu newpack | عنوان دکمه | CUSTOM_EMOJI_ID اختیاری | primary/success/danger اختیاری");
        return;
      }
      const access = this.env.ACCESS.get(this.env.ACCESS.idFromName("global"));
      await access.fetch("https://access.internal/config", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ actorId: userId, patch: { ["menu_text_" + key]: label, ["emoji_menu_" + key]: emojiId || "", ["menu_style_" + key]: style || (key === "cancel" ? "danger" : "primary") } }) });
      await this.send(userId, "🟢 متن، ایموجی و رنگ دکمه «" + key + "» با هم ذخیره شدند.");
      return;
    }

    if (command === "/choosechannel") {
      if (userId !== OWNER_ID) { await this.send(userId, "⛔ فقط مالک بات."); return; }
      await telegram(this.env.BOT_TOKEN, "sendMessage", {
        chat_id: userId,
        text: "کانال موردنظر را از فهرست انتخاب کن. بات باید از قبل مدیر کانال باشد و مجوز ارسال پست داشته باشد.",
        reply_markup: { keyboard: [[{ text: "📣 انتخاب کانال", request_chat: { request_id: 73117, chat_is_channel: true, bot_is_member: true, bot_administrator_rights: { can_manage_chat: true, can_post_messages: true } } }]], resize_keyboard: true, one_time_keyboard: true },
      });
      return;
    }

    if (command === "/channel") {
      if (userId !== OWNER_ID) { await this.send(userId, "⛔ فقط مالک بات."); return; }
      const channel = text.split(/\s+/)[1];
      if (!channel || !/^(@[A-Za-z0-9_]{5,}|-100\d{5,})$/.test(channel)) {
        await this.send(userId, "فرمت: /channel @YourChannel یا /channel -1001234567890\nبات باید در کانال مدیر و دارای مجوز ارسال پست باشد.");
        return;
      }
      try {
        const me = await telegram<{ id: number }>(this.env.BOT_TOKEN, "getMe", {});
        const member = await telegram<{ status: string; can_post_messages?: boolean }>(this.env.BOT_TOKEN, "getChatMember", { chat_id: channel, user_id: me.id });
        if ((member.status !== "administrator" && member.status !== "creator") || (member.status === "administrator" && member.can_post_messages === false)) {
          await this.send(userId, "🔴 بات در این کانال مدیر نیست. ابتدا بات را مدیر کن و مجوز ارسال پست بده.");
          return;
        }
      } catch {
        await this.send(userId, "🔴 کانال پیدا نشد یا بات به آن دسترسی ندارد. شناسه یا آیدی کانال را بررسی کن.");
        return;
      }
      const access = this.env.ACCESS.get(this.env.ACCESS.idFromName("global"));
      await access.fetch("https://access.internal/config", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ actorId: userId, patch: { channel } }) });
      await this.send(userId, "🟢 کانال تأیید و ذخیره شد: " + channel);
      return;
    }

    if (command === "/post") {
      if (userId !== OWNER_ID) { await this.send(userId, "⛔ فقط مالک بات."); return; }
      const content = text.slice(text.indexOf(" ") + 1).trim();
      if (!content || content.length > 3900) {
        await this.send(userId, "فرمت: /post متن پست\nسپس برای افزودن دکمه: /button عنوان | https://example.com\nو در پایان /publish");
        return;
      }
      await this.storage.put("channelDraft", { text: content, buttons: [] });
      await this.send(userId, "📝 پیش‌نویس ذخیره شد. برای افزودن دکمه لینک‌دار بفرست:\n/button عنوان دکمه | https://example.com\nبرای انتشار /publish را بزن.");
      return;
    }

    if (command === "/button") {
      if (userId !== OWNER_ID) { await this.send(userId, "⛔ فقط مالک بات."); return; }
      const parts = text.slice(text.indexOf(" ") + 1).split("|").map((part) => part.trim());
      const [label, link, emojiId, styleValue] = parts;
      const style = styleValue || undefined;
      const draft = await this.storage.get<{ text: string; buttons: Array<{ text: string; url: string; icon_custom_emoji_id?: string; style?: string }> }>("channelDraft");
      if (!draft || draft.buttons.length >= 8 || parts.length < 2 || !label || label.length > 64 || !link || !/^https:\/\//i.test(link) || link.length > 2048 ||
          (emojiId && !/^\d{5,30}$/.test(emojiId)) ||
          (style && !["primary", "success", "danger"].includes(style))) {
        await this.send(userId, "فرمت: /button عنوان | https://example.com | CUSTOM_EMOJI_ID اختیاری | primary/success/danger اختیاری");
        return;
      }
      draft.buttons.push({ text: label, url: link, ...(emojiId ? { icon_custom_emoji_id: emojiId } : {}), ...(style ? { style } : {}) });
      await this.storage.put("channelDraft", draft);
      await this.send(userId, "🟢 دکمه اضافه شد. تعداد دکمه‌ها: " + draft.buttons.length + "\nبرای انتشار /publish را بزن.");
      return;
    }

    if (command === "/draft") {
      if (userId !== OWNER_ID) { await this.send(userId, "⛔ فقط مالک بات."); return; }
      const draft = await this.storage.get<{ text: string; buttons: Array<{ text: string; url: string }> }>("channelDraft");
      const access = this.env.ACCESS.get(this.env.ACCESS.idFromName("global"));
      const response = await access.fetch("https://access.internal/config");
      const { config } = await response.json() as { config: Record<string, unknown> };
      const channel = typeof config.channel_title === "string" ? config.channel_title : (typeof config.channel === "string" ? config.channel : "انتخاب نشده");
      if (!draft) { await this.send(userId, "📋 وضعیت انتشار\nکانال: " + channel + "\nپیش‌نویس فعالی وجود ندارد.\nبرای ساخت: /post متن"); return; }
      await this.send(userId, "📋 وضعیت انتشار\nکانال: " + channel + "\nمتن: " + draft.text.length + " کاراکتر\nدکمه‌ها: " + draft.buttons.length + "/8\nبرای مشاهده: /preview");
      return;
    }

    if (command === "/preview") {
      if (userId !== OWNER_ID) { await this.send(userId, "⛔ فقط مالک بات."); return; }
      const draft = await this.storage.get<{ text: string; buttons: Array<{ text: string; url: string; icon_custom_emoji_id?: string; style?: string }> }>("channelDraft");
      if (!draft) { await this.send(userId, "پیش‌نویسی وجود ندارد. ابتدا /post را بفرست."); return; }
      await telegram(this.env.BOT_TOKEN, "sendMessage", {
        chat_id: userId,
        text: "🔎 پیش‌نمایش پست کانال\n\n" + draft.text,
        ...(draft.buttons.length ? { reply_markup: { inline_keyboard: draft.buttons.map((button) => [{ text: button.text, url: button.url, ...(button.icon_custom_emoji_id ? { icon_custom_emoji_id: button.icon_custom_emoji_id } : {}), ...(button.style ? { style: button.style } : {}) }]) } } : {}),
      });
      return;
    }

    if (command === "/clearbuttons") {
      if (userId !== OWNER_ID) { await this.send(userId, "⛔ فقط مالک بات."); return; }
      const draft = await this.storage.get<{ text: string; buttons: Array<{ text: string; url: string }> }>("channelDraft");
      if (!draft) { await this.send(userId, "پیش‌نویسی وجود ندارد."); return; }
      draft.buttons = [];
      await this.storage.put("channelDraft", draft);
      await this.send(userId, "🟢 همه دکمه‌های پیش‌نویس پاک شدند.");
      return;
    }

    if (command === "/publish") {
      if (userId !== OWNER_ID) { await this.send(userId, "⛔ فقط مالک بات."); return; }
      const draft = await this.storage.get<{ text: string; buttons: Array<{ text: string; url: string; icon_custom_emoji_id?: string; style?: string }> }>("channelDraft");
      const access = this.env.ACCESS.get(this.env.ACCESS.idFromName("global"));
      const response = await access.fetch("https://access.internal/config");
      const { config } = await response.json() as { config: Record<string, unknown> };
      const channel = config.channel;
      if (!draft || typeof channel !== "string") {
        await this.send(userId, "اول کانال را با /channel @YourChannel و پیش‌نویس را با /post تنظیم کن.");
        return;
      }
      try {
        await telegram(this.env.BOT_TOKEN, "sendMessage", {
          chat_id: channel,
          text: draft.text,
        ...(draft.entities?.length ? { entities: draft.entities } : {}),
        ...(draft.entities?.length ? { entities: draft.entities } : {}),
          disable_web_page_preview: false,
          ...(draft.buttons.length ? { reply_markup: { inline_keyboard: draft.buttons.map((button) => [{ text: button.text, url: button.url, ...(button.icon_custom_emoji_id ? { icon_custom_emoji_id: button.icon_custom_emoji_id } : {}), ...(button.style ? { style: button.style } : {}) }]) } } : {}),
        });
        await this.storage.delete("channelDraft");
        await this.send(userId, "🟢 پست با هویت کانال منتشر شد.");
      } catch (error) {
        await this.send(userId, "🔴 انتشار ناموفق بود. مطمئن شو بات در کانال مدیر و مجوز ارسال پست دارد. خطا: " + (error instanceof Error ? error.message : "unknown"));
      }
      return;
    }

    if (command === "/admin") {
      if (userId !== OWNER_ID) { await this.send(userId, "⛔ فقط مالک بات."); return; }
      const adminText = [
        "⚙️ پنل مدیریت",
        "",
        "👥 دسترسی کاربران",
        "/allow 123456789 — افزودن کاربر",
        "/deny 123456789 — حذف کاربر",
        "/users — فهرست کاربران",
        "",
        "✍️ ویرایش محتوا و ایموجی",
        "برای ویرایش تعاملی، دکمه «ویرایشگر حرفه‌ای» را بزن.",
        "",
        "📣 انتشار کانال",
        "/choosechannel — انتخاب کانال از فهرست",
        "/channel @name — انتخاب دستی کانال",
        "/post متن — ساخت پیش‌نویس",
        "/button عنوان | URL | EmojiID | style — دکمه پست با ایموجی و رنگ",
        "/draft — وضعیت کانال و پیش‌نویس",
        "/preview — پیش‌نمایش پست",
        "/clearbuttons — پاک‌کردن دکمه‌ها",
        "/publish — انتشار پست",
        "",
        "شناسه مالک: " + OWNER_ID
      ].join("\n");
      await telegram(this.env.BOT_TOKEN, "sendMessage", { chat_id: userId, text: adminText, reply_markup: { inline_keyboard: [[{ text: "🧩 باز کردن ویرایشگر حرفه‌ای", callback_data: "editor:home" }]] } });
      return;
    }

    if (command === "/start") {
      const access = this.env.ACCESS.get(this.env.ACCESS.idFromName("global"));
      const response = await access.fetch("https://access.internal/config");
      const { config } = await response.json() as { config: Record<string, unknown> };
      const welcome = typeof config.text_welcome === "string" ? config.text_welcome : "✨ به Emoji Pack Maker خوش اومدی!\n\nبرای ساخت پک /newpack رو بزن.\nحداقل ۱ و حداکثر ۲۰۰ فایل TGS پشتیبانی می‌شه.";
      const emojiId = typeof config.emoji_welcome === "string" ? config.emoji_welcome : undefined;
      const menuButton = (fallback: string, key: string, defaultStyle: string) => ({
        text: typeof config["menu_text_" + key] === "string" && config["menu_text_" + key] ? config["menu_text_" + key] : fallback,
        style: typeof config["menu_style_" + key] === "string" ? config["menu_style_" + key] : defaultStyle,
        ...(typeof config["emoji_menu_" + key] === "string" && config["emoji_menu_" + key] ? { icon_custom_emoji_id: config["emoji_menu_" + key] } : {}),
      });
      const keyboard = [
        [menuButton("/newpack", "newpack", "success"), menuButton("/status", "status", "primary")],
        [menuButton("/cancel", "cancel", "danger")],
        ...(userId === OWNER_ID ? [[menuButton("/admin", "admin", "primary")]] : []),
      ];
      await telegram(this.env.BOT_TOKEN, "sendMessage", {
        chat_id: userId,
        text: welcome,
        ...(emojiId && welcome.startsWith("✨") ? { entities: [{ type: "custom_emoji", offset: 0, length: 1, custom_emoji_id: emojiId }] } : {}),
        reply_markup: { keyboard, resize_keyboard: true, is_persistent: true },
      });
      return;
    }
    if (command === "/newpack") {
      const current = await this.storage.get<Session>("session");
      if (current?.state === "processing") {
        await this.send(userId, "یک پک در حال ساخته. لطفاً تا پایان پردازش صبر کن.");
        return;
      }
      if (current?.state === "collecting" || current?.state === "awaiting_title") {
        await this.send(userId, "یک عملیات ساخت پک از قبل بازه. برای شروع دوباره اول /cancel رو بفرست تا فایل‌های فعلی پاک بشن.");
        return;
      }
      await this.storage.put("session", { state: "awaiting_title" } satisfies Session);
      await this.sendConfigured(userId, "ask_title", "اسم پک رو بفرست. عنوان باید بین ۱ تا ۶۴ کاراکتر باشه.");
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
      if (current.stickers.length < 1) {
        await this.send(userId, `فعلاً ${current.stickers.length} فایل داری. برای ساخت پک حداقل ۱ فایل TGS لازمه.`);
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
        created: false,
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
        await this.sendConfigured(userId, "invalid_title", "عنوان نامعتبره؛ یک عنوان ۱ تا ۶۴ کاراکتری بفرست.");
        return;
      }
      await this.storage.put("session", {
        state: "collecting",
        title,
        stickers: [],
      } satisfies Session);
      await this.sendConfigured(userId, "collecting", "حالا فایل‌های TGS رو بفرست؛ می‌تونی در چند پیام ارسال کنی.\nحداقل ۱ و حداکثر ۲۰۰ فایل. وقتی تموم شد /done رو بفرست.");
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
      await this.sendConfigured(userId, "idle_prompt", "برای شروع ساخت پک /newpack رو بزن.");
    }
  }

  private async processOneStep(job: Extract<Session, { state: "processing" }>): Promise<void> {
    const owner = await this.storage.get<number>("ownerId");

    if (!owner) {
      await this.storage.put("session", { state: "idle" } satisfies Session);
      return;
    }

    if (!job.created) {
      const item = job.stickers[job.nextIndex];
      if (!item) {
        await this.storage.put("session", { state: "idle" } satisfies Session);
        await this.storage.deleteAlarm();
        await this.send(owner, "پردازش پک متوقف شد؛ وضعیت فایل‌ها نامعتبر بود. لطفاً دوباره پک را بساز.");
        return;
      }

      try {
        await telegram<boolean>(this.env.BOT_TOKEN, "createNewStickerSet", {
          user_id: owner,
          name: job.setName,
          title: job.title,
          sticker_type: "custom_emoji",
          stickers: [{
            sticker: item.fileId,
            format: "animated",
            emoji_list: [item.emoji || "😀"],
          }],
        });
      } catch (createError) {
        // The API may create the set successfully while its response is lost.
        // Reconcile both the set and the first sticker before advancing.
        try {
          const set = await telegram<{ stickers?: Array<{ file_unique_id?: string }> }>(
            this.env.BOT_TOKEN, "getStickerSet", { name: job.setName },
          );
          const firstStickerExists = set.stickers?.some(
            (sticker) => sticker.file_unique_id === item.uniqueId,
          );
          if (!firstStickerExists) {
            // The set exists but the first add did not take effect. Complete it
            // in-place rather than retrying createNewStickerSet with an occupied name.
            await telegram<boolean>(this.env.BOT_TOKEN, "addStickerToSet", {
              user_id: owner,
              name: job.setName,
              sticker: {
                sticker: item.fileId,
                format: "animated",
                emoji_list: [item.emoji || "😀"],
              },
            });
          }
        } catch (recoveryError) {
          if (recoveryError instanceof TelegramApiError && recoveryError.retryable) {
            throw recoveryError;
          }
          throw createError;
        }
      }

      job.created = true;
      job.nextIndex += 1;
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
    if (!item) {
      await this.storage.put("session", { state: "idle" } satisfies Session);
      await this.storage.deleteAlarm();
      await this.send(owner, "پردازش پک متوقف شد؛ وضعیت فایل‌ها نامعتبر بود. لطفاً دوباره پک را بساز.");
      return;
    }

    try {
      await telegram<boolean>(this.env.BOT_TOKEN, "addStickerToSet", {
        user_id: owner,
        name: job.setName,
        sticker: {
          sticker: item.fileId,
          format: "animated",
          emoji_list: [item.emoji || "😀"],
        },
      });
    } catch (addError) {
      // A lost response can leave the sticker added remotely while this job
      // still points at it. Inspect the set before retrying or counting failure.
      try {
        const set = await telegram<{ stickers?: Array<{ file_unique_id?: string }> }>(
          this.env.BOT_TOKEN, "getStickerSet", { name: job.setName },
        );
        if (!set.stickers?.some((sticker) => sticker.file_unique_id === item.uniqueId)) {
          throw addError;
        }
      } catch (recoveryError) {
        if (recoveryError instanceof TelegramApiError && recoveryError.retryable) {
          throw recoveryError;
        }
        throw addError;
      }
    }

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

  private async sendConfigured(chatId: number, key: string, fallback: string): Promise<void> {
    let value = fallback;
    let entities: Array<{type:string;offset:number;length:number;custom_emoji_id?:string}> = [];
    try {
      const access = this.env.ACCESS.get(this.env.ACCESS.idFromName("global"));
      const response = await access.fetch("https://access.internal/config");
      const data = await response.json() as { config?: Record<string, unknown> };
      const configured = data.config?.["text_" + key];
      if (typeof configured === "string" && configured.length > 0) value = configured;
      const saved = data.config?.["entities_" + key];
      if (Array.isArray(saved)) entities = saved.filter((e): e is {type:string;offset:number;length:number;custom_emoji_id:string} => !!e && typeof e === "object" && (e as any).type === "custom_emoji" && Number.isInteger((e as any).offset) && Number.isInteger((e as any).length) && typeof (e as any).custom_emoji_id === "string");
    } catch {
      // Keep the built-in message if configuration storage is temporarily unavailable.
    }
    try {
      await telegram(this.env.BOT_TOKEN, "sendMessage", {
        chat_id: chatId,
        text: value,
        ...(entities.length ? { entities } : {}),
        disable_web_page_preview: true,
      });
    } catch {
      // Keep notification failures from interrupting the user's session.
    }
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
}      if (userId === OWNER_ID && editorState && text && !command) {
       const customEntities = (message.entities ?? []).filter((entity) => entity.type === "custom_emoji" && entity.custom_emoji_id).map((entity) => ({ type: "custom_emoji", offset: entity.offset, length: entity.length, custom_emoji_id: entity.custom_emoji_id }));
       if (editorState.field === "post_text") {
         const draft = await this.storage.get<{text:string;entities?:Array<{type:string;offset:number;length:number;custom_emoji_id?:string}>;buttons:Array<{text:string;url:string;icon_custom_emoji_id?:string;style?:string}>}>("channelDraft");
         if (!draft) { await this.storage.delete("editorState"); await this.send(userId,"پیش‌نویسی وجود ندارد؛ اول /post را بساز."); return; }
         draft.text = text.slice(0,3900);
         draft.entities = customEntities;
         await this.storage.put("channelDraft",draft);
       } else {
         const menu = editorState.field.startsWith("menu_"); const key = editorState.target; const patch:Record<string,unknown>={};
         if (editorState.field === "message_text") {
           patch["text_"+key] = text.slice(0,3500);
           patch["entities_"+key] = customEntities;
         }
         if (editorState.field === "menu_label") {
           patch["menu_text_"+key] = text.slice(0,64);
           patch["emoji_menu_"+key] = customEntities[0]?.custom_emoji_id ?? "";
         }
         if (editorState.field === "menu_style") { if (!["primary","success","danger"].includes(text)) { await this.send(userId,"رنگ معتبر نیست؛ primary یا success یا danger را بفرست."); return; } patch["menu_style_"+key] = text; }
         if (Object.keys(patch).length) { const access=this.env.ACCESS.get(this.env.ACCESS.idFromName("global")); await access.fetch("https://access.internal/config",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({actorId:userId,patch})}); }
       }
       await this.storage.delete("editorState"); await this.send(userId,"🟢 متن و ایموجی‌های سفارشی همراه جایگاهشان ذخیره شدند."); return;
     } { DurableObject } from "cloudflare:workers";
import type { Env, Session, TelegramUpdate } from "./types.ts";
import { TelegramApiError, telegram } from "./telegram.ts";
import { cleanCommand, isTgs, isValidUpdate, safeTitle } from "./validation.ts";
import { AccessControl, OWNER_ID } from "./access.ts";

export { AccessControl };

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/health") {
      return Response.json({ ok: true, service: "emoji-pack-maker" });
    }

    // One-time setup page: the webhook secret is submitted in the HTTPS POST
    // body, never placed in the URL or browser history.
    if (request.method === "GET" && url.pathname === "/setup") {
      return new Response(`<!doctype html>
<html lang="en"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Emoji Pack Maker setup</title>
<style>body{font:16px system-ui;max-width:480px;margin:40px auto;padding:0 18px}input,button{box-sizing:border-box;width:100%;padding:13px;margin:8px 0}#result{white-space:pre-wrap}</style>
<h2>Connect Telegram webhook</h2>
<p>Enter the WEBHOOK_SECRET saved in Cloudflare. It will be sent securely in the request body and will not be stored by this page.</p>
<form id="f"><input id="s" type="password" autocomplete="off" placeholder="WEBHOOK_SECRET" required><button>Connect bot</button></form>
<p id="result"></p>
<script>
document.getElementById('f').addEventListener('submit',async e=>{e.preventDefault();const out=document.getElementById('result');out.textContent='Connecting…';try{const r=await fetch('/setup',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({secret:document.getElementById('s').value})});const j=await r.json();out.textContent=j.ok?'Webhook connected successfully. You can close this page.':(j.error||'Setup failed');if(j.ok){document.getElementById('s').value='';}}catch(_){out.textContent='Network error. Please try again.';}});
</script></html>`, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
    }

    if (request.method === "POST" && url.pathname === "/setup") {
      if (!env.BOT_TOKEN || !env.WEBHOOK_SECRET) {
        return Response.json({ ok: false, error: "Worker secrets are not configured" }, { status: 503 });
      }
      try {
        const body = await request.json() as { secret?: unknown };
        if (typeof body.secret !== "string" || body.secret !== env.WEBHOOK_SECRET) {
          return Response.json({ ok: false, error: "Secret did not match" }, { status: 401 });
        }
        await telegram<boolean>(env.BOT_TOKEN, "setWebhook", {
          url: `${url.origin}/webhook`,
          secret_token: env.WEBHOOK_SECRET,
          allowed_updates: ["message", "edited_message", "callback_query"],
        });
        return Response.json({ ok: true });
      } catch {
        return Response.json({ ok: false, error: "Telegram webhook setup failed. Check the bot token and try again." }, { status: 502 });
      }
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
      const body: unknown = await request.json();
      if (!isValidUpdate(body)) return new Response("Invalid Telegram update", { status: 400 });
      update = body;
    } catch {
      return new Response("Invalid JSON", { status: 400 });
    }

    const message = update.message ?? update.edited_message;
    const userId = message?.from?.id ?? update.callback_query?.from.id;
    if (!userId) return Response.json({ ok: true, ignored: true });

    // Refresh Telegram's allowed update types when the owner opens admin.
    // Older webhook registrations may not include callback_query, which makes inline editor buttons appear unresponsive.
    if (userId === OWNER_ID && cleanCommand(message?.text ?? "") === "/admin") {
      try {
        await telegram<boolean>(env.BOT_TOKEN, "setWebhook", {
          url: `${url.origin}/webhook`,
          secret_token: env.WEBHOOK_SECRET,
          allowed_updates: ["message", "edited_message", "callback_query"],
        });
      } catch {
        // Keep the admin panel usable; webhook errors can be diagnosed separately.
      }
    }

    const access = env.ACCESS.get(env.ACCESS.idFromName("global"));
    const permission = await access.fetch("https://access.internal/check?userId=" + userId);
    const accessResult = await permission.json() as { allowed: boolean };
    if (!accessResult.allowed) {
      if (message?.text?.trim().startsWith("/start")) await telegram(env.BOT_TOKEN, "sendMessage", { chat_id: userId, text: "⛔ دسترسی شما به این بات فعال نیست." });
      return Response.json({ ok: true, denied: true });
    }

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
      session.failed += 1;
      session.nextIndex += 1;
      if (!session.created && session.nextIndex >= session.stickers.length) {
        const owner = await this.storage.get<number>("ownerId");
        await this.storage.put("session", { state: "idle" } satisfies Session);
        await this.storage.deleteAlarm();
        if (owner) {
          await this.send(owner,
            "تلگرام هیچ‌کدام از فایل‌ها رو برای ساخت پک قبول نکرد. فایل‌های TGS رو بررسی کن و دوباره تلاش کن.");
        }
        return;
      }
      await this.storage.put("session", session);
      await this.storage.setAlarm(Date.now() + 1000);
    }
  }

  private async handleUpdate(update: TelegramUpdate): Promise<void> {
    const message = update.message ?? update.edited_message;
    const callback = update.callback_query;
    const userId = message?.from?.id ?? callback?.from.id;
    if (!userId) return;
    if (callback) {
      if (userId !== OWNER_ID || !callback.data?.startsWith("editor:")) { await telegram(this.env.BOT_TOKEN, "answerCallbackQuery", { callback_query_id: callback.id, text: "این گزینه در دسترس نیست." }); return; }
      const action = callback.data.slice(7);
      if (action === "home") {
        await this.storage.delete("editorState");
        await telegram(this.env.BOT_TOKEN, "answerCallbackQuery", { callback_query_id: callback.id });
        await telegram(this.env.BOT_TOKEN, "sendMessage", { chat_id: userId, text: "🧩 ویرایشگر حرفه‌ای\nاز کدام بخش می‌خواهی شروع کنی؟", reply_markup: { inline_keyboard: [[{ text: "💬 پیام‌ها", callback_data: "editor:messages" }], [{ text: "⌨️ دکمه‌های منو", callback_data: "editor:menus" }], [{ text: "📣 پیش‌نویس پست کانال", callback_data: "editor:post" }]] } }); return;
      }
      if (action === "messages" || action === "menus" || action === "post") {
        const rows: Array<[string,string]> = action === "messages" ? [["welcome","👋 خوش‌آمدگویی"],["ask_title","🏷 درخواست نام پک"],["invalid_title","⚠️ عنوان نامعتبر"],["collecting","📥 راهنمای دریافت فایل"],["idle_prompt","💡 پیام حالت عادی"]] : action === "menus" ? [["newpack","➕ ساخت پک"],["status","📊 وضعیت"],["cancel","✖️ لغو"],["admin","⚙️ مدیریت"]] : [["post","📝 متن پست"]];
        const keyboard = rows.map(([key,label]) => [{ text: label, callback_data: "editor:pick:" + action + ":" + key }]); keyboard.push([{ text: "↩️ بازگشت", callback_data: "editor:home" }]);
        await telegram(this.env.BOT_TOKEN, "answerCallbackQuery", { callback_query_id: callback.id });
        await telegram(this.env.BOT_TOKEN, "sendMessage", { chat_id: userId, text: action === "messages" ? "پیامی را برای ویرایش انتخاب کن:" : action === "menus" ? "دکمه‌ای را برای ویرایش انتخاب کن:" : "متن پیش‌نویس پست را ویرایش کن:", reply_markup: { inline_keyboard: keyboard } }); return;
      }
      if (action.startsWith("pick:")) {
        const [,group,key] = action.split(":");
        const access = this.env.ACCESS.get(this.env.ACCESS.idFromName("global")); const response = await access.fetch("https://access.internal/config"); const {config} = await response.json() as {config:Record<string,unknown>};
        if (group === "post") { const draft = await this.storage.get<{text:string;entities?:Array<{type:string;offset:number;length:number;custom_emoji_id?:string}>;buttons:Array<{text:string;url:string}>}>("channelDraft"); if (!draft) { await this.send(userId,"اول با /post یک پیش‌نویس بساز."); return; } await this.storage.put("editorState",{target:"post",field:"post_text"}); await telegram(this.env.BOT_TOKEN,"answerCallbackQuery",{callback_query_id:callback.id}); await telegram(this.env.BOT_TOKEN,"sendMessage",{chat_id:userId,text:"نسخه فعلی پست:\n\n"+draft.text+"\n\nمتن و ایموجی را با هم در یک پیام بفرست؛ ایموجی سفارشی را مستقیماً داخل پیام قرار بده."}); return; }
        const menu = group === "menus"; const textKey = menu ? "menu_text_" + key : "text_" + key; const emojiKey = menu ? "emoji_menu_" + key : "emoji_" + key;
        const fallback:Record<string,string> = {welcome:"✨ به Emoji Pack Maker خوش اومدی!\n\nبرای ساخت پک /newpack رو بزن.",ask_title:"اسم پک رو بفرست. عنوان باید بین ۱ تا ۶۴ کاراکتر باشه.",invalid_title:"عنوان نامعتبره؛ یک عنوان ۱ تا ۶۴ کاراکتری بفرست.",collecting:"حالا فایل‌های TGS رو بفرست؛ وقتی تموم شد /done رو بفرست.",idle_prompt:"برای شروع ساخت پک /newpack رو بزن.",newpack:"/newpack",status:"/status",cancel:"/cancel",admin:"/admin"};
        const current = typeof config[textKey] === "string" && config[textKey] ? String(config[textKey]) : fallback[key]; const emoji = typeof config[emojiKey] === "string" && config[emojiKey] ? String(config[emojiKey]) : "تنظیم نشده"; const style = typeof config["menu_style_" + key] === "string" ? String(config["menu_style_" + key]) : "primary";
        await telegram(this.env.BOT_TOKEN,"answerCallbackQuery",{callback_query_id:callback.id});
        await telegram(this.env.BOT_TOKEN,"sendMessage",{chat_id:userId,text:"نسخه فعلی:\n\n"+current+"\n\nایموجی فعلی: "+emoji+(menu ? "\nرنگ دکمه: "+style : "")+"\n\nمتن و ایموجی را با هم و در یک پیام بفرست. اگر ایموجی سفارشی پریمیوم می‌خواهی، آن را مستقیماً داخل همین پیام قرار بده. برای حذف ایموجی سفارشی، پیام را بدون آن بفرست.",reply_markup:{inline_keyboard:[[ {text:"✏️ ویرایش متن + ایموجی",callback_data:"editor:field:"+(menu?"menu_label:":"message_text:")+key} ],...(menu ? [[{text:"🎨 رنگ دکمه",callback_data:"editor:field:menu_style:"+key}]] : []),[{text:"↩️ برگشت",callback_data:"editor:"+group}]]}}); return;
      }
      if (action.startsWith("field:")) { const [,field,key] = action.split(":"); await this.storage.put("editorState",{target:key,field}); const prompts:Record<string,string>={message_text:"متن جدید را در پیام بعدی بفرست.",message_emoji:"شناسه ایموجی سفارشی را بفرست؛ برای حذف «حذف» را بفرست.",menu_label:"عنوان جدید دکمه را بفرست.",menu_emoji:"شناسه ایموجی سفارشی را بفرست؛ برای حذف «حذف» را بفرست.",menu_style:"یکی از این رنگ‌ها را بفرست: primary ، success یا danger."}; await telegram(this.env.BOT_TOKEN,"answerCallbackQuery",{callback_query_id:callback.id}); await this.send(userId,prompts[field] ?? "مقدار جدید را بفرست."); return; }
      await telegram(this.env.BOT_TOKEN, "answerCallbackQuery", { callback_query_id: callback.id }); return;
    }
    if (!message?.from || message.chat.type !== "private") return;
    
    if (message.chat_shared) {
      const shared = message.chat_shared;
      if (userId !== OWNER_ID || shared.request_id !== 73117) return;
      try {
        const me = await telegram<{ id: number }>(this.env.BOT_TOKEN, "getMe", {});
        const member = await telegram<{ status: string; can_post_messages?: boolean }>(this.env.BOT_TOKEN, "getChatMember", { chat_id: shared.chat_id, user_id: me.id });
        if ((member.status !== "administrator" && member.status !== "creator") || (member.status === "administrator" && member.can_post_messages === false)) {
          await telegram(this.env.BOT_TOKEN, "sendMessage", { chat_id: userId, text: "🔴 بات در این کانال مدیر نیست یا مجوز ارسال پست ندارد. دسترسی‌ها را اصلاح کن و دوباره انتخاب کن." });
          return;
        }
        const access = this.env.ACCESS.get(this.env.ACCESS.idFromName("global"));
        await access.fetch("https://access.internal/config", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ actorId: userId, patch: { channel: String(shared.chat_id), channel_title: shared.title ?? shared.username ?? String(shared.chat_id) } }) });
        await telegram(this.env.BOT_TOKEN, "sendMessage", { chat_id: userId, text: "🟢 کانال انتخاب و تأیید شد: " + (shared.title ?? shared.username ?? shared.chat_id) + "\nحالا با /post متن پست را بساز." });
      } catch {
        await telegram(this.env.BOT_TOKEN, "sendMessage", { chat_id: userId, text: "🔴 بررسی کانال ناموفق بود. مطمئن شو بات مدیر کانال است و دوباره تلاش کن." });
      }
      return;
    }
    const text = message.text?.trim() ?? "";
    const command = text.startsWith("/") ? cleanCommand(text) : "";
    if (userId === OWNER_ID && command === "/editor") { await this.storage.delete("editorState"); await telegram(this.env.BOT_TOKEN,"sendMessage",{chat_id:userId,text:"🧩 ویرایشگر حرفه‌ای\nنسخه فعلی هر بخش را می‌بینی و فقط همان قسمت را تغییر می‌دهی.",reply_markup:{inline_keyboard:[[ {text:"💬 پیام‌های بات",callback_data:"editor:messages"} ],[{text:"⌨️ دکمه‌های منو",callback_data:"editor:menus"}],[{text:"📣 پیش‌نویس پست کانال",callback_data:"editor:post"}]]}}); return; }
    const editorState = await this.storage.get<{target:string;field:string}>("editorState");
    if (userId === OWNER_ID && editorState && text && !command) {
      if (editorState.field === "post_text") { const draft = await this.storage.get<{text:string;buttons:Array<{text:string;url:string;icon_custom_emoji_id?:string;style?:string}>}>("channelDraft"); if (!draft) { await this.storage.delete("editorState"); await this.send(userId,"پیش‌نویسی وجود ندارد؛ اول /post را بساز."); return; } draft.text = text.slice(0,3900); await this.storage.put("channelDraft",draft); }
      else { const menu = editorState.field.startsWith("menu_"); const key = editorState.target; const patch:Record<string,unknown>={}; if (editorState.field === "message_text") patch["text_"+key] = text.slice(0,3500); if (editorState.field === "menu_label") patch["menu_text_"+key] = text.slice(0,64); if (editorState.field === "message_emoji" || editorState.field === "menu_emoji") { if (text !== "حذف" && !/^\\d{5,30}$/.test(text)) { await this.send(userId,"شناسه معتبر نیست؛ عدد شناسه ایموجی را بفرست یا «حذف» را ارسال کن."); return; } patch[(menu?"emoji_menu_":"emoji_")+key] = text === "حذف" ? "" : text; } if (editorState.field === "menu_style") { if (!["primary","success","danger"].includes(text)) { await this.send(userId,"رنگ معتبر نیست؛ primary یا success یا danger را بفرست."); return; } patch["menu_style_"+key] = text; } if (Object.keys(patch).length) { const access=this.env.ACCESS.get(this.env.ACCESS.idFromName("global")); await access.fetch("https://access.internal/config",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({actorId:userId,patch})}); } }
      await this.storage.delete("editorState"); await this.send(userId,"🟢 تغییر ذخیره شد. برای دیدن نتیجه /editor را باز کن."); return;
    }

    if (command === "/allow" || command === "/deny") {
      if (userId !== OWNER_ID) { await this.send(userId, "⛔ این دستور فقط برای مالک بات فعاله."); return; }
      const targetId = Number(text.split(/\s+/)[1]);
      if (!Number.isSafeInteger(targetId) || targetId <= 0) { await this.send(userId, "فرمت درست: " + command + " 123456789"); return; }
      const access = this.env.ACCESS.get(this.env.ACCESS.idFromName("global"));
      const result = await access.fetch("https://access.internal" + command, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ actorId: userId, userId: targetId }) });
      const data = await result.json() as { ok?: boolean; error?: string };
      await this.send(userId, data.ok ? (command === "/allow" ? "🟢 دسترسی کاربر " + targetId + " فعال شد." : "🔴 دسترسی کاربر " + targetId + " حذف شد.") : (data.error ?? "عملیات انجام نشد."));
      return;
    }

    if (command === "/users") {
      if (userId !== OWNER_ID) { await this.send(userId, "⛔ فقط مالک بات."); return; }
      const access = this.env.ACCESS.get(this.env.ACCESS.idFromName("global"));
      const response = await access.fetch("https://access.internal/users");
      const data = await response.json() as { users: number[] };
      await this.send(userId, data.users.length ? "👥 کاربران مجاز (" + data.users.length + ")\n\n" + data.users.map((id) => "• " + id).join("\n") : "هنوز کاربری اضافه نشده.");
      return;
    }

    if (command === "/texts") {
      if (userId !== OWNER_ID) { await this.send(userId, "⛔ فقط مالک بات."); return; }
      await this.send(userId, "✍️ کلیدهای متن قابل ویرایش:\n• welcome\n• ask_title\n• invalid_title\n• collecting\n• idle_prompt\n\nویرایش یکجای متن و ایموجی:\n/editmessage ask_title | متن دلخواه | CUSTOM_EMOJI_ID\nویرایش یکجای دکمه منو:\n/editmenu newpack | ساخت پک | CUSTOM_EMOJI_ID | success\nنمونه قدیمی:\n/settext ask_title|متن دلخواه");
      return;
    }

    if (command === "/settext") {
      if (userId !== OWNER_ID) { await this.send(userId, "⛔ فقط مالک بات."); return; }
      const value = text.slice(text.indexOf(" ") + 1);
      const split = value.indexOf("|");
      const key = value.slice(0, split).trim();
      const content = value.slice(split + 1).trim();
      if (split < 0 || !/^[a-z0-9_]{2,32}$/.test(key) || !content || content.length > 3500) {
        await this.send(userId, "فرمت: /settext welcome|متن جدید\nکلید فقط حروف انگلیسی، عدد و _ باشد.");
        return;
      }
      const access = this.env.ACCESS.get(this.env.ACCESS.idFromName("global"));
      await access.fetch("https://access.internal/config", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ actorId: userId, patch: { ["text_" + key]: content } }) });
      await this.send(userId, "🟢 متن «" + key + "» ذخیره شد.");
      return;
    }

    if (command === "/setemoji") {
      if (userId !== OWNER_ID) { await this.send(userId, "⛔ فقط مالک بات."); return; }
      const value = text.slice(text.indexOf(" ") + 1);
      const split = value.indexOf("|");
      const key = value.slice(0, split).trim();
      const emojiId = value.slice(split + 1).trim();
      if (split < 0 || !/^[a-z0-9_]{2,32}$/.test(key) || !/^\d{5,30}$/.test(emojiId)) {
        await this.send(userId, "فرمت: /setemoji welcome|CUSTOM_EMOJI_ID");
        return;
      }
      const access = this.env.ACCESS.get(this.env.ACCESS.idFromName("global"));
      await access.fetch("https://access.internal/config", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ actorId: userId, patch: { ["emoji_" + key]: emojiId } }) });
      await this.send(userId, "🟢 شناسه ایموجی پریمیوم برای «" + key + "» ذخیره شد.");
      return;
    }

    if (command === "/editmessage") {
      if (userId !== OWNER_ID) { await this.send(userId, "⛔ فقط مالک بات."); return; }
      const parts = text.slice(text.indexOf(" ") + 1).split("|").map((part) => part.trim());
      const [key, content, emojiId] = parts;
      if (!key || !/^[a-z0-9_]{2,32}$/.test(key) || !content || content.length > 3500 || (emojiId && !/^\\d{5,30}$/.test(emojiId))) {
        await this.send(userId, "فرمت یکپارچه: /editmessage welcome | متن پیام | CUSTOM_EMOJI_ID اختیاری");
        return;
      }
      const access = this.env.ACCESS.get(this.env.ACCESS.idFromName("global"));
      await access.fetch("https://access.internal/config", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ actorId: userId, patch: { ["text_" + key]: content, ["emoji_" + key]: emojiId || "" } }) });
      await this.send(userId, "🟢 متن و ایموجی پیام «" + key + "» با هم ذخیره شدند.");
      return;
    }

    if (command === "/editmenu") {
      if (userId !== OWNER_ID) { await this.send(userId, "⛔ فقط مالک بات."); return; }
      const parts = text.slice(text.indexOf(" ") + 1).split("|").map((part) => part.trim());
      const [key, label, emojiId, style] = parts;
      if (!key || !["newpack", "status", "cancel", "admin"].includes(key) || !label || label.length > 64 || (emojiId && !/^\\d{5,30}$/.test(emojiId)) || (style && !["primary", "success", "danger"].includes(style))) {
        await this.send(userId, "فرمت یکپارچه: /editmenu newpack | عنوان دکمه | CUSTOM_EMOJI_ID اختیاری | primary/success/danger اختیاری");
        return;
      }
      const access = this.env.ACCESS.get(this.env.ACCESS.idFromName("global"));
      await access.fetch("https://access.internal/config", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ actorId: userId, patch: { ["menu_text_" + key]: label, ["emoji_menu_" + key]: emojiId || "", ["menu_style_" + key]: style || (key === "cancel" ? "danger" : "primary") } }) });
      await this.send(userId, "🟢 متن، ایموجی و رنگ دکمه «" + key + "» با هم ذخیره شدند.");
      return;
    }

    if (command === "/choosechannel") {
      if (userId !== OWNER_ID) { await this.send(userId, "⛔ فقط مالک بات."); return; }
      await telegram(this.env.BOT_TOKEN, "sendMessage", {
        chat_id: userId,
        text: "کانال موردنظر را از فهرست انتخاب کن. بات باید از قبل مدیر کانال باشد و مجوز ارسال پست داشته باشد.",
        reply_markup: { keyboard: [[{ text: "📣 انتخاب کانال", request_chat: { request_id: 73117, chat_is_channel: true, bot_is_member: true, bot_administrator_rights: { can_manage_chat: true, can_post_messages: true } } }]], resize_keyboard: true, one_time_keyboard: true },
      });
      return;
    }

    if (command === "/channel") {
      if (userId !== OWNER_ID) { await this.send(userId, "⛔ فقط مالک بات."); return; }
      const channel = text.split(/\s+/)[1];
      if (!channel || !/^(@[A-Za-z0-9_]{5,}|-100\d{5,})$/.test(channel)) {
        await this.send(userId, "فرمت: /channel @YourChannel یا /channel -1001234567890\nبات باید در کانال مدیر و دارای مجوز ارسال پست باشد.");
        return;
      }
      try {
        const me = await telegram<{ id: number }>(this.env.BOT_TOKEN, "getMe", {});
        const member = await telegram<{ status: string; can_post_messages?: boolean }>(this.env.BOT_TOKEN, "getChatMember", { chat_id: channel, user_id: me.id });
        if ((member.status !== "administrator" && member.status !== "creator") || (member.status === "administrator" && member.can_post_messages === false)) {
          await this.send(userId, "🔴 بات در این کانال مدیر نیست. ابتدا بات را مدیر کن و مجوز ارسال پست بده.");
          return;
        }
      } catch {
        await this.send(userId, "🔴 کانال پیدا نشد یا بات به آن دسترسی ندارد. شناسه یا آیدی کانال را بررسی کن.");
        return;
      }
      const access = this.env.ACCESS.get(this.env.ACCESS.idFromName("global"));
      await access.fetch("https://access.internal/config", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ actorId: userId, patch: { channel } }) });
      await this.send(userId, "🟢 کانال تأیید و ذخیره شد: " + channel);
      return;
    }

    if (command === "/post") {
      if (userId !== OWNER_ID) { await this.send(userId, "⛔ فقط مالک بات."); return; }
      const content = text.slice(text.indexOf(" ") + 1).trim();
      if (!content || content.length > 3900) {
        await this.send(userId, "فرمت: /post متن پست\nسپس برای افزودن دکمه: /button عنوان | https://example.com\nو در پایان /publish");
        return;
      }
      await this.storage.put("channelDraft", { text: content, buttons: [] });
      await this.send(userId, "📝 پیش‌نویس ذخیره شد. برای افزودن دکمه لینک‌دار بفرست:\n/button عنوان دکمه | https://example.com\nبرای انتشار /publish را بزن.");
      return;
    }

    if (command === "/button") {
      if (userId !== OWNER_ID) { await this.send(userId, "⛔ فقط مالک بات."); return; }
      const parts = text.slice(text.indexOf(" ") + 1).split("|").map((part) => part.trim());
      const [label, link, emojiId, styleValue] = parts;
      const style = styleValue || undefined;
      const draft = await this.storage.get<{ text: string; buttons: Array<{ text: string; url: string; icon_custom_emoji_id?: string; style?: string }> }>("channelDraft");
      if (!draft || draft.buttons.length >= 8 || parts.length < 2 || !label || label.length > 64 || !link || !/^https:\/\//i.test(link) || link.length > 2048 ||
          (emojiId && !/^\d{5,30}$/.test(emojiId)) ||
          (style && !["primary", "success", "danger"].includes(style))) {
        await this.send(userId, "فرمت: /button عنوان | https://example.com | CUSTOM_EMOJI_ID اختیاری | primary/success/danger اختیاری");
        return;
      }
      draft.buttons.push({ text: label, url: link, ...(emojiId ? { icon_custom_emoji_id: emojiId } : {}), ...(style ? { style } : {}) });
      await this.storage.put("channelDraft", draft);
      await this.send(userId, "🟢 دکمه اضافه شد. تعداد دکمه‌ها: " + draft.buttons.length + "\nبرای انتشار /publish را بزن.");
      return;
    }

    if (command === "/draft") {
      if (userId !== OWNER_ID) { await this.send(userId, "⛔ فقط مالک بات."); return; }
      const draft = await this.storage.get<{ text: string; buttons: Array<{ text: string; url: string }> }>("channelDraft");
      const access = this.env.ACCESS.get(this.env.ACCESS.idFromName("global"));
      const response = await access.fetch("https://access.internal/config");
      const { config } = await response.json() as { config: Record<string, unknown> };
      const channel = typeof config.channel_title === "string" ? config.channel_title : (typeof config.channel === "string" ? config.channel : "انتخاب نشده");
      if (!draft) { await this.send(userId, "📋 وضعیت انتشار\nکانال: " + channel + "\nپیش‌نویس فعالی وجود ندارد.\nبرای ساخت: /post متن"); return; }
      await this.send(userId, "📋 وضعیت انتشار\nکانال: " + channel + "\nمتن: " + draft.text.length + " کاراکتر\nدکمه‌ها: " + draft.buttons.length + "/8\nبرای مشاهده: /preview");
      return;
    }

    if (command === "/preview") {
      if (userId !== OWNER_ID) { await this.send(userId, "⛔ فقط مالک بات."); return; }
      const draft = await this.storage.get<{ text: string; buttons: Array<{ text: string; url: string; icon_custom_emoji_id?: string; style?: string }> }>("channelDraft");
      if (!draft) { await this.send(userId, "پیش‌نویسی وجود ندارد. ابتدا /post را بفرست."); return; }
      await telegram(this.env.BOT_TOKEN, "sendMessage", {
        chat_id: userId,
        text: "🔎 پیش‌نمایش پست کانال\n\n" + draft.text,
        ...(draft.buttons.length ? { reply_markup: { inline_keyboard: draft.buttons.map((button) => [{ text: button.text, url: button.url, ...(button.icon_custom_emoji_id ? { icon_custom_emoji_id: button.icon_custom_emoji_id } : {}), ...(button.style ? { style: button.style } : {}) }]) } } : {}),
      });
      return;
    }

    if (command === "/clearbuttons") {
      if (userId !== OWNER_ID) { await this.send(userId, "⛔ فقط مالک بات."); return; }
      const draft = await this.storage.get<{ text: string; buttons: Array<{ text: string; url: string }> }>("channelDraft");
      if (!draft) { await this.send(userId, "پیش‌نویسی وجود ندارد."); return; }
      draft.buttons = [];
      await this.storage.put("channelDraft", draft);
      await this.send(userId, "🟢 همه دکمه‌های پیش‌نویس پاک شدند.");
      return;
    }

    if (command === "/publish") {
      if (userId !== OWNER_ID) { await this.send(userId, "⛔ فقط مالک بات."); return; }
      const draft = await this.storage.get<{ text: string; buttons: Array<{ text: string; url: string; icon_custom_emoji_id?: string; style?: string }> }>("channelDraft");
      const access = this.env.ACCESS.get(this.env.ACCESS.idFromName("global"));
      const response = await access.fetch("https://access.internal/config");
      const { config } = await response.json() as { config: Record<string, unknown> };
      const channel = config.channel;
      if (!draft || typeof channel !== "string") {
        await this.send(userId, "اول کانال را با /channel @YourChannel و پیش‌نویس را با /post تنظیم کن.");
        return;
      }
      try {
        await telegram(this.env.BOT_TOKEN, "sendMessage", {
          chat_id: channel,
          text: draft.text,
        ...(draft.entities?.length ? { entities: draft.entities } : {}),
          disable_web_page_preview: false,
          ...(draft.buttons.length ? { reply_markup: { inline_keyboard: draft.buttons.map((button) => [{ text: button.text, url: button.url, ...(button.icon_custom_emoji_id ? { icon_custom_emoji_id: button.icon_custom_emoji_id } : {}), ...(button.style ? { style: button.style } : {}) }]) } } : {}),
        });
        await this.storage.delete("channelDraft");
        await this.send(userId, "🟢 پست با هویت کانال منتشر شد.");
      } catch (error) {
        await this.send(userId, "🔴 انتشار ناموفق بود. مطمئن شو بات در کانال مدیر و مجوز ارسال پست دارد. خطا: " + (error instanceof Error ? error.message : "unknown"));
      }
      return;
    }

    if (command === "/admin") {
      if (userId !== OWNER_ID) { await this.send(userId, "⛔ فقط مالک بات."); return; }
      await telegram(this.env.BOT_TOKEN, "sendMessage", { chat_id: userId, text: "⚙️ پنل مدیریت\\n\\nاز دکمه‌های زیر برای مدیریت و ویرایش استفاده کن.\\n\\n👥 دسترسی کاربران\\n/allow 123456789 — افزودن کاربر\\n/deny 123456789 — حذف کاربر\\n/users — فهرست کاربران\\n\\n✍️ ویرایش محتوا و ایموجی\\nبرای ویرایش تعاملی، دکمه «ویرایشگر حرفه‌ای» را بزن.\\n\\n📣 انتشار کانال\\n/choosechannel — انتخاب کانال از فهرست\\n/channel @name — انتخاب دستی کانال\\n/post متن — ساخت پیش‌نویس\\n/button عنوان | URL | EmojiID | style — دکمه پست با ایموجی و رنگ\\n/draft — وضعیت کانال و پیش‌نویس\\n/preview — پیش‌نمایش پست\\n/clearbuttons — پاک‌کردن دکمه‌ها\\n/publish — انتشار پست\\n\\nشناسه مالک: " + OWNER_ID, reply_markup: { inline_keyboard: [[{ text: "🧩 باز کردن ویرایشگر حرفه‌ای", callback_data: "editor:home" }]] } });
      return;
    }

    if (command === "/start") {
      const access = this.env.ACCESS.get(this.env.ACCESS.idFromName("global"));
      const response = await access.fetch("https://access.internal/config");
      const { config } = await response.json() as { config: Record<string, unknown> };
      const welcome = typeof config.text_welcome === "string" ? config.text_welcome : "✨ به Emoji Pack Maker خوش اومدی!\n\nبرای ساخت پک /newpack رو بزن.\nحداقل ۱ و حداکثر ۲۰۰ فایل TGS پشتیبانی می‌شه.";
      const emojiId = typeof config.emoji_welcome === "string" ? config.emoji_welcome : undefined;
      const menuButton = (fallback: string, key: string, defaultStyle: string) => ({
        text: typeof config["menu_text_" + key] === "string" && config["menu_text_" + key] ? config["menu_text_" + key] : fallback,
        style: typeof config["menu_style_" + key] === "string" ? config["menu_style_" + key] : defaultStyle,
        ...(typeof config["emoji_menu_" + key] === "string" && config["emoji_menu_" + key] ? { icon_custom_emoji_id: config["emoji_menu_" + key] } : {}),
      });
      const keyboard = [
        [menuButton("/newpack", "newpack", "success"), menuButton("/status", "status", "primary")],
        [menuButton("/cancel", "cancel", "danger")],
        ...(userId === OWNER_ID ? [[menuButton("/admin", "admin", "primary")]] : []),
      ];
      await telegram(this.env.BOT_TOKEN, "sendMessage", {
        chat_id: userId,
        text: welcome,
        ...(emojiId && welcome.startsWith("✨") ? { entities: [{ type: "custom_emoji", offset: 0, length: 1, custom_emoji_id: emojiId }] } : {}),
        reply_markup: { keyboard, resize_keyboard: true, is_persistent: true },
      });
      return;
    }
    if (command === "/newpack") {
      const current = await this.storage.get<Session>("session");
      if (current?.state === "processing") {
        await this.send(userId, "یک پک در حال ساخته. لطفاً تا پایان پردازش صبر کن.");
        return;
      }
      if (current?.state === "collecting" || current?.state === "awaiting_title") {
        await this.send(userId, "یک عملیات ساخت پک از قبل بازه. برای شروع دوباره اول /cancel رو بفرست تا فایل‌های فعلی پاک بشن.");
        return;
      }
      await this.storage.put("session", { state: "awaiting_title" } satisfies Session);
      await this.sendConfigured(userId, "ask_title", "اسم پک رو بفرست. عنوان باید بین ۱ تا ۶۴ کاراکتر باشه.");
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
      if (current.stickers.length < 1) {
        await this.send(userId, `فعلاً ${current.stickers.length} فایل داری. برای ساخت پک حداقل ۱ فایل TGS لازمه.`);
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
        created: false,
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
        await this.sendConfigured(userId, "invalid_title", "عنوان نامعتبره؛ یک عنوان ۱ تا ۶۴ کاراکتری بفرست.");
        return;
      }
      await this.storage.put("session", {
        state: "collecting",
        title,
        stickers: [],
      } satisfies Session);
      await this.sendConfigured(userId, "collecting", "حالا فایل‌های TGS رو بفرست؛ می‌تونی در چند پیام ارسال کنی.\nحداقل ۱ و حداکثر ۲۰۰ فایل. وقتی تموم شد /done رو بفرست.");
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
      await this.sendConfigured(userId, "idle_prompt", "برای شروع ساخت پک /newpack رو بزن.");
    }
  }

  private async processOneStep(job: Extract<Session, { state: "processing" }>): Promise<void> {
    const owner = await this.storage.get<number>("ownerId");

    if (!owner) {
      await this.storage.put("session", { state: "idle" } satisfies Session);
      return;
    }

    if (!job.created) {
      const item = job.stickers[job.nextIndex];
      if (!item) {
        await this.storage.put("session", { state: "idle" } satisfies Session);
        await this.storage.deleteAlarm();
        await this.send(owner, "پردازش پک متوقف شد؛ وضعیت فایل‌ها نامعتبر بود. لطفاً دوباره پک را بساز.");
        return;
      }

      try {
        await telegram<boolean>(this.env.BOT_TOKEN, "createNewStickerSet", {
          user_id: owner,
          name: job.setName,
          title: job.title,
          sticker_type: "custom_emoji",
          stickers: [{
            sticker: item.fileId,
            format: "animated",
            emoji_list: [item.emoji || "😀"],
          }],
        });
      } catch (createError) {
        // The API may create the set successfully while its response is lost.
        // Reconcile both the set and the first sticker before advancing.
        try {
          const set = await telegram<{ stickers?: Array<{ file_unique_id?: string }> }>(
            this.env.BOT_TOKEN, "getStickerSet", { name: job.setName },
          );
          const firstStickerExists = set.stickers?.some(
            (sticker) => sticker.file_unique_id === item.uniqueId,
          );
          if (!firstStickerExists) {
            // The set exists but the first add did not take effect. Complete it
            // in-place rather than retrying createNewStickerSet with an occupied name.
            await telegram<boolean>(this.env.BOT_TOKEN, "addStickerToSet", {
              user_id: owner,
              name: job.setName,
              sticker: {
                sticker: item.fileId,
                format: "animated",
                emoji_list: [item.emoji || "😀"],
              },
            });
          }
        } catch (recoveryError) {
          if (recoveryError instanceof TelegramApiError && recoveryError.retryable) {
            throw recoveryError;
          }
          throw createError;
        }
      }

      job.created = true;
      job.nextIndex += 1;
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
    if (!item) {
      await this.storage.put("session", { state: "idle" } satisfies Session);
      await this.storage.deleteAlarm();
      await this.send(owner, "پردازش پک متوقف شد؛ وضعیت فایل‌ها نامعتبر بود. لطفاً دوباره پک را بساز.");
      return;
    }

    try {
      await telegram<boolean>(this.env.BOT_TOKEN, "addStickerToSet", {
        user_id: owner,
        name: job.setName,
        sticker: {
          sticker: item.fileId,
          format: "animated",
          emoji_list: [item.emoji || "😀"],
        },
      });
    } catch (addError) {
      // A lost response can leave the sticker added remotely while this job
      // still points at it. Inspect the set before retrying or counting failure.
      try {
        const set = await telegram<{ stickers?: Array<{ file_unique_id?: string }> }>(
          this.env.BOT_TOKEN, "getStickerSet", { name: job.setName },
        );
        if (!set.stickers?.some((sticker) => sticker.file_unique_id === item.uniqueId)) {
          throw addError;
        }
      } catch (recoveryError) {
        if (recoveryError instanceof TelegramApiError && recoveryError.retryable) {
          throw recoveryError;
        }
        throw addError;
      }
    }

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

  private async sendConfigured(chatId: number, key: string, fallback: string): Promise<void> {
    let value = fallback;
    let emojiId: string | undefined;
    try {
      const access = this.env.ACCESS.get(this.env.ACCESS.idFromName("global"));
      const response = await access.fetch("https://access.internal/config");
      const data = await response.json() as { config?: Record<string, unknown> };
      const configured = data.config?.["text_" + key];
      if (typeof configured === "string" && configured.length > 0) value = configured;
      const configuredEmoji = data.config?.["emoji_" + key];
      if (typeof configuredEmoji === "string" && /^\\d{5,30}$/.test(configuredEmoji)) emojiId = configuredEmoji;
    } catch {
      // Keep the built-in message if configuration storage is temporarily unavailable.
    }
    const text = emojiId ? (value.startsWith("✨") ? value : "✨ " + value) : value;
    try {
      await telegram(this.env.BOT_TOKEN, "sendMessage", {
        chat_id: chatId,
        text,
        ...(emojiId ? { entities: [{ type: "custom_emoji", offset: 0, length: 1, custom_emoji_id: emojiId }] } : {}),
        disable_web_page_preview: true,
      });
    } catch {
      // Keep notification failures from interrupting the user's session.
    }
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
