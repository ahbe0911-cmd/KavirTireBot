// SQLite-backed state. Each Durable Object is one independent bot deployment.
export const FRESH_SECONDS = 1800;
export const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS watches (chat INTEGER NOT NULL, size TEXT NOT NULL, PRIMARY KEY(chat,size))",
  "CREATE INDEX IF NOT EXISTS watches_size ON watches(size)",
  "CREATE TABLE IF NOT EXISTS stocks (size TEXT PRIMARY KEY, status TEXT NOT NULL, price INTEGER, observed INTEGER NOT NULL, source TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS outbox (id INTEGER PRIMARY KEY AUTOINCREMENT, chat INTEGER NOT NULL, size TEXT NOT NULL, observed INTEGER NOT NULL, price INTEGER, source TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_try INTEGER NOT NULL DEFAULT 0)",
  "CREATE INDEX IF NOT EXISTS outbox_due ON outbox(next_try,id)",
  "CREATE INDEX IF NOT EXISTS outbox_chat_size ON outbox(chat,size)",
  "CREATE TABLE IF NOT EXISTS updates (id INTEGER PRIMARY KEY, done INTEGER NOT NULL DEFAULT 0, lease_until INTEGER NOT NULL, received INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
];
export class Store {
  constructor(sql, transactionSync) {
    this.sql = sql;
    this.tx = transactionSync;
    for (const q of SCHEMA) this.sql.exec(q);
  }
  rows(q, ...args) { return this.sql.exec(q, ...args).toArray(); }
  first(q, ...args) { return this.rows(q, ...args)[0] ?? null; }
  getMeta() { return Object.fromEntries(this.rows("SELECT key,value FROM meta").map(r => [r.key,r.value])); }
  setMeta(values) {
    this.tx(() => {
      for (const [key,value] of Object.entries(values))
        this.sql.exec("INSERT INTO meta VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",key,String(value));
    });
  }
  watches(chat) { return this.rows("SELECT size FROM watches WHERE chat=? ORDER BY size",chat).map(x=>x.size); }
  stock(size) { return this.first("SELECT * FROM stocks WHERE size=?",size); }
  stocks() { return this.rows("SELECT * FROM stocks ORDER BY size LIMIT 500"); }
  watch(chat,size) {
    return this.tx(() => {
      if (this.first("SELECT 1 FROM watches WHERE chat=? AND size=?",chat,size)) return true;
      if (this.first("SELECT COUNT(*) AS n FROM watches WHERE chat=?",chat).n >= 20) return false;
      this.sql.exec("INSERT INTO watches VALUES (?,?)",chat,size);
      return true;
    });
  }
  unwatch(chat,size) {
    this.tx(() => {
      this.sql.exec("DELETE FROM watches WHERE chat=? AND size=?",chat,size);
      this.sql.exec("DELETE FROM outbox WHERE chat=? AND size=?",chat,size);
    });
  }
  forget(chat) {
    this.tx(() => {
      this.sql.exec("DELETE FROM watches WHERE chat=?",chat);
      this.sql.exec("DELETE FROM outbox WHERE chat=?",chat);
    });
  }
  updateMany(entries,source,now) {
    this.tx(() => {
      for (const [size,status,price] of entries) {
        const old = this.stock(size);
        this.sql.exec("INSERT INTO stocks VALUES (?,?,?,?,?) ON CONFLICT(size) DO UPDATE SET status=excluded.status,price=excluded.price,observed=excluded.observed,source=excluded.source",
          size,status,price,now,source);
        if (status !== "available") {
          this.sql.exec("DELETE FROM outbox WHERE size=?",size);
        } else if (!old || old.status !== "available") {
          this.sql.exec("INSERT INTO outbox(chat,size,observed,price,source) SELECT chat,?,?,?,? FROM watches WHERE size=?",
            size,now,price,source,size);
        }
      }
    });
  }
  claimUpdate(id,now) {
    return this.tx(() => {
      const old = this.first("SELECT done,lease_until FROM updates WHERE id=?",id);
      if (old?.done) return "done";
      if (old && old.lease_until > now) return "busy";
      this.sql.exec("INSERT INTO updates(id,done,lease_until,received) VALUES (?,0,?,?) ON CONFLICT(id) DO UPDATE SET lease_until=excluded.lease_until",id,now+90,now);
      return "claimed";
    });
  }
  finishUpdate(id) { this.sql.exec("UPDATE updates SET done=1,lease_until=0 WHERE id=?",id); }
  releaseUpdate(id) { this.sql.exec("UPDATE updates SET lease_until=0 WHERE id=? AND done=0",id); }
  due(now,limit=8) {
    return this.tx(() => {
      this.sql.exec("DELETE FROM outbox WHERE observed<?",now-FRESH_SECONDS);
      const jobs = this.rows("SELECT * FROM outbox WHERE next_try<=? ORDER BY id LIMIT ?",now,limit);
      for (const job of jobs) this.sql.exec("UPDATE outbox SET next_try=? WHERE id=?",now+120,job.id);
      return jobs;
    });
  }
  isPending(id) { return Boolean(this.first("SELECT 1 FROM outbox WHERE id=?",id)); }
  done(id) { this.sql.exec("DELETE FROM outbox WHERE id=?",id); }
  retry(id,seconds,now) { this.sql.exec("UPDATE outbox SET attempts=attempts+1,next_try=? WHERE id=?",now+seconds,id); }
  cleanup(now) { this.sql.exec("DELETE FROM updates WHERE received<?",now-7*86400); }
}
