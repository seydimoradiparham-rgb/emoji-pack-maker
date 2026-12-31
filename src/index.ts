import { DurableObject } from "cloudflare:workers";
import type { Env, Session, TelegramStickerSet, TelegramUpdate } from "./types.ts";
import { TelegramApiError, decorateTelegramFormData, telegram } from "./telegram.ts";
import { analyzeTgsPayload, cleanCommand, isTgs, isValidUpdate, normalizeMenuLabel, parseStickerSelection, parseStickerSetName, safeTitle, stripLeadingEmojiFallback, stripMatchingEmojiFallback, isHtmlDocument, isAnimatedTgsSticker } from "./validation.ts";
import { AccessControl, OWNER_ID } from "./access.ts";
import { createTgsZip } from "./zip.ts";
import { verifyWebAppUser } from "./webapp-auth.ts";
import { vectorizePng } from "./vectorize.ts";

export { AccessControl };

async function sendCollectedTgsZip(botToken: string, chatId: number, stickers: Array<{fileId:string;fileName:string}>, archiveName: string): Promise<void> {
  const entries: Array<{name:string;bytes:Uint8Array}> = [];
  for (const sticker of stickers) {
    const file = await telegram<{file_path?:string}>(botToken,"getFile",{file_id:sticker.fileId});
    if (!file.file_path) throw new Error("مسیر یکی از فایل‌های TGS دریافت نشد.");
    const response = await fetch(`https://api.telegram.org/file/bot${botToken}/${file.file_path}`);
    if (!response.ok) throw new Error("دانلود یکی از فایل‌های TGS ناموفق بود.");
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length < 3 || bytes.length > 64*1024 || bytes[0] !== 0x1f || bytes[1] !== 0x8b) throw new Error("یکی از فایل‌های دریافتی TGS معتبر نیست.");
    entries.push({name:sticker.fileName,bytes});
  }
  const archive = createTgsZip(entries);
  const form = new FormData();
  form.set("chat_id",String(chatId));
  form.set("document",new File([archive.slice().buffer as ArrayBuffer],archiveName+".zip",{type:"application/zip"}));
  const sent = await fetch(`https://api.telegram.org/bot${botToken}/sendDocument`,{method:"POST",body:form});
  const result = await sent.json() as {ok?:boolean;description?:string};
  if (!sent.ok || !result.ok) throw new Error(result.description ?? "ارسال ZIP ناموفق بود.");
}

async function sendSingleTgsWithZip(botToken: string, chatId: number, bytes: ArrayBuffer, fileName: string): Promise<void> {
  const safeName = fileName.toLowerCase().endsWith(".tgs") ? fileName : "emoji.tgs";
  const raw = new Uint8Array(bytes);
  const archive = createTgsZip([{ name: safeName, bytes: raw }]);
  const sendDocument = async (name: string, payload: Blob, mime: string): Promise<void> => {
    const form = new FormData();
    form.set("chat_id", String(chatId));
    form.set("document", new File([payload], name, { type: mime }));
    const response = await fetch(`https://api.telegram.org/bot${botToken}/sendDocument`, { method: "POST", body: form });
    const result = await response.json() as { ok?: boolean; description?: string };
    if (!response.ok || !result.ok) throw new Error(result.description ?? "ارسال فایل ناموفق بود.");
  };
  await sendDocument(safeName, new Blob([raw], { type: "application/x-tgsticker" }), "application/x-tgsticker");
  await sendDocument(safeName.replace(/\\.tgs$/i, "") + ".zip", new Blob([archive], { type: "application/zip" }), "application/zip");
}

async function isAuthorizedAdmin(env: Env, userId: number): Promise<boolean> {
  const access = env.ACCESS.get(env.ACCESS.idFromName("global"));
  const response = await access.fetch("https://access.internal/admin-check?userId=" + userId);
  if (!response.ok) return false;
  const result = await response.json() as { admin?: boolean };
  return result.admin === true;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/health") {
      return Response.json({ ok: true, service: "emoji-world" });
    }

    if (request.method === "GET" && url.pathname === "/studio") {
      const studio = `<!doctype html>
<html lang="fa" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no"><meta name="theme-color" content="#090b12"><title>Emoji World Studio</title>
<style>
:root{color-scheme:dark;--bg:#090b12;--panel:#121724;--panel2:#171f2f;--line:#263247;--muted:#91a0b8;--text:#f4f7ff;--cyan:#6ee7f9;--violet:#a78bfa;--green:#57e3ad;--red:#ff7185}
*{box-sizing:border-box}body{margin:0;background:radial-gradient(ellipse at 85% -10%,#24345b 0,transparent 42%),radial-gradient(ellipse at 0 55%,#172b3b 0,transparent 38%),var(--bg);color:var(--text);font:14px/1.65 system-ui,-apple-system,sans-serif;min-height:100vh}
.wrap{width:min(760px,100%);margin:auto;padding:20px 16px 36px}.top{display:flex;align-items:center;justify-content:space-between;margin-bottom:22px}.brand{display:flex;gap:11px;align-items:center}.logo{width:44px;height:44px;border-radius:15px;display:grid;place-items:center;background:linear-gradient(135deg,#7c5cff,#28c8dc);font-size:23px;box-shadow:0 8px 30px #4e70ff40}.brand b{font-size:17px;display:block;letter-spacing:.2px}.brand small{color:var(--muted)}.pill{border:1px solid #2e405b;background:#152034;color:#a8e9f4;padding:6px 10px;border-radius:30px;font-size:11px}
.hero{padding:21px;border:1px solid #34415b;border-radius:23px;background:linear-gradient(125deg,#202c45dd,#151c2bdd);box-shadow:0 18px 50px #0004;margin-bottom:15px}.hero h1{font-size:23px;margin:0 0 6px}.hero p{margin:0;color:#aebbd0}.hero .spark{color:var(--cyan)}
.card{border:1px solid var(--line);border-radius:20px;background:#111827eF;padding:17px;margin:13px 0;box-shadow:0 12px 35px #0002}.card h2{font-size:15px;margin:0 0 12px}.drop{border:1.5px dashed #53627d;border-radius:17px;padding:24px 14px;text-align:center;background:linear-gradient(145deg,#172238,#111827);cursor:pointer}.drop:active{transform:scale(.995)}.drop .ico{font-size:32px}.drop b{display:block;font-size:14px;margin:6px 0}.drop small{color:var(--muted)}input[type=file]{display:none}
.actions{display:flex;gap:9px;flex-wrap:wrap;margin-top:13px}.btn{border:0;border-radius:13px;padding:12px 16px;font:inherit;font-weight:700;cursor:pointer}.primary{background:linear-gradient(100deg,#6d5dfc,#20b9d1);color:white;flex:1}.secondary{background:#202b3e;color:#dce7f8;border:1px solid #34425a}.btn:disabled{opacity:.45;cursor:not-allowed}
.stats{display:flex;gap:8px;margin:13px 0}.stat{flex:1;background:#192335;border:1px solid #2a3850;border-radius:13px;padding:9px 11px}.stat b{display:block;font-size:18px}.stat small{color:var(--muted);font-size:11px}
.list{display:grid;gap:8px}.item{display:flex;align-items:center;gap:11px;background:#182233;border:1px solid #2a3850;border-radius:13px;padding:10px}.fileico{width:38px;height:38px;border-radius:11px;background:#26344c;display:grid;place-items:center;font-size:18px}.meta{min-width:0;flex:1}.meta b{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px}.meta small{color:var(--muted)}.remove{background:#38202b;color:#ff9baa;border:0;border-radius:9px;padding:7px 10px}
.progress{height:7px;background:#253148;border-radius:9px;overflow:hidden;margin-top:12px;display:none}.bar{height:100%;width:0;background:linear-gradient(90deg,#7b68ff,#4edec9);transition:width .2s}.status{margin-top:11px;color:var(--muted);font-size:12px;min-height:20px}.status.ok{color:var(--green)}.status.err{color:var(--red)}
.note{color:var(--muted);font-size:12px;margin:12px 2px 0}.steps{display:grid;grid-template-columns:repeat(3,1fr);gap:8px}.step{border:1px solid #29374e;border-radius:12px;padding:10px;background:#151e2d}.step b{display:block;color:var(--cyan);font-size:12px}.step small{color:var(--muted);font-size:11px}
footer{text-align:center;color:#71819b;font-size:11px;padding:17px}
</style></head><body><main class="wrap">
<header class="top"><div class="brand"><div class="logo">✦</div><div><b>Emoji World Studio</b><small>استودیوی مدیریت ایموجی</small></div></div><span class="pill" id="auth">در حال بررسی…</span></header>
<section class="hero"><h1>ایموجی‌هات رو آماده کن <span class="spark">✦</span></h1><p>فایل‌های TGS رو انتخاب کن و مستقیم، جداگانه و بدون ZIP به گفت‌وگوی بات بفرست.</p></section>
<section class="card"><h2>📥 افزودن فایل‌های TGS</h2><label class="drop" for="files"><span class="ico">🎞️</span><b>برای انتخاب فایل‌ها بزن</b><small>می‌تونی چند فایل رو هم‌زمان انتخاب کنی · حداکثر ۶۴ کیلوبایت برای هر فایل</small></label><input id="files" type="file" accept=".tgs,application/gzip" multiple>
<div class="stats"><div class="stat"><b id="count">۰</b><small>فایل انتخاب‌شده</small></div><div class="stat"><b id="size">۰ KB</b><small>حجم مجموع</small></div><div class="stat"><b id="valid">۰</b><small>فایل معتبر</small></div></div>
<div class="list" id="list"><div class="note">هنوز فایلی انتخاب نشده.</div></div>
<div class="actions"><button class="btn secondary" id="clear" disabled>پاک‌کردن فهرست</button><button class="btn primary" id="send" disabled>ارسال فایل‌ها به بات ↗</button></div>
<div class="progress" id="progress"><div class="bar" id="bar"></div></div><div class="status" id="status" aria-live="polite"></div>
<p class="note">فقط فایل‌های TGS واقعی پذیرفته می‌شن. فایل‌ها در بات جداگانه ارسال می‌شن تا بتونی بعداً با «ساخت پک ایموجی» همه رو جمع کنی.</p></section>
<section class="card"><h2>⚡ ادامه کار در بات</h2><div class="steps"><div class="step"><b>01 · ارسال</b><small>فایل‌های TGS رو بفرست</small></div><div class="step"><b>02 · جمع‌آوری</b><small>در بات پک جدید بساز</small></div><div class="step"><b>03 · انتشار</b><small>پک رو نهایی کن</small></div></div><div class="actions"><button class="btn secondary" id="close">بازگشت به بات</button></div></section>
<footer>EMOJI WORLD · CREATIVE STUDIO</footer></main>
<script src="https://telegram.org/js/telegram-web-app.js"></script><script>
(()=>{const tg=window.Telegram?.WebApp;tg?.ready();tg?.expand();const initData=tg?.initData||'';const $=id=>document.getElementById(id);let files=[];let busy=false;
const fa=n=>new Intl.NumberFormat('fa-IR').format(n);const status=(msg,kind='')=>{$('status').textContent=msg;$('status').className='status '+kind};
function render(){ $('count').textContent=fa(files.length);$('valid').textContent=fa(files.filter(x=>x.valid).length);$('size').textContent=(files.reduce((a,x)=>a+x.file.size,0)/1024).toFixed(1)+' KB';$('list').innerHTML='';if(!files.length){$('list').innerHTML='<div class="note">هنوز فایلی انتخاب نشده.</div>';}files.forEach((x,i)=>{const row=document.createElement('div');row.className='item';const ico=document.createElement('div');ico.className='fileico';ico.textContent=x.valid?'🎞️':'⚠️';const meta=document.createElement('div');meta.className='meta';const b=document.createElement('b');b.textContent=x.file.name;const sm=document.createElement('small');sm.textContent=x.valid?(x.file.size/1024).toFixed(1)+' KB · TGS معتبر':x.error;meta.append(b,sm);const rm=document.createElement('button');rm.className='remove';rm.textContent='حذف';rm.disabled=busy;rm.onclick=()=>{files.splice(i,1);render();};row.append(ico,meta,rm);$('list').append(row);});$('send').disabled=busy||!initData||!files.some(x=>x.valid);$('clear').disabled=busy||!files.length;}
$('files').addEventListener('change',async e=>{const picked=[...e.target.files];for(const file of picked){if(files.some(x=>x.file.name===file.name&&x.file.size===file.size))continue;let valid=true,error='';if(!file.name.toLowerCase().endsWith('.tgs')){valid=false;error='پسوند فایل TGS نیست';}else if(file.size<3||file.size>65536){valid=false;error='حجم باید حداکثر ۶۴ KB باشد';}else{const head=new Uint8Array(await file.slice(0,2).arrayBuffer());if(head[0]!==31||head[1]!==139){valid=false;error='ساختار gzip معتبر نیست';}}files.push({file,valid,error});}e.target.value='';render();status(files.some(x=>x.valid)?'فایل‌ها بررسی شدند. می‌تونی ارسال کنی.':'فایل TGS معتبری در فهرست نیست.',files.some(x=>x.valid)?'ok':'err');});
$('clear').onclick=()=>{files=[];render();status('فهرست پاک شد.');};
$('send').onclick=async()=>{if(busy||!initData)return;const queue=files.filter(x=>x.valid);if(!queue.length)return;busy=true;render();$('progress').style.display='block';let done=0,failed=0;for(const item of queue){status('در حال ارسال '+item.file.name+' …');const form=new FormData();form.append('initData',initData);form.append('file',item.file,item.file.name);try{const r=await fetch('/api/studio/send-tgs',{method:'POST',body:form});const j=await r.json();if(!r.ok||!j.ok)throw new Error(j.detail||j.error||'ارسال ناموفق');done++;}catch(err){failed++;} $('bar').style.width=((done+failed)/queue.length*100)+'%';}busy=false;render();status('ارسال تمام شد · موفق: '+fa(done)+' · ناموفق: '+fa(failed),failed?'err':'ok');if(done&&tg?.HapticFeedback)tg.HapticFeedback.notificationOccurred(failed?'warning':'success');};
$('close').onclick=()=>tg?.close();$('auth').textContent=initData?'اتصال تلگرام برقرار':'فقط داخل تلگرام';if(!initData){status('این مینی‌اپ باید از داخل تلگرام باز شود.','err');}render();
(async()=>{if(!initData)return;try{const r=await fetch('/api/admin/verify',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({initData})});if(!r.ok)throw new Error();$('auth').textContent='دسترسی مدیر تأیید شد';try{const custom=await fetch('/api/admin/html',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({initData})});if(custom.ok){const html=await custom.text();if(html.trim()){document.open();document.write(html);document.close();return;}}}catch(_){}}catch{$('auth').textContent='دسترسی غیرمجاز';$('send').disabled=true;status('دسترسی مدیر تأیید نشد.','err');}})();
})();
</script></body></html>`;
      return new Response(studio, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff", "content-security-policy": "default-src 'self'; script-src 'self' 'unsafe-inline' https://telegram.org https://cdnjs.cloudflare.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:; connect-src 'self'; img-src 'self' data: blob:" } });
    }

    if (request.method === "POST" && url.pathname === "/api/admin/html") {
      try {
        const raw = await request.text();
        if (raw.length > 16_384) return Response.json({ ok: false }, { status: 413 });
        const body = JSON.parse(raw) as { initData?: unknown };
        if (typeof body.initData !== "string") return new Response("Forbidden", { status: 403 });
        const adminId = await verifyWebAppUser(body.initData, env.BOT_TOKEN);
        if (!adminId || !await isAuthorizedAdmin(env, adminId)) {
          return new Response("Forbidden", { status: 403 });
        }
        const access = env.ACCESS.get(env.ACCESS.idFromName("global"));
        const response = await access.fetch("https://access.internal/config");
        const data = await response.json() as { config?: Record<string, unknown> };
        const html = data.config?.studio_html;
        if (typeof html !== "string" || !html.trim()) return new Response("Not found", { status: 404 });
        return new Response(html, { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
      } catch {
        return new Response("Forbidden", { status: 403 });
      }
    }

    // Mini App authentication: Telegram initData is verified server-side.
    // The HTML shell is not treated as a security boundary; every admin API
    // must independently validate this signed payload.
    if (request.method === "POST" && url.pathname === "/api/admin/verify") {
      if (!env.BOT_TOKEN) return Response.json({ ok: false, error: "Bot is not configured" }, { status: 503 });
      try {
        const raw = await request.text();
        if (raw.length > 16_384) return Response.json({ ok: false, error: "Request too large" }, { status: 413 });
        const body = JSON.parse(raw) as { initData?: unknown };
        if (typeof body.initData !== "string" || body.initData.length > 12_000) {
          return Response.json({ ok: false, error: "Invalid Telegram session" }, { status: 400 });
        }
        const userId = await verifyWebAppUser(body.initData, env.BOT_TOKEN);
        if (!userId || !await isAuthorizedAdmin(env, userId)) {
          return Response.json({ ok: false, error: "این پنل فقط برای مدیران تأییدشده فعاله." }, { status: 403 });
        }
        return Response.json({ ok: true, userId, role: userId === OWNER_ID ? "owner" : "admin" }, {
          headers: { "cache-control": "no-store", "referrer-policy": "no-referrer" },
        });
      } catch {
        return Response.json({ ok: false, error: "Could not verify Telegram session" }, { status: 400 });
      }
    }

    // One-time setup page: the webhook secret is submitted in the HTTPS POST
    // body, never placed in the URL or browser history.
    if (request.method === "GET" && url.pathname === "/setup") {
      return new Response(`<!doctype html>
<html lang="en"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Emoji World setup</title>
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
          return Response.json({ ok: false, error: "Secret did not match. Paste the exact WEBHOOK_SECRET value from Cloudflare." }, { status: 401 });
        }
        // Telegram only accepts this restricted character set for webhook secrets.
        if (env.WEBHOOK_SECRET.length < 1 || env.WEBHOOK_SECRET.length > 256 || !/^[A-Za-z0-9_-]+$/.test(env.WEBHOOK_SECRET)) {
          return Response.json({ ok: false, error: "WEBHOOK_SECRET must be 1–256 characters and contain only A–Z, a–z, 0–9, _ or -." }, { status: 400 });
        }
        await telegram<boolean>(env.BOT_TOKEN, "setWebhook", {
          url: `${url.origin}/webhook`,
          secret_token: env.WEBHOOK_SECRET,
          allowed_updates: ["message", "edited_message", "callback_query"],
          drop_pending_updates: false,
        });
        const access = env.ACCESS.get(env.ACCESS.idFromName("global"));
        await access.fetch("https://access.internal/config", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ actorId: OWNER_ID, patch: { worker_origin: url.origin } }) });
        return Response.json({ ok: true });
      } catch (error) {
        const detail = error instanceof Error ? error.message.slice(0, 240) : "Unknown Telegram API error";
        return Response.json({ ok: false, error: "Telegram webhook setup failed: " + detail }, { status: 502 });
      }
    }


    // Studio sends the original TGS bytes to the user's private bot chat.
    // Telegram receives a normal .tgs document, never a ZIP or re-encoded file.
    if (request.method === "POST" && url.pathname === "/api/studio/send-tgs") {
      if (!env.BOT_TOKEN) return Response.json({ ok: false, error: "Bot is not configured" }, { status: 503 });
      const length = Number(request.headers.get("content-length") ?? 0);
      if (length > 160 * 1024) return Response.json({ ok: false, error: "Request too large" }, { status: 413 });
      try {
        const form = await request.formData();
        const initData = form.get("initData");
        const upload = form.get("file");
        if (typeof initData !== "string" || !(upload instanceof File)) {
          return Response.json({ ok: false, error: "initData and a TGS file are required" }, { status: 400 });
        }
        const userId = await verifyWebAppUser(initData, env.BOT_TOKEN);
        if (!userId) return Response.json({ ok: false, error: "Telegram session is invalid or expired" }, { status: 401 });
        if (!await isAuthorizedAdmin(env, userId)) return Response.json({ ok: false, error: "Mini App access is limited to approved admins" }, { status: 403 });
        if (upload.size < 3 || upload.size > 64 * 1024 || !upload.name.toLowerCase().endsWith(".tgs")) {
          return Response.json({ ok: false, error: "Only TGS files up to 64 KiB are accepted" }, { status: 400 });
        }
        const bytes = new Uint8Array(await upload.arrayBuffer());
        if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) {
          return Response.json({ ok: false, error: "The uploaded file is not a valid gzip-based TGS payload" }, { status: 400 });
        }
        const safeName = upload.name.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80);
        const telegramForm = new FormData();
        telegramForm.set("chat_id", String(userId));
        telegramForm.set("document", new File([bytes], safeName, { type: "application/x-tgsticker" }));
        const telegramResponse = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendDocument`, { method: "POST", body: telegramForm });
        const telegramBody = await telegramResponse.json() as { ok?: boolean; result?: { message_id?: number }; description?: string };
        if (!telegramResponse.ok || !telegramBody.ok) {
          return Response.json({ ok: false, error: "Telegram could not deliver the TGS file", detail: telegramBody.description ?? "Telegram API error" }, { status: 502 });
        }
        return Response.json({ ok: true, delivered: true, fileName: safeName, messageId: telegramBody.result?.message_id }, {
          headers: { "cache-control": "no-store", "referrer-policy": "no-referrer" },
        });
      } catch {
        return Response.json({ ok: false, error: "Could not process or deliver the TGS file" }, { status: 400 });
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
    const incomingChatType = message?.chat.type ?? update.callback_query?.message?.chat.type;
    if (incomingChatType && incomingChatType !== "private") {
      if (message?.chat?.id) {
        await telegram(env.BOT_TOKEN, "sendMessage", {
          chat_id: message.chat.id,
          text: "🔒 Emoji World فقط در گفت‌وگوی خصوصی با بات قابل استفاده است.",
        }).catch(() => undefined);
      }
      return Response.json({ ok: true, privateOnly: true });
    }

    const access = env.ACCESS.get(env.ACCESS.idFromName("global"));
    const permission = await access.fetch("https://access.internal/check?userId=" + userId);
    const accessResult = await permission.json() as { allowed: boolean };
    if (!accessResult.allowed) {
      if (message?.text?.trim().startsWith("/start")) await telegram(env.BOT_TOKEN, "sendMessage", { chat_id: userId, text: "⛔ دسترسی شما به این بات فعال نیست." });
      return Response.json({ ok: true, denied: true });
    }

    // Remember the verified webhook's public HTTPS origin. This lets the owner
    // open setup and Studio directly from Telegram without copying the Worker URL.
    const currentConfigResponse = await access.fetch("https://access.internal/config");
    const currentConfigData = await currentConfigResponse.json() as { config?: Record<string, unknown> };
    if (currentConfigData.config?.worker_origin !== url.origin) {
      await access.fetch("https://access.internal/config", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ actorId: OWNER_ID, patch: { worker_origin: url.origin } }),
      });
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
    if (!session || (session.state !== "processing" && session.state !== "extracting")) return;

    try {
      if (session.state === "extracting" && session.outputMode === "zip") await this.processZipExtraction(session);
      else if (session.state === "extracting") await this.processExtractionStep(session);
      else await this.processOneStep(session);
    } catch (error) {
      if (error instanceof TelegramApiError && error.retryable) {
        const delay = Math.max(1000, (error.retryAfter ?? 2) * 1000);
        await this.storage.setAlarm(Date.now() + delay);
        return;
      }

      if (session.state === "extracting" && session.outputMode === "zip") {
        const owner = await this.storage.get<number>("ownerId");
        if (owner) await this.send(owner, "🔴 ساخت ZIP کامل نشد و فایل ناقص ارسال نشد. برای تلاش دوباره، دانلود پک را از نو اجرا کن. " + (error instanceof Error ? error.message : "خطای نامشخص"));
        await this.storage.put("session", { state: "idle" } satisfies Session);
        await this.storage.deleteAlarm();
        return;
      }
      if (session.state === "extracting") {
        session.failed += 1;
        session.nextIndex += 1;
        const owner = await this.storage.get<number>("ownerId");
        if (session.nextIndex >= session.stickers.length) {
          if (owner) await this.send(owner, `🟢 استخراج تمام شد.\nارسال موفق: ${session.stickers.length - session.failed}\nناموفق: ${session.failed}`);
          await this.storage.put("session", { state: "idle" } satisfies Session);
          await this.storage.deleteAlarm();
        } else {
          await this.storage.put("session", session);
          await this.storage.setAlarm(Date.now() + 1000);
        }
        return;
      }
      session.lastError = error instanceof Error ? error.message : "Unknown error";
      session.failed += 1;
      session.nextIndex += 1;
      if (!session.created && session.nextIndex >= session.stickers.length) {
        const owner = await this.storage.get<number>("ownerId");
        await this.storage.put("session", { state: "idle" } satisfies Session);
        await this.storage.deleteAlarm();
        await this.storage.delete("pendingStickerBatches");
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
    if (message && userId === OWNER_ID && message.document) {
      const awaitingStudioHtml = await this.storage.get<boolean>("awaitingStudioHtml");
      const fileName = message.document.file_name ?? "";
      if (awaitingStudioHtml && /\.html?$/i.test(fileName)) {
        if ((message.document.file_size ?? 0) > 512 * 1024) {
          await this.send(userId, "🔴 فایل HTML بزرگ‌تر از ۵۱۲ کیلوبایت است؛ فایل سبک‌تری بفرست.");
          return;
        }
        try {
          const file = await telegram<{ file_path?: string }>(this.env.BOT_TOKEN, "getFile", { file_id: message.document.file_id });
          if (!file.file_path) throw new Error("Telegram file path missing");
          const response = await fetch(`https://api.telegram.org/file/bot${this.env.BOT_TOKEN}/${file.file_path}`);
          if (!response.ok) throw new Error("HTML download failed");
          const html = await response.text();
          if (!isHtmlDocument(fileName, html)) {
            await this.send(userId, "🔴 محتوای فایل HTML معتبر نیست یا از محدودیت اندازه بیشتر است.");
            return;
          }
          const access = this.env.ACCESS.get(this.env.ACCESS.idFromName("global"));
          const saved = await access.fetch("https://access.internal/config", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ actorId: OWNER_ID, patch: { studio_html: html, studio_html_updated_at: new Date().toISOString() } }),
          });
          if (!saved.ok) throw new Error("HTML storage rejected");
          await this.storage.delete("awaitingStudioHtml");
          await this.send(userId, "🟢 فایل HTML مینی‌اپ جایگزین شد. نسخهٔ جدید از /studio باز می‌شود.");
          return;
        } catch (error) {
          await this.storage.delete("awaitingStudioHtml");
          await this.send(userId, "🔴 ذخیره فایل HTML انجام نشد. " + (error instanceof Error ? error.message : "خطای نامشخص"));
          return;
        }
      }
    }
    if (message?.document && (await this.storage.get<boolean>("awaitingPngToSvg"))) {
      const fileName = message.document.file_name ?? "";
      if (!/\.png$/i.test(fileName)) { await this.send(userId,"فقط فایل PNG ثابت بفرست. برای لغو، دکمهٔ لغو عملیات را بزن."); return; }
      try {
        if ((message.document.file_size ?? 0) > 5*1024*1024) throw new Error("فایل PNG بزرگ‌تر از ۵ مگابایت است.");
        const file = await telegram<{file_path?:string}>(this.env.BOT_TOKEN,"getFile",{file_id:message.document.file_id});
        if (!file.file_path) throw new Error("مسیر فایل از تلگرام دریافت نشد.");
        const downloaded = await fetch("https://api.telegram.org/file/bot"+this.env.BOT_TOKEN+"/"+file.file_path);
        if (!downloaded.ok) throw new Error("دانلود PNG ناموفق بود.");
        const result = vectorizePng(new Uint8Array(await downloaded.arrayBuffer()));
        const form = new FormData();
        form.set("chat_id",String(userId));
        form.set("document",new File([result.svg],"vectorized.svg",{type:"image/svg+xml"}));
        form.set("caption","🟢 بردارسازی واقعی انجام شد.\nابعاد: "+result.width+"×"+result.height+"\nحجم PNG: "+result.inputBytes.toLocaleString("en")+" بایت\nحجم SVG: "+result.outputBytes.toLocaleString("en")+" بایت");
        await decorateTelegramFormData(this.env.BOT_TOKEN, form);
        const sent = await fetch("https://api.telegram.org/bot"+this.env.BOT_TOKEN+"/sendDocument",{method:"POST",body:form});
        const sentBody = await sent.json() as {ok?:boolean;description?:string};
        if (!sent.ok || !sentBody.ok) throw new Error(sentBody.description || "ارسال SVG ناموفق بود.");
        await this.storage.delete("awaitingPngToSvg");
      } catch(error) {
        await this.storage.delete("awaitingPngToSvg");
        await this.send(userId,"🔴 تبدیل PNG به SVG انجام نشد.\n"+(error instanceof Error ? error.message : "خطای نامشخص"));
      }
      return;
    }
    if (message && userId === OWNER_ID) {
      const pendingKey = await this.storage.get<string>("pendingThemeEmojiKey");
      if (pendingKey) {
        const entity = message.entities?.find(item => item.type === "custom_emoji" && item.custom_emoji_id);
        if (!entity || !message.text) { await this.send(userId, "یک ایموجی سفارشی از پک NewsEmoji بفرست؛ عملیات تنظیم آیکون لغو نشد."); return; }
        const glyph = message.text.slice(entity.offset, entity.offset + entity.length) || "✨";
        const access = this.env.ACCESS.get(this.env.ACCESS.idFromName("global"));
        await access.fetch("https://access.internal/config", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ actorId: OWNER_ID, patch: { ["emoji_menu_" + pendingKey]: entity.custom_emoji_id, ["emoji_menu_fallback_" + pendingKey]: glyph } }) });
        await this.storage.delete("pendingThemeEmojiKey");
        await this.send(userId, "آیکون سفارشی برای دکمه " + pendingKey + " ذخیره شد.");
        return;
      }
    }
    if (callback) {
      if (!(callback.data?.startsWith("userflow:") || (userId === OWNER_ID && (callback.data?.startsWith("editor:") || callback.data?.startsWith("postflow:") || callback.data?.startsWith("adminflow:"))))) { await telegram(this.env.BOT_TOKEN, "answerCallbackQuery", { callback_query_id: callback.id, text: "این گزینه در دسترس نیست." }); return; }
      if (callback.data.startsWith("userflow:")) {
        const action = callback.data.slice("userflow:".length);
        if (action === "convert:all" || action === "convert:selected") {
          const current = await this.storage.get<Session>("session");
          if (!current || current.state !== "awaiting_extract_selection" || current.purpose !== "convert") {
            await telegram(this.env.BOT_TOKEN,"answerCallbackQuery",{callback_query_id:callback.id,text:"این انتخاب منقضی شده است."});
            return;
          }
          await telegram(this.env.BOT_TOKEN,"answerCallbackQuery",{callback_query_id:callback.id});
          if (action === "convert:selected") {
            await this.send(userId,"شمارهٔ ایموجی‌هایی را که می‌خواهی تبدیل شوند بفرست؛ مثلاً ۱،۴،۸ یا بازهٔ ۳-۷.");
            return;
          }
          await this.storage.put("session",{state:"idle"} satisfies Session);
          await this.startStickerConversion(userId,current.title,current.stickers);
          return;
        }
        if (action === "extract:all" || action === "extract:zip") {
          const current = await this.storage.get<Session>("session");
          if (!current || current.state !== "awaiting_extract_selection") {
            await telegram(this.env.BOT_TOKEN,"answerCallbackQuery",{callback_query_id:callback.id,text:"این انتخاب منقضی شده است."});
            return;
          }
          const job: Session = { state:"extracting",packName:current.packName,stickers:current.stickers,nextIndex:0,failed:0,outputMode:action === "extract:zip" ? "zip" : "individual" };
          await this.storage.put("session",job);
          await this.storage.put("ownerId",userId);
          await telegram(this.env.BOT_TOKEN,"answerCallbackQuery",{callback_query_id:callback.id,text:"دانلود شروع شد."});
          await this.send(userId,action === "extract:zip" ? "📦 ساخت ZIP کل پک شروع شد." : "📤 ارسال جداگانهٔ تمام فایل‌های TGS شروع شد.");
          await this.storage.setAlarm(Date.now()+100);
          return;
        }
        if (action === "extract:selected") {
          const current = await this.storage.get<Session>("session");
          if (!current || current.state !== "awaiting_extract_selection") {
            await telegram(this.env.BOT_TOKEN,"answerCallbackQuery",{callback_query_id:callback.id,text:"این انتخاب منقضی شده است."});
            return;
          }
          await telegram(this.env.BOT_TOKEN,"answerCallbackQuery",{callback_query_id:callback.id});
          await this.sendInlineMessage(userId,"شمارهٔ ایموجی‌ها را بفرست؛ مثلاً ۱،۴،۸ یا بازهٔ ۳-۷. اگر ZIP انتخابی می‌خواهی، اول ZIP را تایپ کن و بعد شماره‌ها را بنویس.",[[{key:"extract_all",text:"📤 ارسال همه به‌صورت جداگانه",callback_data:"userflow:extract:all"}],[{key:"extract_zip",text:"📦 دریافت ZIP کامل",callback_data:"userflow:extract:zip"}],[{key:"extract_cancel",text:"❌ لغو",callback_data:"userflow:cancel"}]]);
          return;
        }
        if (action === "cancel") {
          await this.storage.delete("pendingInput");
          await this.storage.delete("awaitingPngToSvg");
          await this.storage.put("session",{state:"idle"} satisfies Session);
          await this.storage.deleteAlarm();
          await telegram(this.env.BOT_TOKEN,"answerCallbackQuery",{callback_query_id:callback.id,text:"لغو شد."});
          await this.send(userId,"عملیات لغو شد.");
          return;
        }
        await telegram(this.env.BOT_TOKEN,"answerCallbackQuery",{callback_query_id:callback.id,text:"گزینه نامعتبر است."});
        return;
      }
      if (callback.data.startsWith("adminflow:")) {
        const action = callback.data.slice("adminflow:".length);
        if (action !== "add" && action !== "remove") { await telegram(this.env.BOT_TOKEN, "answerCallbackQuery", { callback_query_id: callback.id, text: "گزینه نامعتبر است." }); return; }
        await this.storage.put("pendingAdminAction", action);
        await telegram(this.env.BOT_TOKEN, "answerCallbackQuery", { callback_query_id: callback.id });
        await this.send(userId, action === "add" ? "شناسه عددی کاربری را که می‌خواهی مدیر شود بفرست." : "شناسه عددی مدیری را که می‌خواهی دسترسی مدیریتی‌اش برداشته شود بفرست.");
        return;
      }
      if (callback.data.startsWith("postflow:")) {
        const flowAction = callback.data.slice("postflow:".length);
        const flow = await this.storage.get<{step:string;text:string;entities?:Array<{type:string;offset:number;length:number;custom_emoji_id?:string}>;buttons:Array<{text:string;url:string;icon_custom_emoji_id?:string;style?:string;fallbackEmoji?:string}>;style?:string;label?:string;emojiId?:string;emojiFallback?:string}>("postFlow");
        if (!flow) { await telegram(this.env.BOT_TOKEN,"answerCallbackQuery",{callback_query_id:callback.id,text:"فرایند ساخت پست منقضی شده؛ دوباره /post را بزن."}); return; }
        if (flowAction.startsWith("color:")) {
          const selected = flowAction.slice(6);
          if (!["none","primary","success","danger"].includes(selected)) { await telegram(this.env.BOT_TOKEN,"answerCallbackQuery",{callback_query_id:callback.id,text:"انتخاب نامعتبر"}); return; }
          flow.style = selected === "none" ? undefined : selected;
          flow.step = "button_label";
          await this.storage.put("postFlow",flow);
          await telegram(this.env.BOT_TOKEN,"answerCallbackQuery",{callback_query_id:callback.id});
          await this.send(userId,"مرحله ۳ از ۴ — عنوان دکمه را بفرست. ایموجی را هم می‌توانی مستقیم از پنل ایموجی انتخاب کنی؛ آیکون سفارشی دکمه در کانال پشتیبانی نمی‌شود و نسخه معمولی عنوان استفاده می‌شود.");
          return;
        }
        if (flowAction === "add") {
          flow.step = "button_color";
          flow.style = undefined;
          flow.label = undefined;
          flow.emojiId = undefined;
          flow.emojiFallback = undefined;
          await this.storage.put("postFlow",flow);
          await telegram(this.env.BOT_TOKEN,"answerCallbackQuery",{callback_query_id:callback.id});
          await this.sendInlineMessage(userId,"مرحله ۲ از ۴ — رنگ دکمه را انتخاب کن:",[[{key:"post_color_none",text:"بدون رنگ",callback_data:"postflow:color:none"}],[{key:"post_color_primary",text:"آبی",callback_data:"postflow:color:primary"},{key:"post_color_success",text:"سبز",callback_data:"postflow:color:success"},{key:"post_color_danger",text:"قرمز",callback_data:"postflow:color:danger"}]]);
          return;
        }
        if (flowAction === "done") {
          await this.storage.put("channelDraft",{text:flow.text,entities:flow.entities ?? [],buttons:flow.buttons});
          await this.storage.delete("postFlow");
          await telegram(this.env.BOT_TOKEN,"answerCallbackQuery",{callback_query_id:callback.id});
          await this.send(userId,"🟢 پیش‌نویس پست ذخیره شد. برای بررسی /preview و برای انتشار /publish را بزن.");
          return;
        }
        await telegram(this.env.BOT_TOKEN,"answerCallbackQuery",{callback_query_id:callback.id});
        return;
      }
      const action = callback.data.slice(7);
      if (action === "studiohtml") {
        await this.storage.put("awaitingStudioHtml", true);
        await telegram(this.env.BOT_TOKEN, "answerCallbackQuery", { callback_query_id: callback.id });
        await this.send(userId, "📂 فایل HTML نسخهٔ جدید Emoji World Studio را به‌صورت Document بفرست. فقط مالک می‌تواند مینی‌اپ را جایگزین کند؛ حداکثر حجم ۵۱۲ کیلوبایت است. برای لغو، /cancel را بزن.");
        return;
      }
      if (action === "inline") {
        const catalog: Array<[string,string]> = [
          ["editor_home_messages","💬 پیام‌ها"],["editor_home_menus","⌨️ کیبورد معمولی"],["editor_home_inline","🔘 دکمه‌های Inline"],["editor_home_post","📣 پیش‌نویس پست"],
          ["editor_pick_messages","📄 انتخاب پیام"],["editor_pick_menus","🧩 انتخاب دکمه"],["editor_pick_messages_welcome","👋 خوش‌آمدگویی"],["editor_pick_messages_ask_title","🏷 درخواست نام پک"],["editor_pick_messages_invalid_title","⚠️ عنوان نامعتبر"],["editor_pick_messages_collecting","📥 راهنمای دریافت فایل"],["editor_pick_messages_idle_prompt","💡 پیام حالت عادی"],["editor_pick_menus_newpack","🧩 ساخت پک"],["editor_pick_menus_getpack","📥 دانلود پک"],["editor_pick_menus_png2svg","🖼 PNG به SVG"],["editor_pick_menus_mergepack","🔗 ادغام پک"],["editor_pick_menus_getsticker","🎞 دریافت TGS"],["editor_pick_menus_analyzetgs","🔎 تحلیل TGS"],["editor_pick_menus_convertpack","🎭 تبدیل به استیکر"],["editor_pick_menus_mypacks","🗂 پک‌های من"],["editor_pick_menus_stats","📊 آمار"],["editor_pick_menus_status","📈 وضعیت"],["editor_pick_menus_done","✅ پایان ساخت"],["editor_pick_menus_cancel","❌ لغو"],["editor_pick_menus_help","❔ راهنما"],["editor_pick_post_post","📝 متن پست"],["editor_edit_text","✏️ ویرایش متن"],["editor_choose_pack_emoji","🎨 انتخاب ایموجی از پک"],["editor_button_color","🌈 رنگ دکمه"],["editor_back","↩️ بازگشت"],
          ["admin_add","➕ افزودن مدیر"],["admin_remove","➖ حذف مدیر"],["admin_home","↩️ منوی اصلی"],
          ["post_color_none","بدون رنگ"],["post_color_primary","آبی"],["post_color_success","سبز"],["post_color_danger","قرمز"],["post_add_button","➕ افزودن دکمه دیگر"],["post_done","✅ پایان و ذخیره"],["inline_color_none","بدون رنگ"],["inline_color_primary","آبی"],["inline_color_success","سبز"],["inline_color_danger","قرمز"],["menu_color_none","بدون رنگ"],["menu_color_primary","آبی"],["menu_color_success","سبز"],["menu_color_danger","قرمز"],
          ["studio_open","🎨 باز کردن Emoji World Studio"],["admin_editor_open","🧩 باز کردن ویرایشگر حرفه‌ای"],["editor_inline_back","↩️ بازگشت از ویرایشگر Inline"],["picker_remove_icon","🧹 حذف آیکون"],["picker_cancel","↩️ بازگشت از انتخاب ایموجی"],["picker_previous","⬅️ صفحه قبل"],["picker_next","صفحه بعد ➡️"],["post_draft_button_0","دکمه پست ۱"],["post_draft_button_1","دکمه پست ۲"],["post_draft_button_2","دکمه پست ۳"],["post_draft_button_3","دکمه پست ۴"],["post_draft_button_4","دکمه پست ۵"],["post_draft_button_5","دکمه پست ۶"],["post_draft_button_6","دکمه پست ۷"],["post_draft_button_7","دکمه پست ۸"]
        ];
        const rows: Array<Array<{key:string;text:string;callback_data:string}>> = [];
        for (let i = 0; i < catalog.length; i += 2) {
          rows.push(catalog.slice(i, i + 2).map(([key,label]) => ({ key:"inline_catalog_" + key, text:label, callback_data:"editor:inpick:" + key })));
        }
        rows.push([{ key: "editor_inline_back", text: "↩️ بازگشت", callback_data: "editor:home" }]);
        await telegram(this.env.BOT_TOKEN, "answerCallbackQuery", { callback_query_id: callback.id });
        await this.sendInlineMessage(userId, "🔘 ویرایش دکمه‌های Inline\nهر دکمهٔ زیر را انتخاب کن تا متن، آیکون پریمیوم و رنگش را تغییر بدهی.", rows);
        return;
      }
      if (action.startsWith("inpick:")) {
        const key = action.slice("inpick:".length);
        const access = this.env.ACCESS.get(this.env.ACCESS.idFromName("global"));
        const response = await access.fetch("https://access.internal/config");
        const data = await response.json() as { config?: Record<string, unknown> };
        const config = data.config ?? {};
        const defaultInlineLabels: Record<string,string> = {
          editor_home_messages:"💬 پیام‌ها",editor_home_menus:"⌨️ کیبورد معمولی",editor_home_inline:"🔘 دکمه‌های Inline",editor_home_post:"📣 پیش‌نویس پست",
          editor_pick_messages:"📄 انتخاب پیام",editor_pick_menus:"🧩 انتخاب دکمه",editor_pick_messages_welcome:"👋 خوش‌آمدگویی",editor_pick_messages_ask_title:"🏷 درخواست نام پک",editor_pick_messages_invalid_title:"⚠️ عنوان نامعتبر",editor_pick_messages_collecting:"📥 راهنمای دریافت فایل",editor_pick_messages_idle_prompt:"💡 پیام حالت عادی",
          editor_pick_menus_newpack:"🧩 ساخت پک",editor_pick_menus_getpack:"📥 دانلود پک",editor_pick_menus_png2svg:"🖼 PNG به SVG",editor_pick_menus_mergepack:"🔗 ادغام پک",editor_pick_menus_getsticker:"🎞 دریافت TGS",editor_pick_menus_analyzetgs:"🔎 تحلیل TGS",editor_pick_menus_convertpack:"🎭 تبدیل به استیکر",editor_pick_menus_mypacks:"🗂 پک‌های من",editor_pick_menus_stats:"📊 آمار",editor_pick_menus_status:"📈 وضعیت",editor_pick_menus_done:"✅ پایان ساخت",editor_pick_menus_cancel:"❌ لغو",editor_pick_menus_help:"❔ راهنما",editor_pick_post_post:"📝 متن پست",
          editor_edit_text:"✏️ ویرایش متن",editor_choose_pack_emoji:"🎨 انتخاب ایموجی از پک",editor_button_color:"🌈 رنگ دکمه",editor_back:"↩️ بازگشت",editor_inline_back:"↩️ بازگشت از ویرایشگر Inline",
          admin_add:"➕ افزودن مدیر",admin_remove:"➖ حذف مدیر",admin_home:"↩️ منوی اصلی",post_color_none:"بدون رنگ",post_color_primary:"آبی",post_color_success:"سبز",post_color_danger:"قرمز",post_add_button:"➕ افزودن دکمه دیگر",post_done:"✅ پایان و ذخیره",
          inline_color_none:"بدون رنگ",inline_color_primary:"آبی",inline_color_success:"سبز",inline_color_danger:"قرمز",menu_color_none:"بدون رنگ",menu_color_primary:"آبی",menu_color_success:"سبز",menu_color_danger:"قرمز",
          studio_open:"🎨 باز کردن Emoji World Studio",admin_editor_open:"🧩 باز کردن ویرایشگر حرفه‌ای",picker_remove_icon:"🧹 حذف آیکون",picker_cancel:"↩️ بازگشت از انتخاب ایموجی",picker_previous:"⬅️ صفحه قبل",picker_next:"صفحه بعد ➡️",
          post_draft_button_0:"دکمه پست ۱",post_draft_button_1:"دکمه پست ۲",post_draft_button_2:"دکمه پست ۳",post_draft_button_3:"دکمه پست ۴",post_draft_button_4:"دکمه پست ۵",post_draft_button_5:"دکمه پست ۶",post_draft_button_6:"دکمه پست ۷",post_draft_button_7:"دکمه پست ۸"
        };
        const current = typeof config["inline_text_" + key] === "string" && config["inline_text_" + key] ? String(config["inline_text_" + key]) : (defaultInlineLabels[key] ?? "متن پیش‌فرض کد");
        const icon = typeof config["inline_emoji_" + key] === "string" && config["inline_emoji_" + key] ? "تنظیم شده" : "ندارد";
        const style = typeof config["inline_style_" + key] === "string" && config["inline_style_" + key] ? String(config["inline_style_" + key]) : "پیش‌فرض";
        await telegram(this.env.BOT_TOKEN, "answerCallbackQuery", { callback_query_id: callback.id });
        await this.sendInlineMessage(userId, "دکمه: " + key + "\nمتن فعلی: " + current + "\nآیکون NewsEmoji: " + icon + "\nرنگ: " + style + "\n\nکدام بخش را ویرایش می‌کنی؟", [
          [{ key: "editor_edit_text", text: "✏️ ویرایش متن + ایموجی", callback_data: "editor:infield:text:" + key }],
          [{ key: "editor_choose_pack_emoji", text: "🎨 انتخاب آیکون از پک NewsEmoji", callback_data: "editor:theme:inline:" + key }],
          [{ key: "editor_button_color", text: "🌈 تغییر رنگ", callback_data: "editor:incolor:" + key }],
          [{ key: "editor_inline_back", text: "↩️ بازگشت", callback_data: "editor:inline" }],
        ]);
        return;
      }
      if (action.startsWith("incolor:")) {
        const key = action.slice("incolor:".length);
        await telegram(this.env.BOT_TOKEN, "answerCallbackQuery", { callback_query_id: callback.id });
        await this.sendInlineMessage(userId, "رنگ دکمه Inline را انتخاب کن:", [
          [{key:"inline_color_none",text:"بدون رنگ",callback_data:"editor:savecolor:"+key+":none"}],
          [{key:"inline_color_primary",text:"آبی",callback_data:"editor:savecolor:"+key+":primary"},{key:"inline_color_success",text:"سبز",callback_data:"editor:savecolor:"+key+":success"},{key:"inline_color_danger",text:"قرمز",callback_data:"editor:savecolor:"+key+":danger"}],
        ]);
        return;
      }
      if (action.startsWith("savecolor:")) {
        const [, key, style] = action.split(":");
        if (!key || !["none","primary","success","danger"].includes(style)) { await telegram(this.env.BOT_TOKEN, "answerCallbackQuery", { callback_query_id: callback.id, text: "رنگ نامعتبر است." }); return; }
        const access = this.env.ACCESS.get(this.env.ACCESS.idFromName("global"));
        const saved = await access.fetch("https://access.internal/config", { method:"POST", headers:{"content-type":"application/json"}, body:JSON.stringify({actorId:OWNER_ID,patch:{["inline_style_"+key]:style === "none" ? "" : style}}) });
        await telegram(this.env.BOT_TOKEN, "answerCallbackQuery", { callback_query_id: callback.id, text: saved.ok ? "رنگ ذخیره شد." : "ذخیره‌سازی ناموفق بود." });
        await this.send(userId, saved.ok ? "🟢 رنگ دکمه «" + key + "» ذخیره شد." : "🔴 رنگ ذخیره نشد.");
        return;
      }
      if (action.startsWith("menucolor:")) {
        const key = action.slice("menucolor:".length);
        await telegram(this.env.BOT_TOKEN, "answerCallbackQuery", { callback_query_id: callback.id });
        await this.sendInlineMessage(userId, "رنگ دکمه کیبورد معمولی را انتخاب کن:", [
          [{key:"menu_color_none",text:"بدون رنگ",callback_data:"editor:savemenucolor:"+key+":none"}],
          [{key:"menu_color_primary",text:"آبی",callback_data:"editor:savemenucolor:"+key+":primary"},{key:"menu_color_success",text:"سبز",callback_data:"editor:savemenucolor:"+key+":success"},{key:"menu_color_danger",text:"قرمز",callback_data:"editor:savemenucolor:"+key+":danger"}],
        ]);
        return;
      }
      if (action.startsWith("savemenucolor:")) {
        const [, key, style] = action.split(":");
        if (!key || !["none","primary","success","danger"].includes(style)) { await telegram(this.env.BOT_TOKEN, "answerCallbackQuery", { callback_query_id: callback.id, text: "رنگ نامعتبر است." }); return; }
        const access = this.env.ACCESS.get(this.env.ACCESS.idFromName("global"));
        const saved = await access.fetch("https://access.internal/config", { method:"POST", headers:{"content-type":"application/json"}, body:JSON.stringify({actorId:OWNER_ID,patch:{["menu_style_"+key]:style === "none" ? "" : style}}) });
        await telegram(this.env.BOT_TOKEN, "answerCallbackQuery", { callback_query_id: callback.id, text: saved.ok ? "رنگ ذخیره شد." : "ذخیره‌سازی ناموفق بود." });
        await this.send(userId, saved.ok ? "🟢 رنگ دکمه «" + key + "» ذخیره شد." : "🔴 رنگ ذخیره نشد.");
        return;
      }
      if (action.startsWith("infield:")) {
        const [, field, key] = action.split(":");
        if (!key || !["text","style"].includes(field)) { await telegram(this.env.BOT_TOKEN, "answerCallbackQuery", { callback_query_id: callback.id, text: "گزینه نامعتبر است." }); return; }
        await this.storage.put("editorState", { target: key, field: field === "text" ? "inline_text" : "inline_style" });
        await telegram(this.env.BOT_TOKEN, "answerCallbackQuery", { callback_query_id: callback.id });
        await this.send(userId, field === "text" ? "متن جدید دکمه را بفرست. می‌توانی یک ایموجی سفارشی از پنل تلگرام داخل همان پیام بگذاری تا به‌عنوان آیکون جدا ذخیره شود." : "رنگ را بفرست: primary ، success ، danger یا none برای حذف رنگ.");
        return;
      }
      if (action.startsWith("themepage:")) {
        const [, target, key, pageText] = action.split(":");
        const page = Number(pageText);
        if ((target !== "menu" && target !== "inline") || !key || !Number.isInteger(page) || page < 0) { await telegram(this.env.BOT_TOKEN,"answerCallbackQuery",{callback_query_id:callback.id,text:"صفحه نامعتبر است."}); return; }
        await telegram(this.env.BOT_TOKEN,"answerCallbackQuery",{callback_query_id:callback.id});
        await this.sendNewsEmojiPicker(userId,target,key,page);
        return;
      }
      if (action.startsWith("theme:")) {
        const [, target, key, indexText] = action.split(":");
        if ((target !== "menu" && target !== "inline") || !key) { await telegram(this.env.BOT_TOKEN, "answerCallbackQuery", { callback_query_id: callback.id, text: "گزینه نامعتبر است." }); return; }
        if (indexText === undefined) {
          await telegram(this.env.BOT_TOKEN, "answerCallbackQuery", { callback_query_id: callback.id });
          await this.sendNewsEmojiPicker(userId, target, key);
          return;
        }
        const prefix = target === "menu" ? "emoji_menu_" : "inline_emoji_";
        const fallbackPrefix = target === "menu" ? "emoji_menu_fallback_" : "inline_emoji_fallback_";
        const items = indexText === "remove" ? [] : await this.getNewsEmojiItems().catch(() => []);
        const selected = indexText === "remove" ? undefined : items[Number(indexText)];
        if (indexText !== "remove" && !selected) { await telegram(this.env.BOT_TOKEN, "answerCallbackQuery", { callback_query_id: callback.id, text: "این ایموجی در پک پیدا نشد." }); return; }
        const patch = indexText === "remove" ? { [prefix + key]: "", [fallbackPrefix + key]: "" } : { [prefix + key]: selected!.id, [fallbackPrefix + key]: selected!.emoji };
        const access = this.env.ACCESS.get(this.env.ACCESS.idFromName("global"));
        const saved = await access.fetch("https://access.internal/config", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ actorId: OWNER_ID, patch }) });
        await telegram(this.env.BOT_TOKEN, "answerCallbackQuery", { callback_query_id: callback.id, text: saved.ok ? "آیکون ذخیره شد." : "ذخیره‌سازی ناموفق بود." });
        await this.send(userId, saved.ok ? (indexText === "remove" ? "🟢 آیکون دکمه «" + key + "» حذف شد." : "🟢 ایموجی انتخاب‌شده از پک NewsEmoji برای «" + key + "» ذخیره شد.") : "🔴 ایموجی ذخیره نشد.");
        return;
      }
      if (action === "home") {
        await this.storage.delete("editorState");
        await telegram(this.env.BOT_TOKEN, "answerCallbackQuery", { callback_query_id: callback.id });
        await this.sendInlineMessage(userId,"🧩 ویرایشگر حرفه‌ای\nاز کدام بخش می‌خواهی شروع کنی؟",[[{key:"editor_home_messages",text:"💬 پیام‌ها",callback_data:"editor:messages"}],[{key:"editor_home_menus",text:"⌨️ کیبورد معمولی",callback_data:"editor:menus"}],[{key:"editor_home_inline",text:"🔘 دکمه‌های Inline",callback_data:"editor:inline"}],[{key:"editor_home_post",text:"📣 پیش‌نویس پست کانال",callback_data:"editor:post"}]]); return;
      }
      if (action === "messages" || action === "menus" || action === "post") {
        const rows: Array<[string,string]> = action === "messages" ? [["welcome","👋 خوش‌آمدگویی"],["ask_title","🏷 درخواست نام پک"],["invalid_title","⚠️ عنوان نامعتبر"],["collecting","📥 راهنمای دریافت فایل"],["idle_prompt","💡 پیام حالت عادی"]] : action === "menus" ? [["newpack","🧩 ساخت پک"],["getpack","📥 دانلود پک"],["mergepack","🔗 ادغام پک"],["getsticker","🎞 دریافت TGS"],["analyzetgs","🔎 تحلیل TGS"],["convertpack","🎭 تبدیل پک به استیکر"],["mypacks","🗂 پک‌های من"],["stats","📊 آمار"],["status","📈 وضعیت"],["done","✅ پایان ساخت"],["cancel","❌ لغو"],["help","❔ راهنما"]] : [["post","📝 متن پست"]];
        const keyboard = rows.map(([key,label]) => [{ key:"editor_pick_" + action + "_" + key, text: label, callback_data: "editor:pick:" + action + ":" + key }]); keyboard.push([{ key:"editor_back", text: "↩️ بازگشت", callback_data: "editor:home" }]);
        await telegram(this.env.BOT_TOKEN, "answerCallbackQuery", { callback_query_id: callback.id });
        await this.sendInlineMessage(userId, action === "messages" ? "پیامی را برای ویرایش انتخاب کن:" : action === "menus" ? "دکمه‌ای را برای ویرایش انتخاب کن:" : "متن پیش‌نویس پست را ویرایش کن:", keyboard); return;
      }
      if (action.startsWith("pick:")) {
        const [,group,key] = action.split(":");
        const access = this.env.ACCESS.get(this.env.ACCESS.idFromName("global")); const response = await access.fetch("https://access.internal/config"); const {config} = await response.json() as {config:Record<string,unknown>};
        if (group === "post") { const draft = await this.storage.get<{text:string;entities?:Array<{type:string;offset:number;length:number;custom_emoji_id?:string}>;buttons:Array<{text:string;url:string}>}>("channelDraft"); if (!draft) { await this.send(userId,"اول با /post یک پیش‌نویس بساز."); return; } await this.storage.put("editorState",{target:"post",field:"post_text"}); await telegram(this.env.BOT_TOKEN,"answerCallbackQuery",{callback_query_id:callback.id}); await telegram(this.env.BOT_TOKEN,"sendMessage",{chat_id:userId,text:"نسخه فعلی پست:\n\n"+draft.text+"\n\nویرایش یکجای پست و دکمه‌ها: متن پست را بنویس؛ سپس یک خط ---BUTTONS--- و در خط‌های بعدی هر دکمه را به شکل «عنوان | https://example.com» وارد کن. ایموجی پریمیوم را مستقیم داخل عنوان دکمه بگذار. بدون بخش دکمه هم فقط متن پست را بفرست."}); return; }
        const menu = group === "menus"; const textKey = menu ? "menu_text_" + key : "text_" + key; const emojiKey = menu ? "emoji_menu_" + key : "emoji_" + key;
        const fallback:Record<string,string> = {welcome:"✨ به Emoji World خوش اومدی!\n\nاز دکمه‌های منو برای شروع استفاده کن.",ask_title:"اسم پک رو بفرست. عنوان باید بین ۱ تا ۶۴ کاراکتر باشه.",invalid_title:"عنوان نامعتبره؛ یک عنوان ۱ تا ۶۴ کاراکتری بفرست.",collecting:"حالا فایل‌های TGS رو بفرست؛ برای پایان از دکمه «پایان ساخت پک» استفاده کن.",idle_prompt:"برای شروع از دکمه‌های منوی پایین استفاده کن.",newpack:"🧩 ساخت پک ایموجی",getpack:"📥 دانلود پک",mergepack:"🔗 ادغام پک منبع",getsticker:"🎞 دریافت فایل TGS",analyzetgs:"🔎 تحلیل فایل TGS",convertpack:"🎭 تبدیل پک ایموجی به استیکر",mypacks:"🗂 پک‌های من",stats:"📊 آمار من",status:"📈 وضعیت عملیات",done:"✅ پایان ساخت پک",cancel:"❌ لغو عملیات",help:"❔ راهنما"};
        const current = typeof config[textKey] === "string" && config[textKey] ? String(config[textKey]) : fallback[key]; const emoji = typeof config[emojiKey] === "string" && config[emojiKey] ? String(config[emojiKey]) : "تنظیم نشده"; const style = typeof config["menu_style_" + key] === "string" ? String(config["menu_style_" + key]) : "primary";
        await telegram(this.env.BOT_TOKEN,"answerCallbackQuery",{callback_query_id:callback.id});
        await this.sendInlineMessage(userId,"نسخه فعلی:\n\n"+current+(menu ? "\nرنگ دکمه: "+style : "")+"\n\nمتن را همراه ایموجی(های) سفارشی پریمیوم در یک پیام بفرست. ایموجی را مستقیماً از پنل ایموجی تلگرام انتخاب کن؛ نیازی به شناسه نیست.",[[{key:"editor_edit_text",text:"✏️ ویرایش متن + ایموجی",callback_data:"editor:field:"+(menu?"menu_label:":"message_text:")+key}],...(menu ? [[{key:"editor_choose_pack_emoji",text:"🎨 انتخاب آیکون از پک NewsEmoji",callback_data:"editor:theme:menu:"+key}],[{key:"editor_button_color",text:"🌈 رنگ دکمه",callback_data:"editor:menucolor:"+key}]] : []),[{key:"editor_back",text:"↩️ برگشت",callback_data:"editor:"+group}]]); return;
      }
      if (action.startsWith("field:")) { const [,field,key] = action.split(":"); await this.storage.put("editorState",{target:key,field}); const prompts:Record<string,string>={message_text:"متن جدید را در پیام بعدی بفرست.",message_emoji:"شناسه ایموجی سفارشی را بفرست؛ برای حذف «حذف» را بفرست.",menu_label:"عنوان جدید دکمه را بفرست.",menu_emoji:"شناسه ایموجی سفارشی را بفرست؛ برای حذف «حذف» را بفرست.",menu_style:"یکی از این رنگ‌ها را بفرست: primary ، success یا danger."}; await telegram(this.env.BOT_TOKEN,"answerCallbackQuery",{callback_query_id:callback.id}); await this.send(userId,prompts[field] ?? "مقدار جدید را بفرست."); return; }
      await telegram(this.env.BOT_TOKEN, "answerCallbackQuery", { callback_query_id: callback.id }); return;
    }
    if (!message?.from || message.chat.type !== "private") return;

    if (message.document && userId && await isAuthorizedAdmin(this.env, userId) && await this.storage.get<boolean>("awaitingStudioHtml")) {
      await this.storage.delete("awaitingStudioHtml");
      const name = (message.document.file_name ?? "").toLowerCase();
      if (!name.endsWith(".html") && !name.endsWith(".htm")) {
        await this.send(userId, "🔴 فقط فایل با پسوند .html یا .htm قابل قبول است. دوباره /setstudiohtml را بزن.");
        return;
      }
      if ((message.document.file_size ?? 0) > 512 * 1024) {
        await this.send(userId, "🔴 حجم فایل HTML نباید بیشتر از ۵۱۲ کیلوبایت باشد.");
        return;
      }
      try {
        const file = await telegram<{ file_path?: string }>(this.env.BOT_TOKEN, "getFile", { file_id: message.document.file_id });
        if (!file.file_path) throw new Error("Telegram file path missing");
        const response = await fetch("https://api.telegram.org/file/bot" + this.env.BOT_TOKEN + "/" + file.file_path);
        if (!response.ok) throw new Error("HTML download failed");
        const html = await response.text();
        if (!html.trim() || html.length > 512 * 1024 || !html.toLowerCase().includes("<html")) {
          await this.send(userId, "🔴 فایل HTML معتبر نیست یا از محدودیت حجم بیشتر است.");
          return;
        }
        const access = this.env.ACCESS.get(this.env.ACCESS.idFromName("global"));
        const saved = await access.fetch("https://access.internal/config", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ actorId: userId, patch: { studio_html: html, studio_html_updated_at: new Date().toISOString() } }) });
        if (!saved.ok) throw new Error("Storage rejected HTML");
        await this.send(userId, "🟢 فایل HTML مینی‌اپ جایگزین شد. نسخه جدید از مسیر /studio بارگذاری می‌شود.");
      } catch (error) {
        await this.send(userId, "🔴 ذخیره فایل HTML ناموفق بود: " + (error instanceof Error ? error.message : "خطای نامشخص"));
      }
      return;
    }

    if (message.chat_shared) {
      const shared = message.chat_shared;
      if (userId !== OWNER_ID) {
        await telegram(this.env.BOT_TOKEN, "sendMessage", { chat_id: userId, text: "⛔ انتخاب کانال فقط برای مالک بات فعال است." });
        return;
      }
      if (shared.request_id !== 73117) {
        await telegram(this.env.BOT_TOKEN, "sendMessage", { chat_id: userId, text: "این انتخابگر کانال منقضی یا نامعتبر است. دوباره /choosechannel را بزن." });
        return;
      }
      try {
        const me = await telegram<{ id: number }>(this.env.BOT_TOKEN, "getMe", {});
        const member = await telegram<{ status: string; can_post_messages?: boolean }>(this.env.BOT_TOKEN, "getChatMember", { chat_id: shared.chat_id, user_id: me.id });
        if ((member.status !== "administrator" && member.status !== "creator") || (member.status === "administrator" && member.can_post_messages === false)) {
          await telegram(this.env.BOT_TOKEN, "sendMessage", { chat_id: userId, text: "🔴 کانال دریافت شد، اما بات مدیر نیست یا مجوز ارسال پست ندارد. دسترسی‌ها را اصلاح کن و دوباره /choosechannel را بزن." });
          return;
        }
        const access = this.env.ACCESS.get(this.env.ACCESS.idFromName("global"));
        const saved = await access.fetch("https://access.internal/config", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ actorId: userId, patch: { channel: String(shared.chat_id), channel_title: shared.title ?? shared.username ?? String(shared.chat_id) } }) });
        if (!saved.ok) throw new Error("Could not save channel configuration");
        await this.storage.delete("editorState");
        await this.storage.delete("postFlow");
        await telegram(this.env.BOT_TOKEN, "sendMessage", { chat_id: userId, text: "🟢 کانال با موفقیت ذخیره و تأیید شد: " + (shared.title ?? shared.username ?? shared.chat_id) + "\n\nحالا /post را بزن تا پست جدید بسازی. سایر دستورها هم فعال هستند." , reply_markup: { remove_keyboard: true } });
      } catch (error) {
        const reason = error instanceof Error ? error.message : "unknown";
        await telegram(this.env.BOT_TOKEN, "sendMessage", { chat_id: userId, text: "🔴 ذخیره یا بررسی کانال انجام نشد. بات را مدیر کانال کن و مجوز ارسال پست بده؛ سپس دوباره تلاش کن.\nجزئیات: " + reason, reply_markup: { remove_keyboard: true } });
      }
      return;
    }
    const rawText = message.text ?? "";
    let text = rawText.trim();
    let command = text.startsWith("/") ? cleanCommand(text) : "";
    // Route reply-keyboard taps before any pending editor or wizard can
    // consume the label as ordinary text. Telegram sends button labels as text.
    if (text && !command) {
      const aliases: Record<string, string[]> = {
        newpack: ["ساخت پک ایموجی", "ساخت پک جدید", "ساخت پک", "پک جدید"],
        getpack: ["دانلود پک", "دریافت پک", "دریافت پک به فایل tgs"],
        mergepack: ["ادغام پک", "ادغام پک منبع"],
        convertpack: ["تبدیل پک ایموجی به استیکر", "تبدیل پک به استیکر"],
        getsticker: ["دریافت فایل tgs", "دریافت tgs از استیکر"],
        analyzetgs: ["تحلیل فایل tgs", "بررسی فایل tgs"],
        mypacks: ["پک های من", "پک‌های من"],
        stats: ["آمار من", "آمار"],
        status: ["وضعیت عملیات", "وضعیت"],
        done: ["پایان ساخت پک", "پایان دریافت فایل ها", "اتمام ساخت"],
        cancel: ["لغو عملیات", "لغو"],
        help: ["راهنما"],
        setup: ["راه‌اندازی بات", "اتصال وبهوک", "تنظیم وبهوک"],
        editor: ["ویرایش بات", "ویرایشگر بات", "پنل ویرایش"],
        post: ["ساخت پست کانال", "پست کانال", "ارسال پست"],
        choosechannel: ["انتخاب کانال", "اتصال کانال"],
        admins: ["مدیریت مدیران", "مدیران بات"],
        users: ["کاربران مجاز", "فهرست کاربران"],
        texts: ["فهرست متن ها", "فهرست متن‌ها", "ویرایش متن‌ها"],
        studio: ["باز کردن مینی اپ", "مینی اپ", "استودیو ایموجی"],
        tosticker: ["تبدیل ایموجی به استیکر", "تبدیل یک ایموجی", "ایموجی به استیکر"],
        png2svg: ["تبدیل png به svg", "پی ان جی به اس وی جی", "بردارسازی تصویر"],
      };
      try {
        const menuAccess = this.env.ACCESS.get(this.env.ACCESS.idFromName("global"));
        const menuResponse = await menuAccess.fetch("https://access.internal/config");
        const menuData = await menuResponse.json() as { config?: Record<string, unknown> };
        const incoming = normalizeMenuLabel(text);
        for (const [key, labels] of Object.entries(aliases)) {
          const configured = menuData.config?.["menu_text_" + key];
          const candidates = [
            "/" + key,
            ...(typeof configured === "string" ? [configured] : []),
            ...labels,
          ].map(normalizeMenuLabel).filter(Boolean);
          if (candidates.includes(incoming)) {
            command = "/" + key;
            text = command;
            await this.storage.delete("editorState");
            await this.storage.delete("postFlow");
            break;
          }
        }
      } catch {
        const incoming = normalizeMenuLabel(text);
        for (const [key, labels] of Object.entries(aliases)) {
          if (labels.some((label) => normalizeMenuLabel(label) === incoming)) {
            command = "/" + key;
            text = command;
            await this.storage.delete("editorState");
            await this.storage.delete("postFlow");
            break;
          }
        }
      }
    }
    const pendingAdminAction = await this.storage.get<string>("pendingAdminAction");
    if (pendingAdminAction && text && !command) {
      await this.storage.delete("pendingAdminAction");
      command = pendingAdminAction === "add" ? "/promote" : "/demote";
      text = command + " " + text;
    }
    const pendingTosticker = await this.storage.get<boolean>("pendingTosticker");
    if (pendingTosticker && !command && (message.entities ?? []).some((entity) => entity.type === "custom_emoji")) command = "/tosticker";
    const pendingInput = await this.storage.get<{ kind: "getpack" | "mergepack" | "convertpack" }>("pendingInput");
    if (pendingInput && text && !command) {
      await this.storage.delete("pendingInput");
      command = "/" + pendingInput.kind;
      text = command + " " + text;
    } else if (pendingInput && command && command !== "/" + pendingInput.kind) {
      await this.storage.delete("pendingInput");
    }
    if (userId === OWNER_ID && command === "/editor") { await this.storage.delete("editorState"); await this.sendInlineMessage(userId,"🧩 ویرایشگر حرفه‌ای\nنسخه فعلی هر بخش را می‌بینی و فقط همان قسمت را تغییر می‌دهی.",[[{key:"editor_home_messages",text:"💬 پیام‌های بات",callback_data:"editor:messages"}],[{key:"editor_home_menus",text:"⌨️ کیبورد معمولی",callback_data:"editor:menus"}],[{key:"editor_home_inline",text:"🔘 دکمه‌های Inline",callback_data:"editor:inline"}],[{key:"editor_home_post",text:"📣 پیش‌نویس پست کانال",callback_data:"editor:post"}]]); return; }
    const editorState = await this.storage.get<{target:string;field:string}>("editorState");
    const postFlow = userId === OWNER_ID ? await this.storage.get<{step:string;text:string;entities?:Array<{type:string;offset:number;length:number;custom_emoji_id?:string}>;buttons:Array<{text:string;url:string;icon_custom_emoji_id?:string;style?:string;fallbackEmoji?:string}>;style?:string;label?:string;emojiId?:string;emojiFallback?:string}>("postFlow") : undefined;
    if (userId === OWNER_ID && postFlow && text && !command) {
      const customEntities = (message.entities ?? []).filter((entity) => entity.type === "custom_emoji" && entity.custom_emoji_id).map((entity) => ({type:"custom_emoji",offset:entity.offset,length:entity.length,custom_emoji_id:entity.custom_emoji_id}));
      if (postFlow.step === "text") {
        if (rawText.length > 3900) { await this.send(userId,"متن پست حداکثر ۳۹۰۰ کاراکتر باشد. دوباره بفرست."); return; }
        postFlow.text = rawText;
        postFlow.entities = customEntities;
        postFlow.step = "button_color";
        await this.storage.put("postFlow",postFlow);
        await this.sendInlineMessage(userId,"🟢 مرحله ۱ از ۴ — متن پست ذخیره شد.\n\nمرحله ۲ از ۴ — رنگ دکمه را انتخاب کن:",[[{key:"post_color_none",text:"بدون رنگ",callback_data:"postflow:color:none"}],[{key:"post_color_primary",text:"آبی",callback_data:"postflow:color:primary"},{key:"post_color_success",text:"سبز",callback_data:"postflow:color:success"},{key:"post_color_danger",text:"قرمز",callback_data:"postflow:color:danger"}]]);
        return;
      }
      if (postFlow.step === "button_label") {
        const emoji = customEntities[0];
        let label = rawText;
        for (const entity of [...customEntities].sort((a,b) => b.offset - a.offset)) {
          label = label.slice(0, entity.offset) + label.slice(entity.offset + entity.length);
        }
        if (!label.trim() || label.length > 64) { await this.send(userId,"عنوان دکمه باید بین ۱ تا ۶۴ کاراکتر باشد. دوباره بفرست."); return; }
        postFlow.label = label.trim();
        postFlow.emojiId = emoji?.custom_emoji_id;
        postFlow.emojiFallback = emoji ? rawText.slice(emoji.offset, emoji.offset + emoji.length) : "";
        postFlow.step = "button_url";
        await this.storage.put("postFlow",postFlow);
        await this.send(userId,"مرحله ۴ از ۴ — لینک دکمه را بفرست. لینک باید با https:// شروع شود.");
        return;
      }
      if (postFlow.step === "button_url") {
        if (!/^https:\/\/\S+$/i.test(text) || text.length > 2048) { await this.send(userId,"لینک معتبر نیست. یک لینک کامل با https:// بفرست."); return; }
        if (postFlow.buttons.length >= 8) { await this.send(userId,"حداکثر ۸ دکمه می‌توانی بسازی."); return; }
        postFlow.buttons.push({text:postFlow.label ?? "لینک",url:text,...(postFlow.emojiId ? {icon_custom_emoji_id:postFlow.emojiId} : {}),...(postFlow.emojiFallback ? {fallbackEmoji:postFlow.emojiFallback} : {}),...(postFlow.style ? {style:postFlow.style} : {})});
        postFlow.step = "after_button";
        await this.storage.put("postFlow",postFlow);
        await this.sendInlineMessage(userId,"🟢 دکمه ذخیره شد. دکمه دیگری هم می‌خواهی؟",[[{key:"post_add_button",text:"➕ افزودن دکمه دیگر",callback_data:"postflow:add"}],[{key:"post_done",text:"✅ پایان و ذخیره پست",callback_data:"postflow:done"}]]);
        return;
      }
    }
    if (userId === OWNER_ID && editorState && text && !command) {
      const customEntities = (message.entities ?? []).filter((entity) => entity.type === "custom_emoji" && entity.custom_emoji_id).map((entity) => ({ type: "custom_emoji", offset: entity.offset, length: entity.length, custom_emoji_id: entity.custom_emoji_id }));
      if (editorState.field === "post_text") {
        const draft = await this.storage.get<{text:string;entities?:Array<{type:string;offset:number;length:number;custom_emoji_id?:string}>;buttons:Array<{text:string;url:string;icon_custom_emoji_id?:string;style?:string;fallbackEmoji?:string}>}>("channelDraft");
        if (!draft) { await this.storage.delete("editorState"); await this.send(userId,"پیش‌نویسی وجود ندارد؛ اول /post را بساز."); return; }
        const marker = "\n---BUTTONS---\n";
        const markerIndex = rawText.indexOf(marker);
        const postText = (markerIndex >= 0 ? rawText.slice(0, markerIndex) : rawText).slice(0,3900);
        const buttonSection = markerIndex >= 0 ? rawText.slice(markerIndex + marker.length) : "";
        const nextButtons: Array<{text:string;url:string;icon_custom_emoji_id?:string;style?:string}> = [];
        if (buttonSection.trim()) {
          let cursor = markerIndex + marker.length;
          for (const line of buttonSection.split("\n")) {
            const match = /^(.*?)\s*\|\s*(https:\/\/\S+)\s*$/.exec(line);
            if (match && nextButtons.length < 8) {
              const labelStart = cursor;
              const labelEnd = cursor + match[1].length;
              const emojiEntity = customEntities.find((entity) => entity.offset >= labelStart && entity.offset < labelEnd);
              let label = match[1].trim();
              if (emojiEntity) {
                const localStart = emojiEntity.offset - labelStart;
                label = (match[1].slice(0, localStart) + match[1].slice(localStart + emojiEntity.length)).trim();
              }
              if (label && label.length <= 64) nextButtons.push({text:label,url:match[2],...(emojiEntity?.custom_emoji_id ? {icon_custom_emoji_id:emojiEntity.custom_emoji_id,fallbackEmoji:rawText.slice(emojiEntity.offset, emojiEntity.offset + emojiEntity.length)} : {})});
            }
            cursor += line.length + 1;
          }
        }
        draft.text = postText;
        draft.entities = customEntities.filter((entity) => entity.offset < postText.length && entity.offset + entity.length <= postText.length);
        if (markerIndex >= 0) draft.buttons = nextButtons;
        await this.storage.put("channelDraft",draft);
      } else {
        const menu = editorState.field.startsWith("menu_"); const key = editorState.target; const patch:Record<string,unknown>={};
        if (editorState.field === "message_text") { patch["text_"+key] = rawText.slice(0,3500); patch["entities_"+key] = customEntities; }
        if (editorState.field === "inline_text") {
          let label = rawText;
          for (const entity of [...customEntities].sort((a,b) => b.offset - a.offset)) label = label.slice(0, entity.offset) + label.slice(entity.offset + entity.length);
          patch["inline_text_" + key] = label.trim().slice(0,64);
          if (customEntities[0]) {
            patch["inline_emoji_" + key] = customEntities[0].custom_emoji_id;
            patch["inline_emoji_fallback_" + key] = rawText.slice(customEntities[0].offset, customEntities[0].offset + customEntities[0].length);
          }
        }
        if (editorState.field === "inline_style") {
          const selectedStyle = rawText.trim();
          if (!["primary","success","danger","none"].includes(selectedStyle)) { await this.send(userId,"رنگ معتبر نیست؛ primary یا success یا danger یا none را بفرست."); return; }
          patch["inline_style_" + key] = selectedStyle === "none" ? "" : selectedStyle;
        }
        if (editorState.field === "menu_label") {
          // A premium emoji used as the button icon must not also remain as
          // its ordinary Unicode fallback inside the button label.
          let menuLabel = rawText;
          for (const entity of [...customEntities].sort((a,b) => b.offset - a.offset)) {
            menuLabel = menuLabel.slice(0, entity.offset) + menuLabel.slice(entity.offset + entity.length);
          }
          menuLabel = menuLabel.trim();
          patch["menu_text_"+key] = menuLabel.slice(0,64);
          if (customEntities[0]) { patch["emoji_menu_"+key] = customEntities[0].custom_emoji_id; patch["emoji_menu_fallback_"+key] = rawText.slice(customEntities[0].offset, customEntities[0].offset + customEntities[0].length); }
        }
        if (editorState.field === "menu_style") { if (!["primary","success","danger"].includes(text)) { await this.send(userId,"رنگ معتبر نیست؛ primary یا success یا danger را بفرست."); return; } patch["menu_style_"+key] = text; }
        if (Object.keys(patch).length) { const access=this.env.ACCESS.get(this.env.ACCESS.idFromName("global")); await access.fetch("https://access.internal/config",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({actorId:userId,patch})}); }
      }
      await this.storage.delete("editorState"); await this.send(userId,"🟢 متن و ایموجی‌های سفارشی با هم ذخیره شدند."); return;
    }

    if (command === "/promote" || command === "/demote") {
      if (userId !== OWNER_ID) { await this.send(userId, "⛔ فقط مالک می‌تواند مدیر اضافه یا حذف کند."); return; }
      const targetId = Number(text.split(/\s+/)[1]);
      if (!Number.isSafeInteger(targetId) || targetId <= 0) { await this.send(userId, "فرمت: /promote 123456789 یا /demote 123456789"); return; }
      const access = this.env.ACCESS.get(this.env.ACCESS.idFromName("global"));
      const response = await access.fetch("https://access.internal/" + command.slice(1), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ actorId: userId, userId: targetId }),
      });
      const result = await response.json() as { ok?: boolean; error?: string };
      await this.send(userId, result.ok
        ? (command === "/promote" ? "🟢 کاربر " + targetId + " مدیر شد و دسترسی بات و Mini App گرفت." : "🟡 دسترسی مدیریتی " + targetId + " برداشته شد.")
        : (result.error ?? "عملیات انجام نشد."));
      return;
    }

    if (command === "/admins") {
      if (userId !== OWNER_ID) { await this.send(userId, "⛔ فقط مالک بات."); return; }
      const access = this.env.ACCESS.get(this.env.ACCESS.idFromName("global"));
      const response = await access.fetch("https://access.internal/admins");
      const result = await response.json() as { admins: number[] };
      const adminsText = result.admins.length
        ? "🛡 مدیران Emoji World\n\n" + result.admins.map((id) => "• " + id).join("\n")
        : "هنوز مدیری اضافه نشده است.";
      await this.sendInlineMessage(userId,adminsText,[[{key:"admin_add",text:"➕ افزودن مدیر",callback_data:"adminflow:add"},{key:"admin_remove",text:"➖ حذف مدیر",callback_data:"adminflow:remove"}],[{key:"admin_home",text:"↩️ منوی اصلی",callback_data:"editor:home"}]]);
      return;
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
      const access = this.env.ACCESS.get(this.env.ACCESS.idFromName("global"));
      const response = await access.fetch("https://access.internal/config");
      const data = await response.json() as { config?: Record<string, unknown> };
      const config = data.config ?? {};
      const messageKeys: Array<[string,string]> = [["welcome","خوش‌آمدگویی"],["ask_title","درخواست عنوان پک"],["invalid_title","عنوان نامعتبر"],["collecting","راهنمای دریافت فایل"],["idle_prompt","پیام حالت عادی"]];
      const menuKeys: Array<[string,string]> = [["newpack","ساخت پک"],["getpack","دانلود پک"],["mergepack","ادغام پک"],["getsticker","دریافت TGS"],["analyzetgs","تحلیل TGS"],["convertpack","تبدیل پک"],["mypacks","پک‌های من"],["stats","آمار"],["status","وضعیت"],["done","پایان ساخت"],["cancel","لغو"],["help","راهنما"]];
      const lines = ["✍️ فهرست موارد قابل ویرایش","","💬 پیام‌ها:"];
      for (const [key,label] of messageKeys) lines.push("• " + label + " — " + (typeof config["text_" + key] === "string" ? "سفارشی" : "پیش‌فرض") + " (" + key + ")");
      const savedTextKeys = Object.keys(config).filter((key) => key.startsWith("text_")).map((key) => key.slice(5)).filter((key) => !messageKeys.some(([known]) => known === key)).sort();
      if (savedTextKeys.length) {
        lines.push("", "🧰 متن‌های سفارشی دیگر:");
        for (const key of savedTextKeys) lines.push("• " + key + " — /edittext " + key);
      }
      lines.push("", "⌨️ دکمه‌های منو:");
      for (const [key,label] of menuKeys) lines.push("• " + label + " — " + (typeof config["menu_text_" + key] === "string" ? "سفارشی" : "پیش‌فرض") + " (" + key + ")");
      lines.push("", "برای ویرایش پیام‌ها، کیبورد معمولی و دکمه‌های Inline از /editor استفاده کن. هر بخش متن و ایموجی خودش را نگه می‌دارد.");
      await this.send(userId, lines.join("\n"));
      return;
    }

    if (command === "/edittext") {
      if (userId !== OWNER_ID) { await this.send(userId, "⛔ فقط مالک بات."); return; }
      const key = text.split(/\\s+/)[1]?.trim() ?? "";
      if (!/^[a-z0-9_]{2,48}$/.test(key)) {
        await this.send(userId, "فرمت: /edittext KEY\nبرای دیدن کلیدهای ذخیره‌شده /texts را بزن.");
        return;
      }
      const access = this.env.ACCESS.get(this.env.ACCESS.idFromName("global"));
      const response = await access.fetch("https://access.internal/config");
      const data = await response.json() as { config?: Record<string, unknown> };
      const current = data.config?.["text_" + key];
      if (typeof current !== "string") {
        await this.send(userId, "🔴 کلید متنی «" + key + "» پیدا نشد. ابتدا /texts را بررسی کن.");
        return;
      }
      await this.storage.put("editorState", { target: key, field: "message_text" });
      await this.send(userId, "نسخه فعلی «" + key + "»:\n\n" + current + "\n\nمتن جدید را بفرست. ایموجی‌های سفارشی را مستقیم داخل پیام قرار بده تا همراه متن ذخیره شوند.");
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
      if (!key || !/^[a-z0-9_]{2,32}$/.test(key) || !content || content.length > 3500 || (emojiId && !/^\d{5,30}$/.test(emojiId))) {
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
      if (!key || !["newpack", "getpack", "mergepack", "getsticker", "analyzetgs", "convertpack", "mypacks", "stats", "status", "done", "cancel", "help"].includes(key) || !label || label.length > 64 || (emojiId && !/^\d{5,30}$/.test(emojiId)) || (style && !["primary", "success", "danger"].includes(style))) {
        await this.send(userId, "فرمت یکپارچه: /editmenu menu_key | عنوان دکمه | CUSTOM_EMOJI_ID اختیاری | primary/success/danger اختیاری");
        return;
      }
      const access = this.env.ACCESS.get(this.env.ACCESS.idFromName("global"));
      await access.fetch("https://access.internal/config", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ actorId: userId, patch: { ["menu_text_" + key]: label, ["emoji_menu_" + key]: emojiId || "", ["menu_style_" + key]: style || (key === "cancel" ? "danger" : "primary") } }) });
      await this.send(userId, "🟢 متن، ایموجی و رنگ دکمه «" + key + "» با هم ذخیره شدند.");
      return;
    }

    if (command === "/choosechannel") {
      if (userId !== OWNER_ID) { await this.send(userId, "⛔ فقط مالک بات."); return; }
      // Start channel selection from a clean state so an unfinished editor or
      // post wizard cannot consume the next reply-keyboard message.
      await this.storage.delete("editorState");
      await this.storage.delete("postFlow");
      await telegram(this.env.BOT_TOKEN, "sendMessage", {
        chat_id: userId,
        text: "📣 انتخاب کانال\n\nدکمه زیر را بزن و کانال را انتخاب کن. بات باید در کانال مدیر و دارای مجوز ارسال پست باشد.\nاگر انتخابگر تلگرام در دسترس نبود، از /channel @ChannelUsername استفاده کن.",
        reply_markup: { keyboard: [[{ text: "📣 انتخاب کانال", request_chat: {
          request_id: 73117,
          chat_is_channel: true,
          // Telegram requires the user's rights to cover the rights requested
          // for the bot. Send complete rights objects to avoid a rejected
          // sendMessage call that would make /choosechannel appear unresponsive.
          user_administrator_rights: {
            is_anonymous: false,
            can_manage_chat: true,
            can_delete_messages: false,
            can_manage_video_chats: false,
            can_restrict_members: false,
            can_promote_members: false,
            can_change_info: false,
            can_invite_users: false,
            can_post_stories: false,
            can_edit_stories: false,
            can_delete_stories: false,
            can_post_messages: true,
            can_edit_messages: false,
            can_pin_messages: false,
            can_manage_topics: false,
            can_post_polls: false,
            can_manage_direct_messages: false
          },
          bot_administrator_rights: {
            is_anonymous: false,
            can_manage_chat: true,
            can_delete_messages: false,
            can_manage_video_chats: false,
            can_restrict_members: false,
            can_promote_members: false,
            can_change_info: false,
            can_invite_users: false,
            can_post_stories: false,
            can_edit_stories: false,
            can_delete_stories: false,
            can_post_messages: true,
            can_edit_messages: false,
            can_pin_messages: false,
            can_manage_topics: false,
            can_post_polls: false,
            can_manage_direct_messages: false
          },
          bot_is_member: false,
          request_title: true,
          request_username: true
        } }]], resize_keyboard: true, one_time_keyboard: true },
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
      const saved = await access.fetch("https://access.internal/config", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ actorId: userId, patch: { channel, channel_title: channel } }) });
      if (!saved.ok) { await this.send(userId, "🔴 ذخیره تنظیمات کانال انجام نشد. دوباره تلاش کن."); return; }
      await this.storage.delete("postFlow");
      await this.send(userId, "🟢 کانال تأیید و ذخیره شد: " + channel);
      return;
    }

    if (command === "/post") {
      if (userId !== OWNER_ID) { await this.send(userId, "⛔ فقط مالک بات."); return; }
      await this.storage.delete("editorState");
      await this.storage.put("postFlow",{step:"text",text:"",entities:[],buttons:[]});
      await this.send(userId,"مرحله ۱ از ۴ — متن پست را بفرست. می‌توانی ایموجی‌های پریمیوم را مستقیم داخل متن قرار بدهی؛ در پست کانال، تلگرام فقط نسخه معمولی ایموجی را از طریق Bot API پشتیبانی می‌کند.");
      return;
    }

    if (command === "/button") {
      if (userId !== OWNER_ID) { await this.send(userId, "⛔ فقط مالک بات."); return; }
      const parts = text.slice(text.indexOf(" ") + 1).split("|").map((part) => part.trim());
      let label = parts[0] ?? "";
      const link = parts[1] ?? "";
      let emojiId = parts[2] ?? "";
      let fallbackEmoji = "";
      const styleValue = parts[3] ?? "";
      const style = styleValue || undefined;
      const labelStart = rawText.indexOf(parts[0], rawText.indexOf(" ") + 1);
      const labelEntities = (message.entities ?? []).filter((entity) =>
        entity.type === "custom_emoji" && entity.custom_emoji_id &&
        entity.offset >= labelStart && entity.offset + entity.length <= labelStart + parts[0].length
      );
      for (const entity of [...labelEntities].sort((a,b) => b.offset - a.offset)) {
        const offset = entity.offset - labelStart;
        label = label.slice(0, offset) + label.slice(offset + entity.length);
      }
      label = label.trim();
      emojiId = emojiId || labelEntities[0]?.custom_emoji_id || "";
      if (labelEntities[0]) fallbackEmoji = rawText.slice(labelEntities[0].offset, labelEntities[0].offset + labelEntities[0].length);
      const draft = await this.storage.get<{ text: string; entities?: Array<{ type: string; offset: number; length: number; custom_emoji_id?: string }>; buttons: Array<{ text: string; url: string; icon_custom_emoji_id?: string; style?: string; fallbackEmoji?: string }> }>("channelDraft");
      if (!draft || draft.buttons.length >= 8 || parts.length < 2 || !label || label.length > 64 || !link || !/^https:\/\//i.test(link) || link.length > 2048 ||
          (emojiId && !/^\d{5,30}$/.test(emojiId)) ||
          (style && !["primary", "success", "danger"].includes(style))) {
        await this.send(userId, "فرمت: /button عنوان (ایموجی پریمیوم هم قابل استفاده است) | https://example.com | CUSTOM_EMOJI_ID اختیاری | primary/success/danger اختیاری");
        return;
      }
      draft.buttons.push({ text: label, url: link, ...(emojiId ? { icon_custom_emoji_id: emojiId } : {}), ...(fallbackEmoji ? { fallbackEmoji } : {}), ...(style ? { style } : {}) });
      await this.storage.put("channelDraft", draft);
      await this.send(userId, "🟢 دکمه اضافه شد. تعداد دکمه‌ها: " + draft.buttons.length + "\nبرای انتشار /publish را بزن.");
      return;
    }

    if (command === "/draft") {
      if (userId !== OWNER_ID) { await this.send(userId, "⛔ فقط مالک بات."); return; }
      const draft = await this.storage.get<{ text: string; entities?: Array<{ type: string; offset: number; length: number; custom_emoji_id?: string }>; buttons: Array<{ text: string; url: string }> }>("channelDraft");
      const access = this.env.ACCESS.get(this.env.ACCESS.idFromName("global"));
      const response = await access.fetch("https://access.internal/config");
      const { config } = await response.json() as { config: Record<string, unknown> };
      const channel = typeof config.channel_title === "string" ? config.channel_title : (typeof config.channel === "string" ? config.channel : "انتخاب نشده");
      if (!draft) { await this.send(userId, "📋 وضعیت انتشار\nکانال: " + channel + "\nپیش‌نویس فعالی وجود ندارد.\nبرای ساخت: /post"); return; }
      await this.send(userId, "📋 وضعیت انتشار\nکانال: " + channel + "\nمتن: " + draft.text.length + " کاراکتر\nدکمه‌ها: " + draft.buttons.length + "/8\nبرای مشاهده: /preview");
      return;
    }

    if (command === "/preview") {
      if (userId !== OWNER_ID) { await this.send(userId, "⛔ فقط مالک بات."); return; }
      const draft = await this.storage.get<{ text: string; entities?: Array<{ type: string; offset: number; length: number; custom_emoji_id?: string }>; buttons: Array<{ text: string; url: string; icon_custom_emoji_id?: string; style?: string; fallbackEmoji?: string }> }>("channelDraft");
      if (!draft) { await this.send(userId, "پیش‌نویسی وجود ندارد. ابتدا /post را بفرست."); return; }
      const previewPrefix = "🔎 پیش‌نمایش پست کانال\n(تلگرام در پست کانال، ایموجی سفارشی را از طریق Bot API پشتیبانی نمی‌کند.)\n\n";
      const previewText = previewPrefix + draft.text;
      const previewEntities = (draft.entities ?? [])
        .filter((entity) => entity.type === "custom_emoji" && Number.isInteger(entity.offset) && Number.isInteger(entity.length) && entity.offset >= 0 && entity.length > 0 && entity.offset + entity.length <= draft.text.length && !!entity.custom_emoji_id)
        .map((entity) => ({ ...entity, offset: entity.offset + previewPrefix.length }));
      const previewKeyboard = draft.buttons.length ? (await this.buildInlineKeyboard(draft.buttons.map((button,index) => [{
        key:"post_draft_button_" + index,
        text:button.text,
        fallbackText:(button.fallbackEmoji ?? "") + button.text,
        url:button.url,
        icon_custom_emoji_id:button.icon_custom_emoji_id,
        style:button.style,
      }]))).primary : undefined;
      try {
        await telegram(this.env.BOT_TOKEN, "sendMessage", {
          chat_id: userId,
          text: previewText,
          ...(previewEntities.length ? { entities: previewEntities } : {}),
          ...(previewKeyboard ? { reply_markup: previewKeyboard } : {}),
        });
      } catch (previewError) {
        // A stale/unsupported custom emoji ID must never make /preview look frozen.
        // Retry with ordinary Unicode text and buttons, which are safe in private chats.
        await this.send(userId, "🔎 پیش‌نمایش پست کانال\n(نسخه ساده؛ یک ایموجی سفارشی در پیش‌نمایش قابل نمایش نبود.)\n\n" + draft.text);
        if (draft.buttons.length) {
          await telegram(this.env.BOT_TOKEN, "sendMessage", {
            chat_id: userId,
            text: "دکمه‌های پیش‌نمایش:",
            reply_markup: (await this.buildInlineKeyboard(draft.buttons.map((button,index) => [{key:"post_draft_button_" + index,text:button.text,fallbackText:(button.fallbackEmoji ?? "") + button.text,url:button.url,style:button.style}]))).fallback,
          }).catch(() => undefined);
        }
      }
      return;
    }

    if (command === "/clearbuttons") {
      if (userId !== OWNER_ID) { await this.send(userId, "⛔ فقط مالک بات."); return; }
      const draft = await this.storage.get<{ text: string; entities?: Array<{ type: string; offset: number; length: number; custom_emoji_id?: string }>; buttons: Array<{ text: string; url: string }> }>("channelDraft");
      if (!draft) { await this.send(userId, "پیش‌نویسی وجود ندارد."); return; }
      draft.buttons = [];
      await this.storage.put("channelDraft", draft);
      await this.send(userId, "🟢 همه دکمه‌های پیش‌نویس پاک شدند.");
      return;
    }

    if (command === "/publish") {
      if (userId !== OWNER_ID) { await this.send(userId, "⛔ فقط مالک بات."); return; }
      const draft = await this.storage.get<{ text: string; entities?: Array<{ type: string; offset: number; length: number; custom_emoji_id?: string }>; buttons: Array<{ text: string; url: string; icon_custom_emoji_id?: string; style?: string; fallbackEmoji?: string }> }>("channelDraft");
      const access = this.env.ACCESS.get(this.env.ACCESS.idFromName("global"));
      const response = await access.fetch("https://access.internal/config");
      const { config } = await response.json() as { config: Record<string, unknown> };
      const channel = config.channel;
      if (!draft || typeof channel !== "string") {
        await this.send(userId, "اول کانال را با /choosechannel انتخاب کن و سپس با /post پیش‌نویس بساز.");
        return;
      }
      // Try to preserve custom emoji entities in channel text. If Telegram rejects
      // a stale or unsupported custom emoji ID, retry once with plain text.
      const fallbackKeyboard = draft.buttons.length ? (await this.buildInlineKeyboard(draft.buttons.map((button,index) => [{
        key:"post_draft_button_" + index,
        text:button.text,
        fallbackText:(button.fallbackEmoji ?? "") + button.text,
        url:button.url,
        style:button.style,
      }]))).fallback : undefined;
      try {
        const validEntities = (draft.entities ?? []).filter((entity) => entity.type === "custom_emoji" && Number.isInteger(entity.offset) && Number.isInteger(entity.length) && entity.offset >= 0 && entity.length > 0 && entity.offset + entity.length <= draft.text.length && !!entity.custom_emoji_id);
        let usedCustomEmoji = false;
        try {
          await telegram(this.env.BOT_TOKEN, "sendMessage", {
            chat_id: channel, text: draft.text, disable_web_page_preview: false,
            ...(validEntities.length ? { entities: validEntities } : {}),
            ...(fallbackKeyboard ? { reply_markup: fallbackKeyboard } : {}),
          });
          usedCustomEmoji = validEntities.length > 0;
        } catch {
          await telegram(this.env.BOT_TOKEN, "sendMessage", {
            chat_id: channel, text: draft.text, disable_web_page_preview: false,
            ...(fallbackKeyboard ? { reply_markup: fallbackKeyboard } : {}),
          });
        }
        await this.storage.delete("channelDraft");
        await this.send(userId, usedCustomEmoji ? "🟢 پست منتشر شد؛ ایموجی‌های سفارشی متن نیز ارسال شدند." : "🟢 پست منتشر شد.");
      } catch (error) {
        await this.send(userId, "🔴 انتشار ناموفق بود. بات باید در کانال مدیر و مجوز ارسال پست داشته باشد. خطا: " + (error instanceof Error ? error.message : "unknown"));
      }
      return;
    }

    if (command === "/admin") {
      if (userId !== OWNER_ID) { await this.send(userId, "⛔ فقط مالک بات."); return; }
      const adminText = [
        "⚙️ مرکز مدیریت Emoji World",
        "",
        "👥 دسترسی کاربران و مدیران",
        "/allow USER_ID — فعال‌کردن دسترسی یک کاربر",
        "/deny USER_ID — لغو دسترسی یک کاربر",
        "/users — نمایش فهرست کاربران مجاز",
        "/promote USER_ID — افزودن مدیر Mini App (فقط مالک)",
        "/demote USER_ID — حذف مدیر Mini App (فقط مالک)",
        "/admins — نمایش مدیران (فقط مالک)",
        "/studio — بازکردن Mini App برای مدیران",
        "",
        "🧩 ویرایشگر حرفه‌ای",
        "/editor — بازکردن پنل تعاملی و انتخاب بخش موردنظر:",
        "/setstudiohtml — جایگزینی فایل HTML مینی‌اپ مدیران",
        "/texts — فهرست متن‌ها و کلیدهای سفارشی قابل ویرایش",
        "/edittext KEY — ویرایش متن و ایموجی سفارشی هر کلید ذخیره‌شده",
        "/tosticker — تبدیل یک ایموجی سفارشی متحرک به استیکر معمولی؛ ایموجی را در همان پیام قرار بده.",
        "/convertpack — تبدیل یک پک ایموجی سفارشی به پک یا پک‌های استیکر معمولی.",
        "• پیام‌های بات: متن و ایموجی‌های سفارشی",
        "• دکمه‌های منوی اصلی: عنوان، ایموجی و رنگ",
        "• پیش‌نویس کانال: ویرایش متن و دکمه‌ها",
        "",
        "📣 انتشار پست کانال",
        "/choosechannel — انتخاب کانال از داخل تلگرام؛ بات باید مدیر و مجاز به ارسال پست باشد.",
        "/post — ساخت پست با راهنمای مرحله‌ای؛ متن، رنگ دکمه، عنوان و لینک.",
        "/draft — مشاهده وضعیت پیش‌نویس و کانال انتخاب‌شده",
        "/preview — دیدن پیش‌نمایش پست و دکمه‌ها",
        "/publish — انتشار پیش‌نویس در کانال",
        "",
        "ℹ️ نکته‌ها",
        "• برای هر پست حداکثر ۸ دکمه می‌توانی بسازی.",
        "• برای ایموجی دکمه در کانال، از ایموجی استاندارد استفاده می‌شود؛ آیکون ایموجی سفارشی تلگرام در دکمه‌های پست کانال توسط Bot API پشتیبانی نمی‌شود.",
        "• همه ابزارهای این بخش فقط در اختیار مالک بات هستند."
      ].join("\n");
      await this.sendInlineMessage(userId,adminText,[[{key:"admin_editor_open",text:"🧩 باز کردن ویرایشگر حرفه‌ای",callback_data:"editor:home"}]]);
      return;
    }


    if (command === "/setup") {
      if (userId !== OWNER_ID) { await this.send(userId, "⛔ راه‌اندازی فقط در اختیار مالک بات است."); return; }
      const access = this.env.ACCESS.get(this.env.ACCESS.idFromName("global"));
      const configResponse = await access.fetch("https://access.internal/config");
      const configData = await configResponse.json() as { config?: Record<string, unknown> };
      const origin = typeof configData.config?.worker_origin === "string" ? configData.config.worker_origin : "";
      if (!origin) {
        await this.send(userId, "🔴 آدرس Worker هنوز ثبت نشده. ابتدا آدرس Worker را در مرورگر باز کن و مسیر /setup را اجرا کن؛ بعد از اولین پیام موفق به بات، این دستور هم فعال می‌شود.");
        return;
      }
      try {
        const parsed = new URL(origin);
        if (parsed.protocol !== "https:") throw new Error("HTTPS required");
        await this.sendInlineMessage(userId, "⚙️ راه‌اندازی Emoji World\nاز این صفحه وبهوک بات را به همین Worker وصل یا دوباره تنظیم کن. مقدار WEBHOOK_SECRET را از Secrets در Cloudflare بردار؛ آن را داخل چت بات نفرست.", [[{ key: "setup_open_page", text: "🔐 باز کردن صفحه راه‌اندازی", url: parsed.origin + "/setup" }]]);
      } catch {
        await this.send(userId, "🔴 آدرس Worker ذخیره‌شده معتبر نیست. مسیر /setup را از دامنه اصلی Worker باز کن.");
      }
      return;
    }

    if (command === "/setstudiohtml") {
      if (!await isAuthorizedAdmin(this.env, userId)) { await this.send(userId, "⛔ فقط مدیران تأییدشده."); return; }
      await this.storage.put("awaitingStudioHtml", true);
      await this.send(userId, "فایل HTML مینی‌اپ را به‌صورت Document بفرست. فقط فایل HTML تا ۵۱۲ کیلوبایت پذیرفته می‌شود. فایل جدید جایگزین نسخه فعلی خواهد شد.");
      return;
    }

    if (command === "/studio") {
      if (!await isAuthorizedAdmin(this.env, userId)) { await this.send(userId, "⛔ مینی‌اپ فقط برای مدیران تأییدشده فعال است."); return; }
      const access = this.env.ACCESS.get(this.env.ACCESS.idFromName("global"));
      const configResponse = await access.fetch("https://access.internal/config");
      const configData = await configResponse.json() as { config?: Record<string, unknown> };
      const configuredOrigin = typeof configData.config?.worker_origin === "string" ? configData.config.worker_origin : "";
      const studioUrl = this.env.STUDIO_URL || (configuredOrigin ? configuredOrigin + "/studio" : "");
      if (!studioUrl) {
        await this.send(userId, "🔴 ابتدا وبهوک را از مسیر /setup متصل کن تا آدرس Worker ثبت شود.");
        return;
      }
      try {
        const parsed = new URL(studioUrl);
        if (parsed.protocol !== "https:") throw new Error("Studio URL must use HTTPS");
        await this.sendInlineMessage(userId,"🧩 Emoji World Studio\nایموجی را طراحی کن؛ سپس گزینه ارسال فایل TGS به بات را بزن تا فایل اصلی جداگانه همین‌جا برایت ارسال شود.",[[{key:"studio_open",text:"🎨 باز کردن Emoji World Studio",web_app:{url:parsed.toString()}}]]);
      } catch {
        await this.send(userId, "🔴 آدرس Studio معتبر نیست؛ فقط آدرس HTTPS قابل استفاده است.");
      }
      return;
    }

    if (command === "/mergepack") {
      const argument = text.slice(command.length).trim();
      const current = await this.storage.get<Session>("session");
      if (!current || current.state !== "collecting") {
        if (!current || current.state === "idle") {
          await this.storage.put("session",{state:"awaiting_title"} satisfies Session);
          await this.storage.put("pendingMergeAfterTitle",true);
          await this.sendInlineMessage(userId,"🔗 اول عنوان پک مقصد را انتخاب کن؛ بعد لینک پک منبع را می‌گیریم.",[[{key:"merge_cancel",text:"❌ لغو",callback_data:"userflow:cancel"}]]);
        } else {
          await this.send(userId,"اول عملیات فعلی را تمام یا لغو کن.");
        }
        return;
      }
      if (!argument) {
        await this.storage.put("pendingInput", { kind: "mergepack" });
        await this.send(userId, "🔗 لینک یا نام پک منبع را بفرست تا ایموجی‌های متحرکش به پک فعلی اضافه شوند.");
        return;
      }
      const packName = parseStickerSetName(argument);
      if (!packName) {
        await this.storage.put("pendingInput", { kind: "mergepack" });
        await this.send(userId, "🔴 لینک یا نام پک معتبر نیست. دوباره بفرست.");
        return;
      }
      try {
        const set = await telegram<TelegramStickerSet>(this.env.BOT_TOKEN, "getStickerSet", { name: packName });
        const incoming = (set.stickers ?? []).filter(item => isAnimatedTgsSticker(item));
        let added = 0;
        for (const item of incoming) {
          if (current.stickers.length >= 200) break;
          if (current.stickers.some(existing => existing.uniqueId === item.file_unique_id)) continue;
          current.stickers.push({
            fileId: item.file_id,
            uniqueId: item.file_unique_id,
            emoji: item.emoji || "😀",
            fileName: "merged-" + String(current.stickers.length + 1).padStart(3, "0") + ".tgs",
          });
          added += 1;
        }
        await this.storage.put("session", current);
        await this.send(userId, "🟢 پک به فهرست ساخت اضافه شد.\nمنبع: " + set.title + "\nاضافه‌شده: " + added + "\nمجموع: " + current.stickers.length + "/200\nبرای ساخت پک نهایی /done را بزن.");
      } catch (error) {
        await this.send(userId, "🔴 ادغام پک ناموفق بود. لینک را بررسی کن.\n" + (error instanceof Error ? error.message : "خطای نامشخص"));
      }
      return;
    }

    if (command === "/getsticker") {
      await this.storage.put("collectingCustomEmojiPack", true);
      await this.storage.put("pendingCustomEmojiIds", []);
      await this.send(userId, "🎞 ایموجی‌های سفارشی متحرکی را که می‌خواهی داخل یک پک باشند بفرست. می‌توانی چند ایموجی را در یک پیام یا چند پیام بفرستی. وقتی تمام شد، دکمه «پایان ساخت پک» را بزن؛ بعد نام پک را می‌پرسم.");
      return;
    }

    if (command === "/analyzetgs") {
      await this.storage.put("awaitingAnalysis", true);
      await this.send(userId, "🔎 حالا فایل .tgs را به‌صورت سند بفرست تا مشخصات فنی، ابعاد، زمان و لایه‌های آن را بررسی کنم.");
      return;
    }

    if (command === "/mypacks" || command === "/stats") {
      const history = await this.storage.get<Array<{ title: string; name: string; link: string; count: number; createdAt: string }>>("packHistory") ?? [];
      if (command === "/stats") {
        const totalFiles = history.reduce((sum, pack) => sum + pack.count, 0);
        await this.sendStatsWidget(userId, history.length, totalFiles);
      } else if (!history.length) {
        await this.send(userId, "هنوز پکی نساختی. برای شروع /newpack را بزن.");
      } else {
        const rows = history.slice(-10).reverse().map((pack, index) =>
          (index + 1) + ". " + pack.title + "\n" + pack.count + " ایموجی\n" + pack.link
        );
        await this.send(userId, "🗂 آخرین پک‌های ساخته‌شده\n\n" + rows.join("\n\n"));
      }
      return;
    }

    if (command === "/tosticker") {
      const ids = (message.entities ?? [])
        .filter((entity) => entity.type === "custom_emoji" && typeof entity.custom_emoji_id === "string")
        .map((entity) => entity.custom_emoji_id as string);
      if (ids.length !== 1) {
        await this.storage.put("pendingTosticker", true);
        await this.send(userId, "ایموجی سفارشی متحرکی را که می‌خواهی تبدیل شود در پیام بعدی بفرست. برای لغو، دکمه «لغو عملیات» را بزن.");
        return;
      }
      await this.storage.delete("pendingTosticker");
      try {
        const [source] = await telegram<Array<{ file_id:string; is_animated?:boolean; is_video?:boolean; emoji?:string }>>(
          this.env.BOT_TOKEN, "getCustomEmojiStickers", { custom_emoji_ids: ids },
        );
        if (!source || !isAnimatedTgsSticker(source)) {
          await this.send(userId, "این ایموجی از نوع TGS متحرک نیست؛ فعلاً تبدیل مستقیم فقط برای ایموجی‌های TGS پشتیبانی می‌شود.");
          return;
        }
        const file = await telegram<{file_path?:string}>(this.env.BOT_TOKEN, "getFile", { file_id: source.file_id });
        if (!file.file_path) throw new Error("Telegram مسیر فایل را برنگرداند.");
        const downloaded = await fetch("https://api.telegram.org/file/bot" + this.env.BOT_TOKEN + "/" + file.file_path);
        if (!downloaded.ok) throw new Error("دانلود فایل ایموجی ناموفق بود.");
        const bytes = await downloaded.arrayBuffer();
        const header = new Uint8Array(bytes.slice(0, 2));
        if (bytes.byteLength < 3 || bytes.byteLength > 64 * 1024 || header[0] !== 0x1f || header[1] !== 0x8b) {
          throw new Error("فایل ایموجی، TGS معتبر نیست یا از ۶۴ کیلوبایت بزرگ‌تر است.");
        }
        const form = new FormData();
        form.set("chat_id", String(userId));
        form.set("sticker", new File([bytes], "emoji.tgs", { type:"application/x-tgsticker" }));
        form.set("emoji", source.emoji || "😀");
        const sent = await fetch("https://api.telegram.org/bot" + this.env.BOT_TOKEN + "/sendSticker", { method:"POST", body:form });
        const result = await sent.json() as {ok?:boolean;description?:string};
        if (!sent.ok || !result.ok) throw new Error(result.description || "Telegram نتوانست استیکر را ارسال کند.");
        await this.send(userId, "🟢 ایموجی به استیکر معمولی تبدیل و ارسال شد.");
      } catch (error) {
        await this.send(userId, "🔴 تبدیل ایموجی انجام نشد.\n" + (error instanceof Error ? error.message : "خطای نامشخص"));
      }
      return;
    }

    if (command === "/convertpack") {
      const argument = text.slice(command.length).trim();
      if (!argument) {
        await this.storage.put("pendingInput", { kind:"convertpack" });
        await this.send(userId, "لینک یا نام پک ایموجی سفارشی را بفرست.\nمثال: https://t.me/addemoji/PackName");
        return;
      }
      const packName = parseStickerSetName(argument);
      if (!packName) {
        await this.send(userId, "🔴 لینک یا نام پک معتبر نیست. نمونه: https://t.me/addemoji/PackName");
        return;
      }
      const active = await this.storage.get<Session>("session");
      if (active && active.state !== "idle") {
        await this.send(userId, "اول عملیات فعلی را تمام یا لغو کن؛ بعد تبدیل پک را شروع کن.");
        return;
      }
      try {
        const source = await telegram<TelegramStickerSet>(this.env.BOT_TOKEN, "getStickerSet", { name:packName });
        if (source.sticker_type !== "custom_emoji") {
          await this.send(userId, "این لینک مربوط به پک ایموجی سفارشی نیست؛ لینک t.me/addemoji را بفرست.");
          return;
        }
        const animated = (source.stickers ?? []).filter((item) => isAnimatedTgsSticker(item));
        if (!animated.length) {
          await this.send(userId, "این پک ایموجی TGS متحرک ندارد. ایموجی‌های ثابت PNG/WebP را نمی‌توان بدون ساخت انیمیشن جدید به TGS تبدیل کرد.");
          return;
        }
        const files = animated.map((item,index) => ({
          fileId:item.file_id,
          uniqueId:item.file_unique_id,
          emoji:item.emoji || "😀",
          fileName:"emoji-"+String(index+1).padStart(3,"0")+".tgs",
        }));
        await this.storage.put("session",{state:"awaiting_extract_selection",packName,title:source.title,stickers:files,purpose:"convert"} satisfies Session);
        await this.sendInlineMessage(userId,"🎭 پک پیدا شد: "+source.title+"\nتعداد ایموجی‌های متحرک: "+files.length+"\n\nکدام موارد را به استیکر معمولی تبدیل کنم؟",[[{key:"convert_all",text:"🎭 تبدیل کل پک",callback_data:"userflow:convert:all"}],[{key:"convert_selected",text:"🎯 انتخاب چند ایموجی",callback_data:"userflow:convert:selected"}],[{key:"convert_cancel",text:"❌ لغو",callback_data:"userflow:cancel"}]]);
      } catch (error) {
        await this.send(userId, "🔴 دریافت یا تبدیل پک ناموفق بود.\n" + (error instanceof Error ? error.message : "خطای نامشخص"));
      }
      return;
    }

    if (command === "/getpack" || command === "/extract") {
      const argument = text.slice(command.length).trim();
      if (!argument) {
        await this.storage.put("pendingInput", { kind: "getpack" });
        await this.send(userId, "📥 لینک یا نام پک عمومی را بفرست.\nمثال: https://t.me/addemoji/PackName\nبرای انصراف، دکمه لغو عملیات را بزن.");
        return;
      }
      const packName = parseStickerSetName(argument);
      if (!packName) {
        await this.storage.put("pendingInput", { kind: "getpack" });
        await this.send(userId, "🔴 لینک یا نام پک معتبر نیست. دوباره بفرست.");
        return;
      }
      const active = await this.storage.get<Session>("session");
      if (active && active.state !== "idle") {
        await this.send(userId, "اول عملیات فعلی را تمام یا لغو کن؛ بعد استخراج پک را شروع کن.");
        return;
      }
      try {
        const set = await telegram<TelegramStickerSet>(this.env.BOT_TOKEN, "getStickerSet", { name: packName });
        const animated = (set.stickers ?? []).filter(item => item.is_animated && !item.is_video);
        if (!animated.length) {
          await this.send(userId, "این پک فایل TGS متحرک ندارد؛ ایموجی‌های ثابت/ویدیویی قابل دریافت به‌صورت TGS نیستند.");
          return;
        }
        const files = animated.slice(0, 200).map((item, i) => ({
          fileId: item.file_id,
          uniqueId: item.file_unique_id,
          emoji: item.emoji || "😀",
          fileName: "emoji-" + String(i + 1).padStart(3, "0") + ".tgs",
        }));
        await this.storage.put("session", { state: "awaiting_extract_selection", packName, title: set.title, stickers: files } satisfies Session);
        await this.sendInlineMessage(userId,"📦 پک پیدا شد: " + set.title + "\nتعداد ایموجی‌های متحرک: " + files.length + "\n\nروش دریافت را انتخاب کن:",[[{key:"extract_all",text:"📤 دانلود همه فایل‌ها جداگانه",callback_data:"userflow:extract:all"}],[{key:"extract_zip",text:"📦 دانلود کل پک در ZIP",callback_data:"userflow:extract:zip"}],[{key:"extract_selected",text:"🎯 انتخاب ایموجی‌های دلخواه",callback_data:"userflow:extract:selected"}],[{key:"extract_cancel",text:"❌ لغو",callback_data:"userflow:cancel"}]]);
      } catch (error) {
        await this.send(userId, "🔴 دریافت اطلاعات پک ناموفق بود. لینک یا نام پک را بررسی کن.\n" + (error instanceof Error ? error.message : "خطای نامشخص"));
      }
      return;
    }

    if (command === "/loadtheme" || command === "/theme") {
      if (userId !== OWNER_ID) { await this.send(userId, "این بخش فقط برای مالک بات است."); return; }
      try {
        const set = await telegram<TelegramStickerSet>(this.env.BOT_TOKEN, "getStickerSet", { name: "NewsEmoji" });
        const custom = (set.stickers ?? []).filter(item => item.type === "custom_emoji" && item.custom_emoji_id);
        if (!custom.length) { await this.send(userId, "پک NewsEmoji دریافت شد، اما ایموجی سفارشی قابل استفاده‌ای در پاسخ تلگرام پیدا نشد."); return; }
        await this.storage.put("themePack", { name: set.name, title: set.title, ids: custom.map(item => item.custom_emoji_id), loadedAt: Date.now() });
        let text = "🎨 پک ایموجی رابط Emoji World — " + set.title + "\nتعداد: " + custom.length + "\n\nبرای تنظیم آیکون یک دکمه، دستور /themeemoji را با کلید دکمه بفرست؛ سپس یکی از ایموجی‌های همین فهرست را به بات ارسال کن.\n\n";
        const entities: Array<{type:"custom_emoji";offset:number;length:number;custom_emoji_id:string}> = [];
        for (let index = 0; index < custom.length; index++) {
          const item = custom[index];
          const glyph = item.emoji || "😀";
          const line = String(index + 1) + ". " + glyph + " " + (item.custom_emoji_id ?? "") + "\n";
          const offset = text.length + line.indexOf(glyph);
          entities.push({ type: "custom_emoji", offset, length: glyph.length, custom_emoji_id: item.custom_emoji_id! });
          text += line;
        }
        await telegram(this.env.BOT_TOKEN, "sendMessage", { chat_id: userId, text: text.slice(0, 3900), entities: entities.filter(entity => entity.offset + entity.length <= 3900).slice(0, 100), disable_web_page_preview: true });
      } catch (error) {
        await this.send(userId, "دریافت پک NewsEmoji از طریق Bot API ناموفق بود. " + (error instanceof Error ? error.message : "خطای نامشخص"));
      }
      return;
    }

    if (command === "/themeemoji") {
      if (userId !== OWNER_ID) { await this.send(userId, "این بخش فقط برای مالک بات است."); return; }
      const key = text.slice(command.length).trim().toLowerCase();
      const allowed = new Set(["newpack","getpack","mergepack","getsticker","convertpack","analyzetgs","mypacks","stats","status","done","cancel","help"]);
      if (!allowed.has(key)) { await this.send(userId, "کلید دکمه را مشخص کن. نمونه: /themeemoji newpack"); return; }
      await this.storage.put("pendingThemeEmojiKey", key);
      await this.send(userId, "حالا یک ایموجی سفارشی از فهرست NewsEmoji را در یک پیام جداگانه بفرست.");
      return;
    }

    if (command === "/help") {
      await this.send(userId, [
        "📚 راهنمای Emoji World", "",
        "🧩 ساخت پک: دکمه ساخت پک را بزن، عنوان را وارد کن، سپس ۱ تا ۲۰۰ فایل TGS یا استیکر متحرک بفرست. در پایان دکمه پایان ساخت پک را بزن.",
        "📥 دانلود پک: دکمه دانلود پک را بزن و لینک یا نام پک عمومی را بفرست؛ فایل‌های TGS جداگانه ارسال می‌شوند.",
        "🔗 ادغام پک: ابتدا ساخت پک را شروع کن، سپس ادغام پک منبع را بزن و لینک پک را وارد کن.",
        "🎞 دریافت TGS: یک استیکر متحرک را مستقیماً در چت بفرست تا فایل اصلی TGS را دریافت کنی.",
        "🎭 تبدیل یک ایموجی: دکمه «تبدیل ایموجی به استیکر» را بزن و ایموجی سفارشی متحرک را در پیام بعدی بفرست.",
        "🎭 تبدیل پک: دکمه «تبدیل پک به استیکر» را بزن و لینک پک ایموجی را وارد کن؛ پک‌های بزرگ‌تر از ۱۲۰ ایموجی به چند قسمت تقسیم می‌شوند.",
        "🔎 تحلیل TGS: وقتی در حال جمع‌آوری پک نیستی، یک فایل .tgs را به‌صورت سند بفرست تا مشخصات فنی آن بررسی شود.",
        "🗂 پک‌های من و 📊 آمار من: تاریخچه و آمار پک‌های ساخته‌شده را نشان می‌دهند.",
        "همه عملیات‌ها فقط در چت خصوصی و برای کاربران مجاز فعال‌اند."
      ].join("\n"));
      return;
    }

    if (command === "/png2svg") {
      await this.storage.put("awaitingPngToSvg",true);
      await this.sendInlineMessage(userId,"🖼 تبدیل واقعی PNG به SVG\nیک PNG ثابت با ابعاد حداکثر ۵۱۲×۵۱۲ و حجم حداکثر ۵ مگابایت بفرست. تصویر به مسیرهای برداری تبدیل می‌شود؛ PNG داخل SVG جاسازی نمی‌شود. نتیجه بسته به جزئیات تصویر ممکن است کم‌حجم‌تر یا پرحجم‌تر شود.",[[{key:"png_svg_cancel",text:"❌ لغو",callback_data:"userflow:cancel"}]]);
      return;
    }

    if (command === "/start") {
      await this.storage.delete("pendingInput");
      await this.sendHomeMenu(userId);
      return;
    }
    if (command === "/newpack") {
      const current = await this.storage.get<Session>("session");
      if (current?.state === "processing" || current?.state === "extracting") {
        await this.send(userId, "یک عملیات در حال اجراست. لطفاً تا پایان یا لغو آن صبر کن.");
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
      await this.storage.delete("pendingTosticker");
      await this.storage.delete("pendingInput");
      await this.storage.delete("pendingTgsFiles");
      await this.storage.delete("awaitingAnalysis");
      await this.storage.delete("awaitingStickerDownload");
      await this.storage.delete("collectingCustomEmojiPack");
      await this.storage.delete("pendingCustomEmojiIds");
      const current = await this.storage.get<Session>("session");
      if (current?.state === "processing") {
        await this.send(userId, "ساخت پک شروع شده و از این مرحله قابل لغو نیست.");
        return;
      }
      if (current?.state === "extracting") {
        await this.storage.put("session", { state: "idle" } satisfies Session);
        await this.storage.deleteAlarm();
        await this.send(userId, "استخراج متوقف شد. فایل‌هایی که تا الان ارسال شده‌اند در چت باقی می‌مانند.");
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
      } else if (current?.state === "extracting") {
        await this.send(userId, `استخراج پک: ${current.nextIndex}/${current.stickers.length} | ناموفق: ${current.failed}`);
      } else if (current?.state === "awaiting_extract_selection") {
        await this.send(userId, `پک «${current.title}» آماده انتخاب است. تعداد: ${current.stickers.length}. «همه» یا شماره ایموجی‌ها را بفرست.`);
      } else if (current?.state === "awaiting_title") {
        const pending = await this.storage.get<Array<unknown>>("pendingTgsFiles") ?? [];
        await this.send(userId, `منتظر عنوان پک هستم. فایل‌های دریافت‌شده: ${pending.length}/200`);
      } else {
        await this.send(userId, "فعلاً عملیات فعالی نداری. برای شروع /newpack رو بزن.");
      }
      return;
    }

    if (command === "/done") {
      if (await this.storage.get<boolean>("collectingCustomEmojiPack")) {
        const ids = await this.storage.get<string[]>("pendingCustomEmojiIds") ?? [];
        if (!ids.length) { await this.send(userId, "هنوز ایموجی سفارشی دریافت نکردم. اول یک یا چند ایموجی متحرک بفرست."); return; }
        try {
          const sources = await telegram<Array<{file_id:string;file_unique_id:string;is_animated?:boolean;is_video?:boolean;emoji?:string}>>(this.env.BOT_TOKEN,"getCustomEmojiStickers",{custom_emoji_ids:ids});
          const pending: Array<{fileId:string;uniqueId:string;emoji:string;fileName:string}> = [];
          for (const source of sources) {
            if (!source || source.is_video || source.is_animated === false) continue;
            if (pending.some(item => item.uniqueId === source.file_unique_id)) continue;
            pending.push({fileId:source.file_id,uniqueId:source.file_unique_id,emoji:source.emoji || "😀",fileName:"emoji-"+String(pending.length+1).padStart(3,"0")+".tgs"});
          }
          if (!pending.length) throw new Error("از ایموجی‌های فرستاده‌شده فایل TGS متحرکی پیدا نشد.");
          await this.storage.put("pendingTgsFiles",pending);
          await this.storage.delete("collectingCustomEmojiPack");
          await this.storage.delete("pendingCustomEmojiIds");
          await this.storage.put("session",{state:"awaiting_title"} satisfies Session);
          await this.send(userId,"✅ "+pending.length+" ایموجی متحرک دریافت شد و همگی برای یک پک آماده‌اند. حالا نام پک را بفرست.");
        } catch(error) {
          await this.send(userId,"🔴 آماده‌سازی ایموجی‌ها ناموفق بود. "+(error instanceof Error?error.message:"خطای نامشخص"));
        }
        return;
      }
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
    if (current?.state === "awaiting_extract_selection") {
      const rawSelection = text.trim();
      const zipMode = /^zip(?:\s+|$)/i.test(rawSelection);
      const selectionText = zipMode ? rawSelection.replace(/^zip\s*/i, "") || "همه" : rawSelection;
      const selected = parseStickerSelection(selectionText, current.stickers.length);
      if (!selected) { await this.send(userId, "انتخاب معتبر نیست. «همه» برای ارسال جداگانه، «ZIP» برای آرشیو کامل، یا «ZIP 1,4» برای آرشیو انتخابی بفرست."); return; }
      const stickers = selected.map((itemIndex) => current.stickers[itemIndex]);
      if (current.purpose === "convert") {
        await this.storage.put("session",{state:"idle"} satisfies Session);
        await this.startStickerConversion(userId,current.title,stickers);
        return;
      }
      // Number-based selection is always delivered as one ZIP archive.
      const job: Session = { state: "extracting", packName: current.packName, stickers, nextIndex: 0, failed: 0, outputMode: "zip" };
      await this.storage.put("ownerId", userId);
      await this.storage.put("session", job);
      await this.send(userId, "📦 ساخت ZIP شروع شد.\\n" + stickers.length + " فایل TGS انتخاب‌شده داخل یک آرشیو قرار می‌گیرند.");
      await this.storage.setAlarm(Date.now() + 100);
      return;
    }
    if (current?.state === "awaiting_title" && isTgs(message)) {
      const incoming = isTgs(message)!;
      const pending = await this.storage.get<Array<{fileId:string;uniqueId:string;emoji:string;fileName:string}>>("pendingTgsFiles") ?? [];
      if (incoming.fileSize !== undefined && incoming.fileSize > 64 * 1024) { await this.send(userId, "این فایل از محدودیت ۶۴ کیلوبایت بزرگ‌تر است."); return; }
      if (!pending.some((item) => item.uniqueId === incoming.uniqueId) && pending.length < 200) pending.push({fileId:incoming.fileId,uniqueId:incoming.uniqueId,emoji:incoming.emoji,fileName:incoming.fileName});
      await this.storage.put("pendingTgsFiles", pending);
      await this.send(userId, "فایل دریافت شد ✅\n" + pending.length + "/200\nحالا عنوان پک را بفرست.");
      return;
    }
    if (current?.state === "awaiting_title") {
      const title = safeTitle(text);
      if (!title) {
        await this.sendConfigured(userId, "invalid_title", "عنوان نامعتبره؛ یک عنوان ۱ تا ۶۴ کاراکتری بفرست.");
        return;
      }
      const pending = await this.storage.get<Array<{fileId:string;uniqueId:string;emoji:string;fileName:string}>>("pendingTgsFiles") ?? [];
      await this.storage.delete("pendingTgsFiles");
      await this.storage.put("session", { state: "collecting", title, stickers: pending } satisfies Session);
      if (pending.length > 1) {
        try {
          await sendCollectedTgsZip(this.env.BOT_TOKEN,userId,pending,title);
          await this.send(userId,"📦 ZIP فایل‌های TGS ارسالی هم آماده شد؛ "+pending.length+" فایل اصلی داخل آرشیو قرار گرفت.");
        } catch (error) {
          await this.send(userId,"⚠️ پک ساخته می‌شود، اما ZIP فایل‌های ارسالی آماده نشد. "+(error instanceof Error?error.message:"خطای نامشخص"));
        }
      }
      await this.sendConfigured(userId, "collecting", "حالا فایل‌های TGS رو بفرست؛ می‌تونی در چند پیام ارسال کنی.\nحداقل ۱ و حداکثر ۲۰۰ فایل. وقتی تموم شد دکمه پایان ساخت پک را بزن.");
      if (pending.length) await this.send(userId, "از قبل " + pending.length + " فایل TGS دریافت شده و داخل پک قرار گرفتند.");
      if (await this.storage.get<boolean>("pendingMergeAfterTitle")) {
        await this.storage.delete("pendingMergeAfterTitle");
        await this.storage.put("pendingInput",{kind:"mergepack"});
        await this.send(userId,"🔗 حالا لینک یا نام پک منبع را بفرست تا ایموجی‌های متحرکش به پک مقصد اضافه شوند.");
      }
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

    if (await this.storage.get<boolean>("collectingCustomEmojiPack")) {
      const ids = (message.entities ?? []).filter(entity => entity.type === "custom_emoji" && typeof entity.custom_emoji_id === "string").map(entity => entity.custom_emoji_id as string);
      if (ids.length) {
        const saved = await this.storage.get<string[]>("pendingCustomEmojiIds") ?? [];
        const merged = [...saved];
        for (const id of ids) if (!merged.includes(id) && merged.length < 200) merged.push(id);
        await this.storage.put("pendingCustomEmojiIds",merged);
        await this.send(userId,"📥 "+merged.length+"/200 ایموجی سفارشی ثبت شد. ایموجی‌های بعدی را هم بفرست یا برای ساخت یک پک، دکمه «پایان ساخت پک» را بزن.");
      } else {
        await this.send(userId,"لطفاً ایموجی سفارشی متحرک بفرست؛ می‌توانی چندتا را در یک پیام قرار بدهی.");
      }
      return;
    }
    if ((!current || current.state === "idle") && isTgs(message)) {
      const incoming = isTgs(message)!;
      if (incoming.fileSize !== undefined && incoming.fileSize > 64 * 1024) { await this.send(userId, "فایل بیشتر از محدودیت ۶۴ کیلوبایت است."); return; }
      if (await this.storage.get<boolean>("awaitingAnalysis")) {
        await this.storage.delete("awaitingAnalysis");
        try {
          const file = await telegram<{file_path?:string}>(this.env.BOT_TOKEN,"getFile",{file_id:incoming.fileId});
          if (!file.file_path) throw new Error("مسیر فایل از تلگرام دریافت نشد.");
          const response = await fetch(`https://api.telegram.org/file/bot${this.env.BOT_TOKEN}/${file.file_path}`);
          if (!response.ok) throw new Error("دانلود فایل از تلگرام ناموفق بود.");
          const report = await analyzeTgsPayload(new Uint8Array(await response.arrayBuffer()));
          await this.sendRichTable(userId,"🔎 گزارش تحلیل فایل TGS",[["ابعاد",report.width+" × "+report.height],["نرخ فریم",report.frameRate+" FPS"],["تعداد فریم",String(report.frames)],["مدت انیمیشن",report.durationSeconds+" ثانیه"],["لایه‌ها",String(report.layers)],["دارایی‌ها",String(report.assets)],["نسخه Lottie",report.version]]);
        } catch(error) { await this.send(userId,"🔴 تحلیل فایل TGS ناموفق بود.\n"+(error instanceof Error?error.message:"خطای نامشخص")); }
        return;
      }
      if (await this.storage.get<boolean>("awaitingStickerDownload")) {
        await this.storage.delete("awaitingStickerDownload");
        try {
          const file = await telegram<{file_path?:string}>(this.env.BOT_TOKEN,"getFile",{file_id:incoming.fileId});
          if (!file.file_path) throw new Error("مسیر فایل از تلگرام دریافت نشد.");
          const response = await fetch(`https://api.telegram.org/file/bot${this.env.BOT_TOKEN}/${file.file_path}`);
          if (!response.ok) throw new Error("دانلود فایل از تلگرام ناموفق بود.");
          const bytes = await response.arrayBuffer();
          if (bytes.byteLength < 3 || bytes.byteLength > 64 * 1024) throw new Error("اندازه فایل خارج از محدوده TGS است.");
          const header = new Uint8Array(bytes.slice(0,2));
          if (header[0] !== 0x1f || header[1] !== 0x8b) throw new Error("فایل دریافتی TGS معتبر نیست.");
          await sendSingleTgsWithZip(this.env.BOT_TOKEN, userId, bytes, incoming.fileName || "emoji.tgs");
        } catch(error) { await this.send(userId,"🔴 دریافت فایل TGS ناموفق بود.\n"+(error instanceof Error?error.message:"خطای نامشخص")); }
        return;
      }
      await this.storage.put("pendingTgsFiles",[{fileId:incoming.fileId,uniqueId:incoming.uniqueId,emoji:incoming.emoji,fileName:incoming.fileName}]);
      await this.storage.put("session",{state:"awaiting_title"} satisfies Session);
      await this.sendConfigured(userId,"ask_title","فایل TGS دریافت شد ✅\nاسم پک را بفرست تا این فایل و فایل‌های بعدی را داخل همان پک قرار بدهم.");
      return;
    }
    if (await this.storage.get<boolean>("awaitingStickerDownload") && (message.entities ?? []).some(entity => entity.type === "custom_emoji" && typeof entity.custom_emoji_id === "string")) {
      await this.storage.delete("awaitingStickerDownload");
      const customEmojiId = (message.entities ?? []).find(entity => entity.type === "custom_emoji" && typeof entity.custom_emoji_id === "string")?.custom_emoji_id;
      try {
        if (!customEmojiId) throw new Error("شناسه ایموجی سفارشی دریافت نشد.");
        const stickers = await telegram<Array<{file_id:string;is_animated?:boolean;is_video?:boolean;emoji?:string}>>(this.env.BOT_TOKEN,"getCustomEmojiStickers",{custom_emoji_ids:[customEmojiId]});
        const source = stickers[0];
        if (!source || source.is_video || source.is_animated === false) throw new Error("این ایموجی فایل TGS متحرک ندارد.");
        const file = await telegram<{file_path?:string}>(this.env.BOT_TOKEN,"getFile",{file_id:source.file_id});
        if (!file.file_path) throw new Error("مسیر فایل TGS از تلگرام دریافت نشد.");
        const response = await fetch(`https://api.telegram.org/file/bot${this.env.BOT_TOKEN}/${file.file_path}`);
        if (!response.ok) throw new Error("دانلود فایل TGS از تلگرام ناموفق بود.");
        const bytes = await response.arrayBuffer();
        const header = new Uint8Array(bytes.slice(0,2));
        if (bytes.byteLength < 3 || bytes.byteLength > 64*1024 || header[0] !== 0x1f || header[1] !== 0x8b) throw new Error("این ایموجی TGS معتبر نیست یا از محدودیت حجم بیشتر است.");
        await sendSingleTgsWithZip(this.env.BOT_TOKEN,userId,bytes,"emoji.tgs");
      } catch(error) {
        await this.send(userId,"🔴 دریافت TGS ایموجی ناموفق بود.\\n"+(error instanceof Error?error.message:"خطای نامشخص"));
      }
      return;
    }
    if (message.sticker && isAnimatedTgsSticker(message.sticker)) {
      try {
        const file = await telegram<{ file_path?: string }>(this.env.BOT_TOKEN, "getFile", { file_id: message.sticker.file_id });
        if (!file.file_path) throw new Error("مسیر فایل از تلگرام دریافت نشد.");
        const response = await fetch(`https://api.telegram.org/file/bot${this.env.BOT_TOKEN}/${file.file_path}`);
        if (!response.ok) throw new Error("دانلود فایل از تلگرام ناموفق بود.");
        const bytes = await response.arrayBuffer();
        if (bytes.byteLength < 3 || bytes.byteLength > 64 * 1024) throw new Error("اندازه فایل خارج از محدوده TGS است.");
        const header = new Uint8Array(bytes.slice(0, 2));
        if (header[0] !== 0x1f || header[1] !== 0x8b) throw new Error("فایل دریافتی TGS معتبر نیست.");
        await sendSingleTgsWithZip(this.env.BOT_TOKEN, userId, bytes, "emoji.tgs");
        return;
      } catch (error) {
        await this.send(userId, "🔴 تبدیل استیکر متحرک به فایل TGS انجام نشد.\n" + (error instanceof Error ? error.message : "خطای نامشخص"));
        return;
      }
    }

    if (text && !command) {
      await this.sendConfigured(userId, "idle_prompt", "برای شروع ساخت پک /newpack رو بزن.");
    }
  }


  private async processZipExtraction(job: Extract<Session, { state: "extracting" }>): Promise<void> {
    const owner = await this.storage.get<number>("ownerId");
    if (!owner) throw new Error("Owner session missing");
    const files: Array<{ name: string; bytes: Uint8Array }> = new Array(job.stickers.length);
    let cursor = 0;
    const worker = async () => {
      while (true) {
        const index = cursor++;
        if (index >= job.stickers.length) return;
        const item = job.stickers[index];
        const file = await telegram<{ file_path?: string }>(this.env.BOT_TOKEN, "getFile", { file_id: item.fileId });
        if (!file.file_path) throw new TelegramApiError("Telegram did not return a file path", undefined, true);
        const response = await fetch(`https://api.telegram.org/file/bot${this.env.BOT_TOKEN}/${file.file_path}`);
        if (!response.ok) throw new TelegramApiError("Could not download TGS", undefined, response.status >= 500);
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (bytes.length < 3 || bytes.length > 64 * 1024 || bytes[0] !== 0x1f || bytes[1] !== 0x8b) throw new Error("Invalid TGS payload at item " + (index + 1));
        files[index] = { name: item.fileName, bytes };
      }
    };
    await Promise.all(Array.from({ length: Math.min(6, files.length) }, () => worker()));
    const archive = createTgsZip(files);
    const form = new FormData();
    form.set("chat_id", String(owner));
    form.set("document", new File([archive.slice().buffer as ArrayBuffer], job.packName + ".zip", { type: "application/zip" }));
    const response = await fetch(`https://api.telegram.org/bot${this.env.BOT_TOKEN}/sendDocument`, { method: "POST", body: form });
    const result = await response.json() as { ok?: boolean; description?: string };
    if (!response.ok || !result.ok) throw new TelegramApiError(result.description ?? "ZIP delivery failed", undefined, response.status === 429 || response.status >= 500);
    await this.send(owner, "🟢 ZIP آماده شد؛ " + files.length + " فایل TGS داخل یک فایل فشرده ارسال شد.");
    await this.storage.put("session", { state: "idle" } satisfies Session);
    await this.storage.deleteAlarm();
  }

    private async processExtractionStep(job: Extract<Session, { state: "extracting" }>): Promise<void> {
    const item = job.stickers[job.nextIndex];
    if (!item) {
      const owner = await this.storage.get<number>("ownerId");
      if (owner) await this.send(owner, "🟢 استخراج پک تمام شد.");
      await this.storage.put("session", { state: "idle" } satisfies Session);
      await this.storage.deleteAlarm();
      return;
    }
    try {
      const file = await telegram<{ file_path?: string }>(this.env.BOT_TOKEN, "getFile", { file_id: item.fileId });
      if (!file.file_path) throw new TelegramApiError("Telegram did not return a file path", undefined, true);
      const response = await fetch(`https://api.telegram.org/file/bot${this.env.BOT_TOKEN}/${file.file_path}`);
      if (!response.ok) throw new TelegramApiError("Could not download TGS from Telegram", undefined, response.status >= 500);
      const bytes = await response.arrayBuffer();
      if (bytes.byteLength < 3 || bytes.byteLength > 64 * 1024) throw new Error("TGS file size is outside the supported range");
      const header = new Uint8Array(bytes.slice(0, 2));
      if (header[0] !== 0x1f || header[1] !== 0x8b) throw new Error("Downloaded file is not a gzip TGS payload");
      const form = new FormData();
      form.set("chat_id", String(await this.storage.get<number>("ownerId")));
      form.set("document", new File([bytes], item.fileName, { type: "application/x-tgsticker" }));
      const sent = await fetch(`https://api.telegram.org/bot${this.env.BOT_TOKEN}/sendDocument`, { method: "POST", body: form });
      const result = await sent.json() as { ok?: boolean; description?: string };
      if (!sent.ok || !result.ok) throw new TelegramApiError(result.description ?? "Telegram sendDocument failed", undefined, sent.status === 429 || sent.status >= 500);
    } catch (error) {
      if (error instanceof TelegramApiError && error.retryable) throw error;
      job.failed += 1;
    }
    job.nextIndex += 1;
    await this.storage.put("session", job);
    const owner = await this.storage.get<number>("ownerId");
    if (job.nextIndex % 10 === 0 && owner) await this.send(owner, `📤 استخراج پک… ${job.nextIndex}/${job.stickers.length}`);
    if (job.nextIndex < job.stickers.length) await this.storage.setAlarm(Date.now() + 900);
    else {
      if (owner) await this.send(owner, `🟢 استخراج تمام شد.\nارسال موفق: ${job.stickers.length - job.failed}\nناموفق: ${job.failed}\nفایل‌ها جداگانه ارسال شدند و ZIP نشده‌اند.`);
      await this.storage.put("session", { state: "idle" } satisfies Session);
      await this.storage.deleteAlarm();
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
          sticker_type: job.stickerType ?? "custom_emoji",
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
    const link = `https://t.me/${job.linkType ?? "addemoji"}/${job.setName}`;
    const history = await this.storage.get<Array<{ title: string; name: string; link: string; count: number; createdAt: string }>>("packHistory") ?? [];
    history.push({ title: job.title, name: job.setName, link, count: succeeded, createdAt: new Date().toISOString() });
    await this.storage.put("packHistory", history.slice(-100));
    const label = job.linkType === "addstickers" ? "پک استیکر معمولی" : "پک ایموجی";
    const pending = await this.storage.get<Array<Extract<Session,{state:"processing"}>>>("pendingStickerBatches") ?? [];
    await this.send(userId,
      `${label} آماده شد! 🎉\n\nعنوان: ${job.title}\nموفق: ${succeeded}\nناموفق: ${job.failed}\n\nلینک پک:\n${link}` + (pending.length ? "\n\nدر حال آماده‌سازی بخش بعدی…" : ""));
    if (pending.length) {
      const next = pending.shift()!;
      await this.storage.put("pendingStickerBatches", pending);
      await this.storage.put("session", next);
      await this.storage.setAlarm(Date.now() + 100);
      return;
    }
    await this.storage.delete("pendingStickerBatches");
    await this.storage.put("session", { state: "idle" } satisfies Session);
    await this.storage.deleteAlarm();
  }

  private async sendStatsWidget(chatId: number, packCount: number, emojiCount: number): Promise<void> {
    const html = `<!doctype html><html><head><meta charset="utf-8"><style>
      body{margin:0;color:var(--tg-theme-text-color);font:14px system-ui,sans-serif}
      .wrap{padding:14px}
      h3{margin:0 0 12px;font-size:17px}
      .grid{display:grid;grid-template-columns:1fr 1fr;gap:9px}
      .tile{padding:12px;border-radius:12px;background:var(--tg-theme-secondary-bg-color)}
      .value{display:block;font-size:24px;font-weight:700;color:var(--tg-theme-accent-text-color)}
      .label{color:var(--tg-theme-hint-color);font-size:12px}
      details{margin-top:12px;border-top:1px solid var(--tg-theme-section-separator-color);padding-top:10px}
      summary{cursor:pointer;color:var(--tg-theme-link-color)}
      p{margin:8px 0 0;line-height:1.6}
    </style></head><body><main class="wrap" dir="rtl">
      <h3>📊 آمار Emoji World</h3>
      <div class="grid">
        <div class="tile"><span class="value">${packCount}</span><span class="label">پک ساخته‌شده</span></div>
        <div class="tile"><span class="value">${emojiCount}</span><span class="label">ایموجی ثبت‌شده</span></div>
      </div>
      <details><summary>جزئیات و محدودیت‌ها</summary>
        <p>هر پک حداکثر ۲۰۰ فایل TGS دارد.<br>آمار بر اساس تاریخچهٔ ثبت‌شده در Emoji World محاسبه شده است.</p>
      </details>
    </main></body></html>`;
    try {
      await telegram<unknown>(this.env.BOT_TOKEN, "sendWidget", {
        chat_id: chatId,
        html,
        caption: "📊 آمار حساب Emoji World",
      });
    } catch {
      await this.sendRichTable(chatId, "📊 آمار Emoji World", [
        ["پک‌های ساخته‌شده", String(packCount)],
        ["مجموع ایموجی‌های ثبت‌شده", String(emojiCount)],
        ["ظرفیت هر پک", "حداکثر ۲۰۰ فایل"],
      ]);
    }
  }

  private async startStickerConversion(chatId: number, title: string, stickers: Array<{fileId:string;uniqueId:string;emoji:string;fileName:string}>): Promise<void> {
    if (!stickers.length) { await this.send(chatId,"هیچ ایموجی‌ای برای تبدیل انتخاب نشده است."); return; }
    const me = await telegram<{id:number;username:string}>(this.env.BOT_TOKEN,"getMe",{});
    const chunks: Array<Array<{fileId:string;uniqueId:string;emoji:string;fileName:string}>> = [];
    for (let index=0; index<stickers.length; index+=120) chunks.push(stickers.slice(index,index+120));
    const jobs: Array<Extract<Session,{state:"processing"}>> = chunks.map((batch,index) => ({
      state:"processing",
      title:(title + (chunks.length>1 ? " ("+(index+1)+"/"+chunks.length+")" : " - Stickers")).slice(0,64),
      stickers:batch,
      setName:("ew_"+crypto.randomUUID().replace(/-/g,"").slice(0,8)+"_by_"+me.username).slice(0,64),
      nextIndex:0,
      created:false,
      failed:0,
      stickerType:"regular",
      linkType:"addstickers",
    }));
    await this.storage.put("ownerId",chatId);
    await this.storage.put("pendingStickerBatches",jobs.slice(1));
    await this.storage.put("session",jobs[0]);
    await this.send(chatId,"🎭 تبدیل شروع شد.\nایموجی‌های انتخاب‌شده: "+stickers.length+"\nتعداد پک‌های خروجی: "+jobs.length+"\nهر پک حداکثر ۱۲۰ استیکر دارد. برای دیدن پیشرفت از دکمهٔ وضعیت استفاده کن.");
    await this.storage.setAlarm(Date.now()+100);
  }

  private async sendRichTable(chatId: number, title: string, rows: Array<[string, string]>): Promise<void> {
    const cells = [
      [
        { text: "مشخصه", is_header: true, align: "right" },
        { text: "مقدار", is_header: true, align: "right" },
      ],
      ...rows.map(([label, value]) => [
        { text: label, align: "right" },
        { text: value, align: "right" },
      ]),
    ];
    try {
      await telegram<unknown>(this.env.BOT_TOKEN, "sendRichMessage", {
        chat_id: chatId,
        rich_message: {
          is_rtl: true,
          blocks: [
            { type: "heading", text: title, size: 3 },
            { type: "table", cells, is_bordered: true, is_striped: true, is_compact: true },
          ],
        },
      });
    } catch {
      const fallback = [title, "", "مشخصه | مقدار", ...rows.map(([label, value]) => label + " | " + value)].join("\n");
      await this.send(chatId, fallback);
    }
  }

  private async buildInlineKeyboard(rows: Array<Array<{ key: string; text: string; fallbackText?: string; [key: string]: any }>>): Promise<{ primary: { inline_keyboard: Array<Array<Record<string, unknown>>> }; fallback: { inline_keyboard: Array<Array<Record<string, unknown>>> } }> {
    let config: Record<string, unknown> = {};
    try {
      const access = this.env.ACCESS.get(this.env.ACCESS.idFromName("global"));
      const response = await access.fetch("https://access.internal/config");
      const data = await response.json() as { config?: Record<string, unknown> };
      config = data.config ?? {};
    } catch {
      // Built-in labels remain usable if config storage is temporarily unavailable.
    }
    const themePack = await this.storage.get<{items?:Array<{id:string;emoji:string}>}>("themePack");
    const themeItems = themePack?.items ?? [];
    const primaryRows: Array<Array<Record<string, unknown>>> = [];
    const fallbackRows: Array<Array<Record<string, unknown>>> = [];
    for (const row of rows) {
      const primaryRow: Array<Record<string, unknown>> = [];
      const fallbackRow: Array<Record<string, unknown>> = [];
      for (const spec of row) {
        const { key, text, fallbackText, icon_custom_emoji_id: suppliedIcon, style: suppliedStyle, ...action } = spec;
        const configuredText = config["inline_text_" + key];
        const rawLabel = typeof configuredText === "string" && configuredText.length ? configuredText : text;
        const configuredIcon = config["inline_emoji_" + key];
        const automaticThemeIcon = themeItems.find(item => item.id && item.emoji && text.startsWith(item.emoji));
        const iconId = typeof configuredIcon === "string" && configuredIcon ? configuredIcon : (typeof suppliedIcon === "string" ? suppliedIcon : (automaticThemeIcon?.id ?? ""));
        const savedFallback = config["inline_emoji_fallback_" + key];
        // Resolve the visible fallback from the selected Premium ID itself.
        // Previously this only looked at the automatic icon inferred from the
        // default label; manually selected icons therefore left their Unicode
        // fallback in the text and Telegram rendered both side by side.
        const selectedThemeIcon = iconId ? themeItems.find(item => item.id === iconId) : undefined;
        const fallbackIcon = typeof savedFallback === "string" && savedFallback
          ? savedFallback
          : (selectedThemeIcon?.emoji ?? automaticThemeIcon?.emoji ?? "");
        const label = iconId ? stripLeadingEmojiFallback(rawLabel) : rawLabel;
        const configuredStyle = config["inline_style_" + key];
        const candidateStyle = typeof configuredStyle === "string" ? configuredStyle : suppliedStyle;
        const style = typeof candidateStyle === "string" && ["primary", "success", "danger"].includes(candidateStyle) ? candidateStyle : "";
        primaryRow.push({ ...action, text: label, ...(iconId ? { icon_custom_emoji_id: iconId } : {}), ...(style ? { style } : {}) });
        const plainText = typeof fallbackText === "string" ? fallbackText : (fallbackIcon ? fallbackIcon + " " + label : label);
        fallbackRow.push({ ...action, text: plainText, ...(style ? { style } : {}) });
      }
      primaryRows.push(primaryRow);
      fallbackRows.push(fallbackRow);
    }
    return { primary: { inline_keyboard: primaryRows }, fallback: { inline_keyboard: fallbackRows } };
  }

  private async sendInlineMessage(chatId: number, text: string, rows: Array<Array<{ key: string; text: string; fallbackText?: string; [key: string]: any }>>, extra: Record<string, unknown> = {}): Promise<void> {
    const keyboards = await this.buildInlineKeyboard(rows);
    try {
      await telegram(this.env.BOT_TOKEN, "sendMessage", { chat_id: chatId, text, ...extra, reply_markup: keyboards.primary });
    } catch (error) {
      console.error("Emoji World inline keyboard fallback", error);
      await telegram(this.env.BOT_TOKEN, "sendMessage", { chat_id: chatId, text, ...extra, reply_markup: keyboards.fallback });
    }
  }

  private async getNewsEmojiItems(): Promise<Array<{ id: string; emoji: string }>> {
    const cached = await this.storage.get<{ items?: Array<{ id: string; emoji: string }> }>("themePack");
    if (cached?.items?.length) return cached.items;
    const set = await telegram<TelegramStickerSet>(this.env.BOT_TOKEN, "getStickerSet", { name: "NewsEmoji" });
    const items = (set.stickers ?? [])
      .filter(item => item.type === "custom_emoji" && item.custom_emoji_id)
      .map(item => ({ id: item.custom_emoji_id!, emoji: item.emoji || "✨" }));
    if (items.length) {
      await this.storage.put("themePack", { name: set.name, title: set.title, items, ids: items.map(item => item.id), loadedAt: Date.now() });
    }
    return items;
  }

  private async sendNewsEmojiPicker(chatId: number, target: "menu" | "inline", key: string, page = 0): Promise<void> {
    let items: Array<{ id: string; emoji: string }> = [];
    try { items = await this.getNewsEmojiItems(); } catch (error) {
      await this.send(chatId, "🔴 دریافت پک NewsEmoji از تلگرام ناموفق بود. " + (error instanceof Error ? error.message : "خطای نامشخص"));
      return;
    }
    if (!items.length) { await this.send(chatId, "در پک NewsEmoji ایموجی سفارشی پیدا نشد."); return; }
    const pageSize = 20;
    const pageCount = Math.max(1, Math.ceil(items.length / pageSize));
    const safePage = Math.min(page, pageCount - 1);
    const rows: Array<Array<{ key: string; text: string; fallbackText?: string; icon_custom_emoji_id?: string; callback_data: string }>> = [];
    const first = safePage * pageSize;
    for (let i = first; i < Math.min(first + pageSize, items.length); i += 2) {
      const row = items.slice(i, Math.min(i + 2, first + pageSize)).map((item, offset) => {
        const index = i + offset;
        return {
          key: "picker_" + target + "_" + key + "_" + index,
          text: String(index + 1) + " " + item.emoji,
          fallbackText: String(index + 1) + " " + item.emoji,
          icon_custom_emoji_id: item.id,
          callback_data: "editor:theme:" + target + ":" + key + ":" + index,
        };
      });
      rows.push(row);
    }
    rows.push([{ key:"picker_remove_icon",text:"🧹 حذف آیکون",callback_data:"editor:theme:"+target+":"+key+":remove" }]);
    if (pageCount > 1) {
      rows.push([
        ...(safePage > 0 ? [{key:"picker_previous",text:"⬅️ صفحه قبل",callback_data:"editor:themepage:"+target+":"+key+":"+(safePage-1)}] : []),
        ...(safePage < pageCount - 1 ? [{key:"picker_next",text:"صفحه بعد ➡️",callback_data:"editor:themepage:"+target+":"+key+":"+(safePage+1)}] : []),
      ]);
    }
    rows.push([{ key: "picker_cancel", text: "↩️ بازگشت", callback_data: target === "menu" ? "editor:menus" : "editor:inline" }]);
    await this.sendInlineMessage(chatId, "🎨 پک NewsEmoji\nصفحه " + (safePage + 1) + " از " + pageCount + "\nایموجی موردنظر را انتخاب کن:", rows);
  }

  private async sendHomeMenu(chatId: number): Promise<void> {
    const access = this.env.ACCESS.get(this.env.ACCESS.idFromName("global"));
    const response = await access.fetch("https://access.internal/config");
    const stored = await response.json() as { config: Record<string, unknown> };
    const config = { ...stored.config };

    // Automatically load the exact NewsEmoji pack supplied by the owner and
    // assign its custom emoji IDs to matching home-menu icons. This makes the
    // supplied pack part of the actual UI instead of leaving it behind a
    // manual /loadtheme command.
    try {
      const set = await telegram<TelegramStickerSet>(this.env.BOT_TOKEN, "getStickerSet", { name: "NewsEmoji" });
      const items = (set.stickers ?? []).filter(item => item.type === "custom_emoji" && item.custom_emoji_id);
      if (items.length) {
        const keys = ["newpack","getpack","mergepack","getsticker","convertpack","analyzetgs","mypacks","stats","status","done","cancel","help","png2svg"];
        const fallbacks = ["🧩","📥","🔗","🎞","🎭","🔎","🗂","📊","📈","✅","❌","❔","🖼"];
        const patch: Record<string, string> = {};
        for (let i = 0; i < keys.length; i++) {
          const glyph = fallbacks[i];
          // Only auto-assign an exact matching symbol; never place an unrelated
          // emoji from the supplied pack on an arbitrary menu action.
          const match = items.find(item => item.emoji === glyph);
          if (match?.custom_emoji_id) patch["emoji_menu_" + keys[i]] = match.custom_emoji_id;
          patch["emoji_menu_fallback_" + keys[i]] = glyph;
        }
        if (Object.keys(patch).length) {
          await access.fetch("https://access.internal/config", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ actorId: OWNER_ID, patch }),
          });
          Object.assign(config, patch);
        }
        await this.storage.put("themePack", {
          name: set.name,
          title: set.title,
          items: items.map(item => ({ id: item.custom_emoji_id!, emoji: item.emoji || "✨" })),
          ids: items.map(item => item.custom_emoji_id),
          loadedAt: Date.now(),
        });
      }
    } catch (error) {
      // Keep the last successfully saved icon IDs if Telegram is temporarily
      // unable to return the public pack.
      console.error("NewsEmoji pack auto-load failed; keeping saved menu icons", error);
    }
    const welcome = typeof config.text_welcome === "string" && config.text_welcome
      ? config.text_welcome
      : "✨ به Emoji World خوش اومدی!\n\nاز دکمه‌های پایین برای انتخاب ابزار استفاده کن.";
    const customEntities = Array.isArray(config.entities_welcome)
      ? config.entities_welcome.filter((entity): entity is {type:string;offset:number;length:number;custom_emoji_id:string} =>
          !!entity && typeof entity === "object" &&
          (entity as any).type === "custom_emoji" &&
          Number.isInteger((entity as any).offset) &&
          Number.isInteger((entity as any).length) &&
          typeof (entity as any).custom_emoji_id === "string")
      : [];
    type MenuButton = { text: string; fallbackText: string; style?: string; icon_custom_emoji_id?: string };
    const menuButton = (fallback: string, key: string, defaultStyle: string): MenuButton => {
      const iconId = typeof config["emoji_menu_" + key] === "string" && config["emoji_menu_" + key]
        ? String(config["emoji_menu_" + key]) : "";
      const configuredText = typeof config["menu_text_" + key] === "string" && config["menu_text_" + key]
        ? String(config["menu_text_" + key]) : fallback;
      const fallbackIcon = typeof config["emoji_menu_fallback_" + key] === "string"
        ? String(config["emoji_menu_fallback_" + key]) : "";
      const fallbackText = iconId && fallbackIcon ? fallbackIcon + " " + configuredText : configuredText;
      return {
        text: iconId ? stripLeadingEmojiFallback(configuredText) : configuredText,
        fallbackText,
        style: typeof config["menu_style_" + key] === "string"
          ? (["primary", "success", "danger"].includes(String(config["menu_style_" + key])) ? String(config["menu_style_" + key]) : undefined)
          : defaultStyle,
        ...(iconId ? { icon_custom_emoji_id: iconId } : {}),
      };
    };
    const buttons: MenuButton[][] = [
      [menuButton("🧩 ساخت پک ایموجی", "newpack", "success"), menuButton("📥 دانلود پک", "getpack", "primary")],
      [menuButton("🔗 ادغام پک منبع", "mergepack", "primary"), menuButton("🎞 دریافت فایل TGS", "getsticker", "primary")],
       [menuButton("🎭 تبدیل پک به استیکر", "convertpack", "primary"), menuButton("🔎 تحلیل فایل TGS", "analyzetgs", "primary")],
       [menuButton("🖼 تبدیل PNG به SVG", "png2svg", "primary")],
      [menuButton("🗂 پک‌های من", "mypacks", "primary"), menuButton("📊 آمار من", "stats", "primary")],
      [menuButton("📈 وضعیت عملیات", "status", "primary"), menuButton("✅ پایان ساخت پک", "done", "success")],
      [menuButton("❌ لغو عملیات", "cancel", "danger"), menuButton("❔ راهنما", "help", "primary")],
      ...(chatId === OWNER_ID ? [
        [menuButton("🧩 ویرایش بات", "editor", "primary"), menuButton("📣 ساخت پست کانال", "post", "success")],
        [menuButton("📡 انتخاب کانال", "choosechannel", "primary"), menuButton("🛡 مدیریت مدیران", "admins", "primary")],
        [menuButton("👥 کاربران مجاز", "users", "primary"), menuButton("✍️ ویرایش متن‌ها", "texts", "primary")],
        [menuButton("⚙️ راه‌اندازی بات", "setup", "success")],
        [menuButton("🎨 باز کردن مینی‌اپ", "studio", "primary"), menuButton("📂 جایگزینی فایل Studio", "studiohtml", "success")],
        [menuButton("🎭 تبدیل ایموجی به استیکر", "tosticker", "primary")],
      ] : []),
    ];
    const keyboard = buttons.map(row => row.map(({ text, style, icon_custom_emoji_id }) => ({
      text, style, ...(icon_custom_emoji_id ? { icon_custom_emoji_id } : {}),
    })));
    const fallbackKeyboard = buttons.map(row => row.map(({ fallbackText, style }) => ({ text: fallbackText, style })));
    try {
      await telegram(this.env.BOT_TOKEN, "sendMessage", {
        chat_id: chatId, text: welcome,
        ...(customEntities.length ? { entities: customEntities } : {}),
        reply_markup: { keyboard, resize_keyboard: true, is_persistent: true },
      });
    } catch (error) {
      console.error("Emoji World premium menu send failed; retrying plain menu", error);
      await telegram(this.env.BOT_TOKEN, "sendMessage", {
        chat_id: chatId, text: welcome,
        reply_markup: { keyboard: fallbackKeyboard, resize_keyboard: true, is_persistent: true },
      });
    }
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
      await telegram(this.env.BOT_TOKEN, "sendMessage", { chat_id: chatId, text: value, ...(entities.length ? { entities } : {}), disable_web_page_preview: true });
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
