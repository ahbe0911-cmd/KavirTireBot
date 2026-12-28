"""Kavir Tire purchase assistant: stock alerts and official-shop handoff."""
import json
import logging
import os
import re
import sqlite3
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from datetime import datetime
from zoneinfo import ZoneInfo

SHOP = "https://kavirtire.ir/esale"
SIZES = ("165/65R13", "175/70R13", "185/60R14", "185/65R14", "195/60R15", "205/55R16")
TRANS = str.maketrans("۰۱۲۳۴۵۶۷۸۹٠١٢٣٤٥٦٧٨٩", "01234567890123456789")
LABEL = {"available": "🟢 موجود (گزارش‌شده)", "unavailable": "🔴 ناموجود (گزارش‌شده)", "unknown": "⚪ نامشخص"}
FRESH_SECONDS = 1800
log = logging.getLogger("kavir-bot")

def normalize_size(value):
    s = str(value).translate(TRANS).upper().replace(" ", "").replace("-", "R")
    match = re.fullmatch(r"(\d{3})/(\d{2})R(\d{2})", s)
    if not match:
        raise ValueError("قالب صحیح، مثلاً 185/65R14")
    width, ratio, rim = map(int, match.groups())
    if not (125 <= width <= 355 and 20 <= ratio <= 90 and 12 <= rim <= 24):
        raise ValueError("اندازه نامعتبر است.")
    return s

def parse_price(value):
    if value is None or value == "":
        return None
    value = str(value).translate(TRANS).replace(",", "").replace("٬", "").strip()
    if not re.fullmatch(r"[0-9]{1,10}", value) or int(value) <= 0:
        raise ValueError("قیمت باید عدد صحیح مثبت، به تومان باشد.")
    return int(value)

def fa_time(ts):
    return datetime.fromtimestamp(ts, ZoneInfo("Asia/Tehran")).strftime("%Y-%m-%d %H:%M")

def button(text, data=None, url=None):
    item = {"text": text}
    item["url" if url else "callback_data"] = url or data
    return item

def markup(*rows):
    return {"inline_keyboard": list(rows)}

MENU = markup(
    [button("🔎 موجودی سایزها", "stock"), button("🔔 اعلان‌های من", "watches")],
    [button("➕ انتخاب سایز", "pick"), button("🛒 فروشگاه رسمی", url=SHOP)],
    [button("ℹ️ راهنمای خرید", "help")],
)

class Store:
    def __init__(self, path):
        self.path = str(path)
        Path(self.path).parent.mkdir(parents=True, exist_ok=True)
        with self.connect() as db:
            db.executescript("""
                PRAGMA journal_mode=WAL;
                CREATE TABLE IF NOT EXISTS watches(chat INTEGER, size TEXT, PRIMARY KEY(chat,size));
                CREATE TABLE IF NOT EXISTS stocks(size TEXT PRIMARY KEY, status TEXT NOT NULL, price INTEGER, observed INTEGER NOT NULL, source TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS outbox(id INTEGER PRIMARY KEY AUTOINCREMENT, chat INTEGER NOT NULL, size TEXT NOT NULL, observed INTEGER NOT NULL, price INTEGER, source TEXT NOT NULL, attempts INTEGER DEFAULT 0, next_try INTEGER DEFAULT 0);
            """)
    @contextmanager
    def connect(self):
        db = sqlite3.connect(self.path, timeout=15)
        db.row_factory = sqlite3.Row
        try:
            with db:
                yield db
        finally:
            db.close()
    def watch(self, chat, size):
        with self.connect() as db:
            db.execute("INSERT OR IGNORE INTO watches VALUES (?,?)", (chat, size))
    def unwatch(self, chat, size):
        with self.connect() as db:
            db.execute("DELETE FROM watches WHERE chat=? AND size=?", (chat, size))
            db.execute("DELETE FROM outbox WHERE chat=? AND size=?", (chat, size))
    def forget(self, chat):
        with self.connect() as db:
            db.execute("DELETE FROM watches WHERE chat=?", (chat,))
            db.execute("DELETE FROM outbox WHERE chat=?", (chat,))
    def watches(self, chat):
        with self.connect() as db:
            return [r["size"] for r in db.execute("SELECT size FROM watches WHERE chat=? ORDER BY size", (chat,))]
    def stocks(self):
        with self.connect() as db:
            return {r["size"]: dict(r) for r in db.execute("SELECT * FROM stocks")}
    def update_many(self, entries, source, now=None):
        now = int(time.time()) if now is None else int(now)
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            for size, status, price in entries:
                old = db.execute("SELECT status FROM stocks WHERE size=?", (size,)).fetchone()
                db.execute("INSERT INTO stocks VALUES(?,?,?,?,?) ON CONFLICT(size) DO UPDATE SET status=excluded.status,price=excluded.price,observed=excluded.observed,source=excluded.source",
                           (size, status, price, now, source))
                if status != "available":
                    db.execute("DELETE FROM outbox WHERE size=?", (size,))
                if status == "available" and (old is None or old["status"] != "available"):
                    db.execute("INSERT INTO outbox(chat,size,observed,price,source) SELECT chat,?,?,?,? FROM watches WHERE size=?",
                               (size, now, price, source, size))
    def due(self, now=None):
        now = int(time.time()) if now is None else int(now)
        with self.connect() as db:
            db.execute("DELETE FROM outbox WHERE observed<?", (now-FRESH_SECONDS,))
            return [dict(r) for r in db.execute("SELECT * FROM outbox WHERE next_try<=? ORDER BY id LIMIT 20", (now,))]
    def done(self, job):
        with self.connect() as db:
            db.execute("DELETE FROM outbox WHERE id=?", (job,))
    def retry(self, job, seconds):
        with self.connect() as db:
            db.execute("UPDATE outbox SET attempts=attempts+1,next_try=? WHERE id=?", (int(time.time())+seconds, job))

def parse_feed(body):
    """Documented adapter schema; only use with an authorized source."""
    obj = json.loads(body)
    if not isinstance(obj, dict) or not isinstance(obj.get("products"), list):
        raise ValueError("invalid feed")
    products = obj["products"]
    if len(products) > 500:
        raise ValueError("too many products")
    seen = set()
    result = []
    for row in products:
        if not isinstance(row, dict):
            raise ValueError("invalid row")
        size = normalize_size(row["size"])
        status = row["status"]
        if status not in LABEL or size in seen:
            raise ValueError("invalid status/duplicate size")
        seen.add(size)
        result.append((size, status, parse_price(row.get("price_toman"))))
    return result

def status_text(size, stocks, now=None):
    now = int(time.time()) if now is None else int(now)
    row = stocks.get(size)
    if not row:
        return f"{size} — ⚪ هنوز بررسی نشده"
    stale = now - row["observed"] > FRESH_SECONDS
    state = "⚪ قدیمی؛ نیاز به بررسی مجدد" if stale else LABEL[row["status"]]
    price = f" | {row['price']:,} تومان" if row["price"] and not stale else ""
    return f"{size} — {state}{price}\n   {fa_time(row['observed'])} (تهران) · {row['source']}"

class ApiError(Exception):
    def __init__(self, code, retry_after=0):
        self.code = code
        self.retry_after = retry_after
        super().__init__(f"Telegram error {code}")

class Telegram:
    def __init__(self, token):
        if not re.fullmatch(r"\d+:[A-Za-z0-9_-]+", token):
            raise ValueError("TELEGRAM_BOT_TOKEN invalid")
        self.base = f"https://api.telegram.org/bot{token}/"
    def call(self, method, **params):
        req = urllib.request.Request(self.base+method, data=json.dumps(params).encode(), headers={"Content-Type": "application/json"}, method="POST")
        try:
            with urllib.request.urlopen(req, timeout=45) as res:
                obj = json.load(res)
        except urllib.error.HTTPError as ex:
            try:
                obj = json.loads(ex.read(65536))
                delay = int(obj.get("parameters", {}).get("retry_after", 0))
            except Exception:
                delay = 0
            raise ApiError(ex.code, delay) from None
        except (urllib.error.URLError, TimeoutError, ValueError, OSError):
            raise ApiError(503) from None
        if not obj.get("ok"):
            raise ApiError(obj.get("error_code", 500))
        return obj["result"]
    def send(self, chat, text, keyboard=None):
        p = {"chat_id":chat, "text":text, "link_preview_options":{"is_disabled":True}}
        if keyboard:
            p["reply_markup"] = keyboard
        return self.call("sendMessage", **p)

def parse_ids(x):
    return {int(i.strip()) for i in x.split(",") if i.strip()}

@dataclass
class Config:
    admins: set
    allowed: set
    public: bool = False
    feed_url: str = ""
    interval: int = 300

class Bot:
    def __init__(self, api, store, config):
        self.api = api
        self.store = store
        self.config = config
        self.last_poll = 0
        self.last_feed = 0
        self.feed_state = "disabled" if not config.feed_url else "waiting"
        self.stop = threading.Event()

    def permitted(self, uid):
        return self.config.public or uid in (self.config.admins | self.config.allowed)

    def send(self, chat, text, keyboard=MENU):
        self.api.send(chat, text, keyboard)

    def help(self, chat):
        self.send(chat, "🛞 دستیار خرید لاستیک | کافی نت جوان\n\n۱. سایز دقیق تایر را مطابق نوشته روی لاستیک/دفترچه خودرو انتخاب کنید.\n۲. در صورت گزارش موجودی، اعلان دریافت می‌کنید.\n۳. از دکمه فروشگاه رسمی وارد سامانه شوید؛ حساب، مدارک، تأیید و پرداخت فقط در خود سامانه انجام شود.\n\nاین ربات وابسته به شرکت کویر تایر نیست و موجودی یا تخصیص خرید را تضمین نمی‌کند.")

    def show_stock(self, chat):
        items = self.store.stocks()
        sizes = sorted(set(SIZES) | set(items) | set(self.store.watches(chat)))
        lines = [status_text(size, items) for size in sizes[:25]]
        source = "منبع خودکار تأییدشده: فعال" if self.config.feed_url and self.feed_state == "ok" else "منبع خودکار فعال/تأیید نشده؛ فقط گزارش‌های مدیر ممکن است نمایش داده شود."
        self.send(chat, "📋 گزارش موجودی\n"+source+"\n\n"+"\n".join(lines)+"\n\nموجودی لحظه‌ای ممکن است تغییر کند. سایزهای بدون گزارش، صرفاً نمونه انتخاب هستند.")

    def show_watches(self, chat):
        items = self.store.watches(chat)
        if not items:
            self.send(chat, "هنوز سایزی انتخاب نکرده‌اید.", markup([button("➕ انتخاب سایز", "pick")], [button("🏠 منو", "menu")]))
            return
        rows = [[button("حذف "+s, "unwatch:"+s)] for s in items]
        rows.append([button("➕ افزودن", "pick"), button("🏠 منو", "menu")])
        self.send(chat, "🔔 سایزهای تحت نظر:\n"+"\n".join(items), markup(*rows))

    def pick(self, chat):
        sizes = sorted(set(SIZES) | set(self.store.stocks()))
        rows = [[button(s, "watch:"+s) for s in sizes[i:i+2]] for i in range(0, min(len(sizes), 24), 2)]
        rows.append([button("🏠 منو", "menu")])
        self.send(chat, "سایز موردنظر را انتخاب کنید. برای سایز دیگر، دستور /watch 185/65R14 را بفرستید.\nاین فهرست تضمین تولید یا موجودی نیست.", markup(*rows))

    def watch(self, chat, size):
        size = normalize_size(size)
        items = self.store.watches(chat)
        if size not in items and len(items) >= 20:
            self.send(chat, "حداکثر ۲۰ سایز؛ ابتدا یکی را حذف کنید.")
            return
        self.store.watch(chat, size)
        self.send(chat, "✅ اعلان سایز "+size+" فعال شد.\n"+status_text(size, self.store.stocks()))

    def admin(self, chat):
        self.send(chat, "🛠 مدیریت\n\n/set 185/65R14 available 2500000\n/set 185/65R14 unavailable\n/set 185/65R14 unknown\n\nقیمت اختیاری و به تومان است. فقط موجودی واقعی مشاهده‌شده را ثبت کنید.\nوضعیت منبع خودکار: "+self.feed_state)

    def on_update(self, upd):
        cb = upd.get("callback_query")
        msg = cb.get("message", {}) if cb else upd.get("message", {})
        actor = cb.get("from", {}) if cb else msg.get("from", {})
        uid = actor.get("id")
        chat = msg.get("chat", {}).get("id")
        if not chat or not uid or msg.get("chat", {}).get("type") != "private":
            return
        if cb:
            try:
                self.api.call("answerCallbackQuery", callback_query_id=cb["id"])
            except ApiError:
                pass
        txt = cb.get("data", "") if cb else msg.get("text", "").strip()
        if not txt:
            return
        command, _, args = txt.partition(" ")
        command = command.split("@", 1)[0].lower()
        if command == "/myid":
            self.api.send(chat, f"شناسه تلگرام شما: {uid}")
            return
        if not self.permitted(uid):
            self.api.send(chat, "🔒 این ربات خصوصی است. شناسه خود را با /myid دریافت کنید و به مدیر بدهید.")
            return
        try:
            if command in ("/start", "/menu", "menu"):
                self.send(chat, "🛞 کافی نت جوان | دستیار خرید کویر تایر\nسایز دلخواه را انتخاب کنید تا گزارش موجودی را دریافت کنید.")
            elif command in ("/help", "help"):
                self.help(chat)
            elif command in ("/stock", "stock"):
                self.show_stock(chat)
            elif command in ("/watches", "watches"):
                self.show_watches(chat)
            elif command in ("pick", "/pick"):
                self.pick(chat)
            elif command == "/watch":
                self.watch(chat, args)
            elif command.startswith("watch:"):
                self.watch(chat, command.split(":",1)[1])
            elif command == "/unwatch" or command.startswith("unwatch:"):
                size = normalize_size(args if command == "/unwatch" else command.split(":",1)[1])
                self.store.unwatch(chat, size)
                self.show_watches(chat)
            elif command == "/forget":
                self.store.forget(chat)
                self.send(chat, "تمام اشتراک‌ها و اعلان‌های در انتظار شما حذف شد.")
            elif command == "/admin" and uid in self.config.admins:
                self.admin(chat)
            elif command == "/set" and uid in self.config.admins:
                parts = args.split()
                if len(parts) not in (2,3) or parts[1] not in LABEL:
                    raise ValueError("قالب: /set 185/65R14 available 2500000")
                size, status = normalize_size(parts[0]), parts[1]
                price = parse_price(parts[2]) if len(parts) == 3 else None
                self.store.update_many([(size,status,price)], "گزارش مدیر")
                self.send(chat, "ثبت شد.\n"+status_text(size,self.store.stocks()))
            else:
                self.send(chat, "از منوی ربات استفاده کنید؛ /help")
        except ValueError as ex:
            self.send(chat, "⚠️ "+str(ex))

    def polling(self):
        offset = None
        delay = 2
        while not self.stop.is_set():
            try:
                params = {"timeout":25,"allowed_updates":["message","callback_query"]}
                if offset is not None:
                    params["offset"] = offset
                updates = self.api.call("getUpdates", **params)
                self.last_poll = time.time()
                delay = 2
                for upd in updates:
                    try:
                        self.on_update(upd)
                    except ApiError as ex:
                        log.warning("Response delivery error %s", ex.code)
                    except Exception:
                        log.error("Update processing failed")
                    offset = upd["update_id"] + 1
            except ApiError as ex:
                log.warning("Polling error %s", ex.code)
                wait = max(delay, ex.retry_after)
                self.stop.wait(wait)
                delay = min(delay*2, 120)

    def sender(self):
        while not self.stop.is_set():
            for job in self.store.due():
                if self.stop.is_set():
                    break
                price = f"\nقیمت گزارش‌شده: {job['price']:,} تومان" if job["price"] else ""
                msg = f"🟢 گزارش شارژ موجودی\nسایز: {job['size']}{price}\nمنبع: {job['source']}\nزمان گزارش: {fa_time(job['observed'])} تهران\n\nموجودی را در سامانه رسمی بررسی کنید؛ خرید تضمین‌شده نیست."
                try:
                    self.api.send(job["chat"], msg, markup([button("🛒 بررسی و خرید در فروشگاه",url=SHOP)]))
                    self.store.done(job["id"])
                except ApiError as ex:
                    if ex.code == 403:
                        self.store.forget(job["chat"])
                    else:
                        self.store.retry(job["id"], max(ex.retry_after, min(300, 15*(2**min(5,job["attempts"])))))
                self.stop.wait(0.1)
            self.stop.wait(2)

    def feed(self):
        # Only a verified, permitted HTTPS source configured by the operator.
        interval = self.config.interval
        wait = interval
        while not self.stop.is_set():
            try:
                req = urllib.request.Request(self.config.feed_url, headers={"Accept":"application/json","User-Agent":"JavanTireNotifier/0.1 (availability alerts)"})
                with urllib.request.urlopen(req, timeout=15) as response:
                    if urllib.parse.urlsplit(response.geturl()).scheme != "https":
                        raise ValueError("feed is not HTTPS")
                    raw = response.read(500001)
                    if len(raw) > 500000:
                        raise ValueError("feed too large")
                entries = parse_feed(raw)
                self.store.update_many(entries, "منبع پیکربندی‌شده")
                self.feed_state = "ok"
                self.last_feed = time.time()
                wait = interval
            except urllib.error.HTTPError as ex:
                self.feed_state = f"http {ex.code}"
                if ex.code in (401,403):
                    log.warning("Feed access denied; automatic feed disabled until restart/config review")
                    return
                wait = min(max(interval,wait*2),3600)
                if ex.code == 429:
                    try:
                        wait = max(wait,int(ex.headers.get("Retry-After","0")))
                    except ValueError:
                        pass
            except Exception:
                self.feed_state = "error"
                wait = min(max(interval,wait*2),3600)
                log.warning("Feed unavailable or invalid; no stock changes assumed")
            self.stop.wait(wait)

def serve(bot, port):
    class Health(BaseHTTPRequestHandler):
        def do_GET(self):
            if self.path not in ("/", "/health"):
                self.send_error(404)
                return
            healthy = bot.last_poll > 0 and time.time()-bot.last_poll < 180
            data = json.dumps({"service":"kavir-tire-assistant","telegram":"ok" if healthy else "waiting_or_unreachable","stock_source":bot.feed_state}).encode()
            self.send_response(200 if self.path=="/" or healthy else 503)
            self.send_header("Content-Type","application/json")
            self.send_header("Content-Length",str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        def log_message(self, fmt, *args):
            pass
    return ThreadingHTTPServer(("0.0.0.0",port),Health)

def main():
    logging.basicConfig(level=logging.INFO,format="%(asctime)s %(levelname)s %(message)s")
    token = os.environ.get("TELEGRAM_BOT_TOKEN","")
    if not token:
        raise SystemExit("Set TELEGRAM_BOT_TOKEN in your host's secret variables.")
    admins = parse_ids(os.getenv("ADMIN_IDS",""))
    if not admins:
        log.warning("No admin configured: set ADMIN_IDS after obtaining your numeric ID with /myid.")
    config = Config(admins,parse_ids(os.getenv("ALLOWED_USER_IDS","")),bool(admins) and os.getenv("PUBLIC_BOT","0")=="1",os.getenv("STOCK_FEED_URL","").strip(),max(120,int(os.getenv("CHECK_INTERVAL","300"))))
    if config.feed_url and urllib.parse.urlsplit(config.feed_url).scheme != "https":
        raise SystemExit("STOCK_FEED_URL must be an authorized HTTPS URL.")
    store = Store(os.getenv("DB_PATH","data/bot.sqlite3"))
    bot = Bot(Telegram(token),store,config)
    workers = [bot.polling,bot.sender] + ([bot.feed] if config.feed_url else [])
    for run in workers:
        threading.Thread(target=run,daemon=True).start()
    port = int(os.getenv("PORT") or os.getenv("SERVER_PORT") or "8080")
    server = serve(bot,port)
    log.info("Started on port %s; source=%s",port,bot.feed_state)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        bot.stop.set()
        server.server_close()

if __name__ == "__main__":
    main()
