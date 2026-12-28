// Telegram bot, deliberately independent of Kavir Tire. No credentials or payment collection.
import { FRESH_SECONDS } from "./store.mjs";
export const SHOP="https://kavirtire.ir/esale";
const SIZES=["165/65R13","175/70R13","185/60R14","185/65R14","195/60R15","205/55R16"];
const LABEL={available:"🟢 موجود (گزارش‌شده)",unavailable:"🔴 ناموجود (گزارش‌شده)",unknown:"⚪ نامشخص"};
const encoder=new TextEncoder();
const now=()=>Math.floor(Date.now()/1000);
const faNum = x=>String(x).replace(/[۰-۹٠-٩]/g,c=>String("۰۱۲۳۴۵۶۷۸۹٠١٢٣٤٥٦٧٨٩".indexOf(c)%10));
export function normalizeSize(v) {
  const s=faNum(v).toUpperCase().replace(/\s/g,"").replace(/-/g,"R");
  const m=/^(\d{3})\/(\d{2})R(\d{2})$/.exec(s);
  if (!m || +m[1]<125 || +m[1]>355 || +m[2]<20 || +m[2]>90 || +m[3]<12 || +m[3]>24)
    throw new InputError("قالب صحیح، مثلاً 185/65R14");
  return s;
}
class InputError extends Error {}
export function parsePrice(v) {
  if(v===null || v===undefined || v==="") return null;
  const s=faNum(v).replace(/[,٬]/g,"").trim();
  if(!/^\d{1,10}$/.test(s) || +s<=0) throw new InputError("قیمت باید عدد صحیح مثبت به تومان باشد.");
  return +s;
}
const validStatus=v=>Object.hasOwn(LABEL,v);
const STATUS_ALIASES=new Map([["available","available"],["unavailable","unavailable"],["unknown","unknown"],["موجود","available"],["ناموجود","unavailable"],["نامشخص","unknown"]]);
export function parseBulkReport(value) {
  const lines=String(value).trim().split(/\r?\n/).map(x=>x.trim()).filter(Boolean);
  if(!lines.length||lines.length>20)throw new InputError("هر گزارش باید شامل ۱ تا ۲۰ خط باشد.");
  const seen=new Set();
  return lines.map((line,i)=>{
    try {
      const parts=line.split(/\s+/);
      if(parts.length<2||parts.length>3)throw new InputError("قالب: سایز وضعیت [قیمت]");
      const size=normalizeSize(parts[0]),status=STATUS_ALIASES.get(parts[1].toLowerCase());
      if(!status)throw new InputError("وضعیت باید موجود، ناموجود یا نامشخص باشد.");
      if(seen.has(size))throw new InputError("سایز تکراری است.");
      seen.add(size);
      const price=parsePrice(parts[2]);
      if(price!==null&&status!=="available")throw new InputError("قیمت را فقط برای موجود ثبت کنید.");
      return [size,status,price];
    }catch(err){if(err instanceof InputError)throw new InputError("خط "+(i+1)+": "+err.message);throw err;}
  });
}
const priceText=v=>Number(v).toLocaleString("fa-IR")+" تومان";
const tehranFormatter=new Intl.DateTimeFormat("fa-IR",{timeZone:"Asia/Tehran",year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",hourCycle:"h23"});
const timeText=ts=>tehranFormatter.format(new Date(ts*1000));
export function statusText(size,row,t=now()) {
  if(!row) return size+" — ⚪ هنوز بررسی نشده";
  const stale=t-row.observed>FRESH_SECONDS;
  return size+" — "+(stale?"⚪ قدیمی؛ نیاز به بررسی مجدد":LABEL[row.status])+
    (row.price && !stale?" | "+priceText(row.price):"")+"\n"+timeText(row.observed)+" تهران · "+row.source;
}
const btn=(text,data,url)=>url?{text,url}:{text,callback_data:data};
const markup=(...rows)=>({inline_keyboard:rows});
const MENU=markup([btn("🔎 موجودی سایزها","stock"),btn("🔔 اعلان‌های من","watches")],
  [btn("➕ انتخاب سایز","pick"),btn("🛒 فروشگاه رسمی",null,SHOP)],[btn("ℹ️ راهنمای خرید","help")]);
const ADMIN_MENU=markup(...MENU.inline_keyboard,[btn("🛠 مدیریت موجودی","admin")]);
const ADMIN_PANEL=markup([btn("⚡ ثبت سریع موجودی","admin_pick"),btn("📋 گزارش‌ها","stock")],
  [btn("🧾 ورود چند سایز","admin_bulk"),btn("🧪 تست اعلان","admin_test")],
  [btn("🛒 بررسی فروشگاه رسمی",null,SHOP)],[btn("🏠 منو","menu")]);
const BULK_HELP="🧾 برای ثبت هم‌زمان چند سایز، فرمان زیر را با اطلاعات واقعی فروشگاه جایگزین و ارسال کنید. قیمت فقط برای وضعیت موجود، به تومان و اختیاری است. هیچ نمونه‌ای به‌صورت پیش‌فرض ثبت نمی‌شود.\n\n/report\n185/65R14 موجود 2500000\n195/60R15 ناموجود\n205/55R16 نامشخص";
const inputIds=v=>new Set(String(v||"").split(",").map(x=>x.trim()).filter(x=>/^\d{1,16}$/.test(x)));
const asUserId=x=>Number.isSafeInteger(x)&&x>0?String(x):null;
const validToken=t=>typeof t==="string"&&/^\d{5,20}:[A-Za-z0-9_-]{25,100}$/.test(t);
// Keep the canonical Secret name, but support a configured existing Secret binding
// without reading, copying, renaming or exposing the actual value.
export function resolveBotConfig(env) {
  const alias=typeof env.TOKEN_BINDING_NAME==="string"?env.TOKEN_BINDING_NAME:"";
  return {TELEGRAM_BOT_TOKEN:env.TELEGRAM_BOT_TOKEN||(alias?env[alias]:undefined),
    PUBLIC_URL:env.PUBLIC_URL,PUBLIC_BOT:env.PUBLIC_BOT,ADMIN_IDS:env.ADMIN_IDS,
    ALLOWED_USER_IDS:env.ALLOWED_USER_IDS,STOCK_FEED_URL:env.STOCK_FEED_URL};
}

const sha=async s=>new Uint8Array(await crypto.subtle.digest("SHA-256",encoder.encode(s)));
const hex=b=>Array.from(b,x=>x.toString(16).padStart(2,"0")).join("");
export const secretFor=async token=>hex(await sha("kavir-telegram-webhook-v1:"+token));
async function equalSecret(a,b) {
  const [x,y]=await Promise.all([sha(a),sha(b)]);
  if(typeof crypto.subtle.timingSafeEqual==="function") return crypto.subtle.timingSafeEqual(x,y);
  let diff=0; for(let i=0;i<x.length;i++) diff|=x[i]^y[i];
  return diff===0;
}
export async function readJson(response,max=65536) {
  const n=Number(response.headers.get("content-length"));
  if(n>max) throw new Error("body too large");
  const reader=response.body?.getReader(); if(!reader) throw new Error("missing body");
  const decoder=new TextDecoder(); let bytes=0,body="";
  try {
    while(true) {
      const {value,done}=await reader.read(); if(done) break;
      bytes+=value.byteLength;
      if(bytes>max) {await reader.cancel();throw new Error("body too large");}
      body+=decoder.decode(value,{stream:true});
    }
    return JSON.parse(body+decoder.decode());
  } finally {reader.releaseLock();}
}
export class ApiError extends Error {
  constructor(code,delay=0) {super("Telegram API error "+code);this.code=code;this.retryAfter=delay;}
}
export function telegram(env,fetcher=fetch) {
  return async (method,params={})=>{
    if(!validToken(env.TELEGRAM_BOT_TOKEN)) throw new ApiError(401);
    try {
      const res=await fetcher("https://api.telegram.org/bot"+env.TELEGRAM_BOT_TOKEN+"/"+method,{
        method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(params),redirect:"error",signal:AbortSignal.timeout(8000)
      });
      let body;
      try {body=await readJson(res,131072);} catch {throw new ApiError(res.ok?502:res.status);}
      if(!res.ok || body.ok!==true) throw new ApiError(Number(body.error_code)||res.status||502,
        Math.min(3600,Math.max(0,Number(body.parameters?.retry_after)||0)));
      return body.result;
    } catch(err) {throw err instanceof ApiError?err:new ApiError(503);}
  };
}
export async function handleUpdate(upd,env,store,call) {
  const cb=upd.callback_query;
  const msg=cb?cb.message:upd.message, actor=cb?cb.from:msg?.from;
  const uid=asUserId(actor?.id),chat=msg?.chat?.id;
  if(!uid || !Number.isSafeInteger(chat) || chat<=0 || msg.chat.type!=="private" || String(chat)!==uid) return;
  if(cb && typeof cb.id==="string") {
    try {await call("answerCallbackQuery",{callback_query_id:cb.id});} catch {/* callback may have expired */}
  }
  const text=String(cb?cb.data||"":msg.text||"").trim();
  if(!text) return;
  const match=/^(\S+)(?:\s+([\s\S]*))?$/.exec(text);
  const command=match[1].split("@")[0].toLowerCase(),args=match[2]||"";
  const admins=inputIds(env.ADMIN_IDS),allowed=inputIds(env.ALLOWED_USER_IDS),isAdmin=admins.has(uid);
  const send=(message,keyboard=isAdmin?ADMIN_MENU:MENU)=>call("sendMessage",{chat_id:chat,text:message,
    link_preview_options:{is_disabled:true},...(keyboard?{reply_markup:keyboard}:{})});
  if(command==="/myid") {await send("شناسه تلگرام شما: "+uid,null);return;}
  if(command==="/forget") {await store.forget(chat);await send("تمام اشتراک‌ها و اعلان‌های در انتظار شما حذف شد.",null);return;}
  if(!isAdmin&&!allowed.has(uid)&&!(admins.size&&env.PUBLIC_BOT==="1")) {
    await send("🔒 این ربات خصوصی است. شناسه خود را با /myid دریافت کنید و به مدیر بدهید.",null);return;
  }
  const showWatches=async()=>{
    const items=await store.watches(chat);
    await send(items.length?"🔔 سایزهای تحت نظر:\n"+items.join("\n"):"هنوز سایزی انتخاب نکرده‌اید.",
      markup(...items.map(s=>[btn("حذف "+s,"unwatch:"+s)]),[btn("➕ انتخاب سایز","pick"),btn("🏠 منو","menu")]));
  };
  try {
    if(["/start","/menu","menu"].includes(command)) {
      await send("🛞 کافی نت جوان | دستیار خرید کویر تایر\nسایز موردنظر را انتخاب کنید؛ در صورت ثبت گزارش موجودی، اعلان می‌گیرید.");
    } else if(["/help","help"].includes(command)) {
      await send("🛞 دستیار خرید لاستیک | کافی نت جوان\n۱. سایز دقیق لاستیک را انتخاب کنید.\n۲. در صورت گزارش موجودی اعلان دریافت می‌کنید.\n۳. ورود، مدارک و پرداخت فقط در فروشگاه رسمی انجام شود.\n\nاین ربات مستقل است و موجودی یا خرید را تضمین نمی‌کند.");
    } else if(["/stock","stock"].includes(command)) {
      const found=await store.stocks(),m=Object.fromEntries(found.map(r=>[r.size,r]));
      const sizes=[...new Set([...SIZES,...await store.watches(chat),...found.map(r=>r.size)])].sort().slice(0,22);
      const meta=await store.getMeta();
      await send("📋 گزارش موجودی\n"+(env.STOCK_FEED_URL&&meta.feed_state==="ok"?"منبع پیکربندی‌شده فعال":"منبع خودکار تأییدشده فعال نیست؛ فقط گزارش مدیر")+
        "\n\n"+sizes.map(s=>statusText(s,m[s])).join("\n")+"\n\nموجودی تضمین نمی‌شود.");
    } else if(["/watches","watches"].includes(command)) {
      await showWatches();
    } else if(["pick","/pick"].includes(command)) {
      const sizes=[...new Set([...SIZES,...(await store.stocks()).map(r=>r.size)])].sort().slice(0,24);
      const rows=[];for(let i=0;i<sizes.length;i+=2)rows.push(sizes.slice(i,i+2).map(s=>btn(s,"watch:"+s)));
      await send("سایز موردنظر را انتخاب کنید. برای سایز دیگر: /watch 185/65R14\nفهرست تضمین تولید یا موجودی نیست.",markup(...rows,[btn("🏠 منو","menu")]));
    } else if(command==="/watch"||command.startsWith("watch:")) {
      const size=normalizeSize(command==="/watch"?args:command.slice(6));
      if(!await store.watch(chat,size)) {await send("حداکثر ۲۰ سایز؛ ابتدا یکی را حذف کنید.");return;}
      await send("✅ اعلان سایز "+size+" فعال شد.\n"+statusText(size,await store.stock(size)));
    } else if(command==="/unwatch"||command.startsWith("unwatch:")) {
      const size=normalizeSize(command==="/unwatch"?args:command.slice(8));
      await store.unwatch(chat,size);await showWatches();
    } else if(["/admin","admin"].includes(command)&&isAdmin) {
      const meta=await store.getMeta();
      await send("🛠 مدیریت موجودی | کافی نت جوان\n\nثبت سریع، ورود گروهی و آزمایش اعلان\nمنبع خودکار: "+(env.STOCK_FEED_URL?meta.feed_state||"waiting":"غیرفعال")+"\n\nفقط پس از مشاهده واقعی موجودی در منبع مجاز، گزارش ثبت کنید.",ADMIN_PANEL);
    } else if(command==="admin_pick"&&isAdmin) {
      const sizes=[...new Set([...SIZES,...(await store.stocks()).map(r=>r.size),...await store.watches(chat)])].sort().slice(0,24);
      const rows=[];
      for(let i=0;i<sizes.length;i+=2)rows.push(sizes.slice(i,i+2).map(size=>btn(size,"admin_size:"+size)));
      await send("سایز مورد بررسی را انتخاب کنید. برای سایر سایزها از /set یا ورود گروهی استفاده کنید.",markup(...rows,[btn("↩️ مدیریت","admin")]));
    } else if(command.startsWith("admin_size:")&&isAdmin&&cb) {
      const size=normalizeSize(command.slice("admin_size:".length));
      await send("سایز: "+size+"\n"+statusText(size,await store.stock(size))+"\nوضعیت واقعی مشاهده‌شده را انتخاب کنید.",
        markup([btn("🟢 موجود","admin_status:"+size+":available"),btn("🔴 ناموجود","admin_status:"+size+":unavailable")],
          [btn("⚪ نامشخص","admin_status:"+size+":unknown")],[btn("↩️ انتخاب سایز","admin_pick")]));
    } else if(command.startsWith("admin_status:")&&isAdmin&&cb) {
      const [,sizeRaw,status]=command.split(":");
      const size=normalizeSize(sizeRaw);
      if(!validStatus(status))throw new InputError("وضعیت نامعتبر");
      await send("تأیید گزارش دستی\nسایز: "+size+"\nوضعیت: "+LABEL[status]+"\nثبت بدون قیمت. این گزارش ممکن است برای مشترکان اعلان ارسال کند؛ فقط اگر واقعاً مشاهده کرده‌اید تأیید کنید.\nبرای ثبت قیمت: /set "+size+" "+status+" [قیمت]",
        markup([btn("✅ تأیید ثبت","admin_apply:"+size+":"+status+":"+now())],[btn("لغو","admin")]));
    } else if(command.startsWith("admin_apply:")&&isAdmin&&cb) {
      const [,sizeRaw,status,when]=command.split(":");
      const size=normalizeSize(sizeRaw),created=Number(when),t=now();
      if(!validStatus(status)||!Number.isSafeInteger(created)||created>t||t-created>180)
        throw new InputError("تأیید منقضی شده است؛ دوباره از مدیریت شروع کنید.");
      await store.updateMany([[size,status,null]],"گزارش دستی مدیر",t);
      await send("✅ گزارش ثبت شد.\n"+statusText(size,await store.stock(size)),ADMIN_PANEL);
    } else if(command==="admin_bulk"&&isAdmin) {
      await send(BULK_HELP,ADMIN_PANEL);
    } else if(command==="/report"&&isAdmin) {
      if(!args.trim()){await send(BULK_HELP,ADMIN_PANEL);return;}
      const entries=parseBulkReport(args);
      await store.updateMany(entries,"گزارش دستی مدیر",now());
      await send("✅ "+entries.length+" گزارش ثبت شد.\n"+entries.map(([size,state,price])=>size+" — "+LABEL[state]+(price?" | "+priceText(price):"")).join("\n"),ADMIN_PANEL);
    } else if(["/testalert","admin_test"].includes(command)&&isAdmin) {
      await send("🧪 پیام آزمایشی اعلان | کافی نت جوان\n✅ ارسال پیام تلگرام فعال است.\nاین پیام آزمایشی است و هیچ موجودی واقعی ثبت یا اعلام نشده است.",ADMIN_PANEL);
    } else if(command==="/set"&&isAdmin) {
      const a=args.trim().split(/\s+/);
      if((a.length!==2&&a.length!==3)||!validStatus(a[1])) throw new InputError("قالب: /set 185/65R14 available 2500000");
      const size=normalizeSize(a[0]);await store.updateMany([[size,a[1],parsePrice(a[2])]],"گزارش مدیر",now());
      await send("✅ ثبت شد.\n"+statusText(size,await store.stock(size)));
    } else {await send("از منوی ربات استفاده کنید؛ /help");}
  } catch(err) {if(err instanceof InputError) await send("⚠️ "+err.message);else throw err;}
}
export function parseFeed(obj) {
  if(!obj||!Array.isArray(obj.products)||obj.products.length>200) throw new Error("invalid feed");
  const seen=new Set();
  return obj.products.map(row=>{
    if(!row||typeof row!=="object")throw new Error("invalid feed");
    const size=normalizeSize(row.size);
    if(!validStatus(row.status)||seen.has(size))throw new Error("invalid feed");
    seen.add(size);return [size,row.status,parsePrice(row.price_toman)];
  });
}
async function ensureWebhook(env,store,call) {
  const t=now(),meta=await store.getMeta();
  const expected=new URL("/telegram/webhook",env.PUBLIC_URL).href;
  const fingerprint=hex(await sha("kavir-registration-v1:"+env.TELEGRAM_BOT_TOKEN));
  if(meta.webhook_fingerprint===fingerprint && Number(meta.webhook_next||0)>t) return meta.webhook_state==="ok";
  try {
    const info=await call("getWebhookInfo");
    if(info.url && info.url!==expected) {
      await store.setMeta({webhook_state:"existing_other_webhook",webhook_fingerprint:fingerprint,webhook_next:t+300});
      return false;
    }
    // Re-register to ensure the secret is correct. An unrelated existing webhook is never overwritten.
    const registered=await call("setWebhook",{url:expected,secret_token:await secretFor(env.TELEGRAM_BOT_TOKEN),
      allowed_updates:["message","callback_query"],max_connections:5,drop_pending_updates:false});
    if(registered!==true)throw new ApiError(502);
    await store.setMeta({webhook_state:"ok",webhook_checked:t,webhook_next:t+1800,webhook_fingerprint:fingerprint});
    return true;
  } catch(err) {
    await store.setMeta({webhook_state:err instanceof ApiError&&err.code===401?"invalid_token":"telegram_unreachable",webhook_fingerprint:fingerprint,webhook_next:t+300});
    console.warn(JSON.stringify({event:"webhook_registration_failed",code:err instanceof ApiError?err.code:500}));
    return false;
  }
}
async function checkFeed(env,store,fetcher) {
  const url=String(env.STOCK_FEED_URL||"").trim();
  if(!url)return;
  const key=hex(await sha("stock-feed:"+url)),t=now(),meta=await store.getMeta();
  if(meta.feed_key===key&&(meta.feed_state==="denied"||Number(meta.feed_next||0)>t))return;
  let state="error",wait=300;
  try {
    const u=new URL(url);
    if(u.protocol!=="https:"||u.username||u.password)throw new Error("invalid source");
    const res=await fetcher(u.href,{headers:{accept:"application/json"},redirect:"error",signal:AbortSignal.timeout(10000)});
    if(res.status===401||res.status===403)state="denied";
    else if(res.status===429)wait=Math.max(300,Math.min(3600,Number(res.headers.get("retry-after"))||300));
    else if(res.ok){const entries=parseFeed(await readJson(res,131072));await store.updateMany(entries,"منبع پیکربندی‌شده",t);state="ok";}
  } catch {/* No new status is assumed if source fails. */}
  await store.setMeta({feed_state:state,feed_key:key,feed_next:t+wait});
}
export async function runBackground(env,store,fetcher=fetch) {
  if(!validToken(env.TELEGRAM_BOT_TOKEN)) return;
  const call=telegram(env,fetcher),ready=await ensureWebhook(env,store,call);
  if(!ready)return;
  await checkFeed(env,store,fetcher);
  for(const job of await store.due(now(),5)) {
    if(!await store.isPending(job.id))continue;
    try {
      const text="🟢 گزارش شارژ موجودی\nسایز: "+job.size+(job.price?"\nقیمت گزارش‌شده: "+priceText(job.price):"")+
        "\nمنبع: "+job.source+"\nزمان: "+timeText(job.observed)+" تهران\n\nموجودی را در سامانه رسمی بررسی کنید؛ خرید تضمین‌شده نیست.";
      await call("sendMessage",{chat_id:job.chat,text,reply_markup:markup([btn("🛒 بررسی فروشگاه",null,SHOP)])});
      await store.done(job.id);
    } catch(err) {
      if(err instanceof ApiError && err.code===403)await store.forget(job.chat);
      else await store.retry(job.id,Math.max(err.retryAfter||0,Math.min(300,15*2**Math.min(5,job.attempts))),now());
      if(err instanceof ApiError&&err.code===429)break;
    }
  }
  await store.cleanup(now());
}
export async function route(request,env,store,arm,fetcher=fetch) {
  const u=new URL(request.url),tokenReady=validToken(env.TELEGRAM_BOT_TOKEN);
  const json=(obj,status=200)=>Response.json(obj,{status,headers:{"cache-control":"no-store"}});
  if(request.method==="GET"&&(u.pathname==="/"||u.pathname==="/health")){
    try {
      if(tokenReady)await arm();
      const meta=await store.getMeta();
      const fingerprint=tokenReady?hex(await sha("kavir-registration-v1:"+env.TELEGRAM_BOT_TOKEN)):"";
      const state=!tokenReady?"token_required":meta.webhook_fingerprint===fingerprint?meta.webhook_state||"pending":"pending";
      const live=state==="ok"&&now()-Number(meta.webhook_checked||0)<2400;
      return json({service:"kavir-tire-assistant",version:"0.3.0-cloudflare",storage:"sqlite",telegram:live?"ok":state==="ok"?"awaiting_check":state,
        admin_configured:inputIds(env.ADMIN_IDS).size>0,stock_source:env.STOCK_FEED_URL?meta.feed_state||"waiting":"disabled"});
    } catch {return json({service:"kavir-tire-assistant",storage:"unavailable"},503);}
  }
  if(u.pathname!=="/telegram/webhook")return json({error:"not found"},404);
  if(request.method!=="POST")return json({error:"method not allowed"},405);
  if(!tokenReady)return json({error:"not configured"},503);
  const header=request.headers.get("x-telegram-bot-api-secret-token");
  if(!header||header.length>256||!await equalSecret(header,await secretFor(env.TELEGRAM_BOT_TOKEN)))return json({error:"forbidden"},403);
  let update;
  try {update=await readJson(request);} catch {return json({error:"invalid JSON"},400);}
  if(!Number.isSafeInteger(update?.update_id)||update.update_id<0)return json({error:"invalid update"},400);
  let claimed=false;
  try {
    const claim=await store.claimUpdate(update.update_id,now());
    if(claim==="done")return json({ok:true});
    if(claim==="busy")return json({error:"retry"},503);
    claimed=true;
    await handleUpdate(update,env,store,telegram(env,fetcher));
    await store.finishUpdate(update.update_id);
    await arm();
    return json({ok:true});
  } catch(err) {
    if(claimed)try{await store.releaseUpdate(update.update_id);}catch{}
    console.warn(JSON.stringify({event:"update_failed",code:err instanceof ApiError?err.code:500}));
    return json({error:"retry"},503);
  }
}
