const defaults = {
  registration: true,
  approval: true,
  analysis: true,
  subtitles: true,
  translation: true,
  generation: true,
  fallback: true,
  notifyJobs: true,
  notifyMembers: true,
  notifyAI: true,
  monitor: true,
  model: "hydrogen",
  donation: "",
  daily: 12,
  parallel: 3,
};
export class Store {
  constructor(sql) {
    this.q = (query, ...args) => [...sql.exec(query, ...args)];
    this.one = (...args) => this.q(...args)[0];
    this.q(`
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY,value TEXT);
      CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY, name TEXT DEFAULT '', handle TEXT DEFAULT '', status TEXT DEFAULT 'new',
        lang TEXT DEFAULT 'fa',format TEXT DEFAULT 'srt',state TEXT DEFAULT '',expires INTEGER DEFAULT 0,
        created INTEGER DEFAULT 0, seen INTEGER DEFAULT 0, starts INTEGER DEFAULT 0, prior INTEGER DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS membership ON users(status,seen);
      CREATE TABLE IF NOT EXISTS folders(id INTEGER PRIMARY KEY AUTOINCREMENT,uid INTEGER,name TEXT,UNIQUE(uid,name));
      CREATE TABLE IF NOT EXISTS filing(uid INTEGER,video TEXT,folder INTEGER,PRIMARY KEY(uid,video));
      CREATE INDEX IF NOT EXISTS folder_items ON filing(folder);
      CREATE TABLE IF NOT EXISTS shelf (
        uid INTEGER,video TEXT,title TEXT,updated INTEGER,saved INTEGER DEFAULT 0,PRIMARY KEY(uid,video)
      );
      CREATE TABLE IF NOT EXISTS bot_groups(id INTEGER PRIMARY KEY,title TEXT,status TEXT DEFAULT 'pending',daily INTEGER DEFAULT 10);
      CREATE TABLE IF NOT EXISTS group_menus(id INTEGER PRIMARY KEY AUTOINCREMENT,chat INTEGER,owner INTEGER,video TEXT,thread INTEGER,created INTEGER);
      CREATE INDEX IF NOT EXISTS group_expiry ON group_menus(created);
      CREATE TABLE IF NOT EXISTS group_requests(job INTEGER PRIMARY KEY,chat INTEGER,owner INTEGER,thread INTEGER);
      CREATE TABLE IF NOT EXISTS received (id INTEGER PRIMARY KEY,created INTEGER);
      CREATE TABLE IF NOT EXISTS jobs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,uid INTEGER,video TEXT,title TEXT,mode TEXT,lang TEXT,format TEXT,
        question TEXT DEFAULT '',status TEXT DEFAULT 'queued',created INTEGER,started INTEGER DEFAULT 0,
        finished INTEGER DEFAULT 0,tries INTEGER DEFAULT 0,progress INTEGER DEFAULT 0,
        result TEXT DEFAULT '',tokens INTEGER DEFAULT 0
      );
      CREATE TRIGGER IF NOT EXISTS group_job_cleanup AFTER DELETE ON jobs BEGIN DELETE FROM group_requests WHERE job=OLD.id; END;
      CREATE INDEX IF NOT EXISTS queue ON jobs(status,id);
      CREATE INDEX IF NOT EXISTS activity ON jobs(uid,created);
      CREATE TABLE IF NOT EXISTS joined_members(uid INTEGER PRIMARY KEY, joined INTEGER);
      CREATE TABLE IF NOT EXISTS archived_counts(
        uid INTEGER, mode TEXT, grouped INTEGER, n INTEGER, PRIMARY KEY(uid,mode,grouped)
      );
      CREATE TRIGGER IF NOT EXISTS archive_success BEFORE DELETE ON jobs
        WHEN OLD.status='done' AND OLD.mode!='probe'
        BEGIN
          INSERT INTO archived_counts(uid,mode,grouped,n)
          SELECT CASE WHEN OLD.uid>0 THEN OLD.uid ELSE g.owner END,OLD.mode,OLD.uid<0,1
          FROM (SELECT 1) LEFT JOIN group_requests g ON g.job=OLD.id
          WHERE OLD.uid>0 OR g.owner>0
          ON CONFLICT(uid,mode,grouped) DO UPDATE SET n=n+1;
        END;
      CREATE TABLE IF NOT EXISTS articles(job INTEGER PRIMARY KEY,model TEXT,body TEXT);
      CREATE TABLE IF NOT EXISTS ratings(job INTEGER PRIMARY KEY,positive INTEGER);
      CREATE TRIGGER IF NOT EXISTS forget_article AFTER DELETE ON jobs BEGIN
        DELETE FROM articles WHERE job=OLD.id;
        DELETE FROM ratings WHERE job=OLD.id;
      END;
      CREATE TRIGGER IF NOT EXISTS unfile AFTER UPDATE OF saved ON shelf WHEN NEW.saved=0 BEGIN
        DELETE FROM filing WHERE uid=NEW.uid AND video=NEW.video;
      END;
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, created INTEGER NOT NULL,
        category TEXT NOT NULL, payload TEXT NOT NULL, pending INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS events_pending ON events(pending,id);
      CREATE INDEX IF NOT EXISTS events_date ON events(created);
      CREATE TRIGGER IF NOT EXISTS job_outcome AFTER UPDATE OF status ON jobs
        WHEN NEW.mode!='probe' AND NEW.status IN ('done','cancelled','failed') AND OLD.status IN ('queued','running')
        BEGIN
          INSERT INTO events(created,category,payload,pending) VALUES(NEW.finished,'job',
            json_object('uid',NEW.uid,'mode',NEW.mode,'status',NEW.status,'job',NEW.id),
            coalesce(json_extract((SELECT value FROM settings WHERE key='prefs'),'$.notifyJobs'),1));
        END;
      CREATE TABLE IF NOT EXISTS deferred (job INTEGER PRIMARY KEY,due INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS waiting ON deferred(due);
      CREATE TABLE IF NOT EXISTS text_delivery (job INTEGER PRIMARY KEY, payload TEXT NOT NULL);
      CREATE TRIGGER IF NOT EXISTS close_text_delivery AFTER UPDATE OF status ON jobs
        WHEN NEW.status IN ('done','cancelled','failed') BEGIN
          DELETE FROM text_delivery WHERE job=NEW.id;
        END;
      CREATE TABLE IF NOT EXISTS reading (ref TEXT PRIMARY KEY, expires INTEGER NOT NULL, payload TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS reading_expiry ON reading(expires);
      CREATE TABLE IF NOT EXISTS documents (ref TEXT PRIMARY KEY, expires INTEGER NOT NULL, payload TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS file_expiry ON documents(expires);
      CREATE TABLE IF NOT EXISTS notices (id INTEGER PRIMARY KEY AUTOINCREMENT,body TEXT,status TEXT,after_id INTEGER DEFAULT 0,
        ok INTEGER DEFAULT 0,failed INTEGER DEFAULT 0,created INTEGER);
    `);
  }
  get(k) {
    return JSON.parse(
      this.one("SELECT value FROM settings WHERE key=?", k)?.value ?? "null",
    );
  }
  set(k, v) {
    this.q("INSERT OR REPLACE INTO settings VALUES(?,?)", k, JSON.stringify(v));
  }
  prefs() {
    return { ...defaults, ...this.get("prefs") };
  }
  async migrate(env) {
    if (this.get("imported")) return;
    const kv = env.BOT_KV;
    const [
      ids,
      approval,
      registration,
      donation,
      model,
      fallback,
      analysis,
      subs,
    ] = await Promise.all(
      [
        "users",
        "setting_whitelist_mode",
        "setting_registration_mode",
        "donate_link",
        "ai_primary",
        "ai_fallback",
        "ai_enabled",
        "ai_subtitles",
      ].map((k) => kv.get(k)),
    );
    const valid = JSON.parse(ids || "[]")
      .map(Number)
      .filter((n) => Number.isSafeInteger(n) && n > 0);
    for (let i = 0; i < valid.length; i += 50) {
      const batch = valid.slice(i, i + 50);
      const data = await kv.get(
        batch.flatMap((id) => ["stats_" + id, "revoked_" + id]),
      );
      for (const id of batch) {
        let old = {};
        try {
          old = JSON.parse(data.get("stats_" + id) || "{}");
        } catch {}
        const status = data.get("revoked_" + id) ? "blocked" : "active";
        this.q(
          "INSERT OR IGNORE INTO users(id,name,handle,status,starts,prior) VALUES(?,?,?,?,?,?)",
          id,
          old.name || "",
          old.username || "",
          status,
          Number(old.startCount) || 0,
          Number(old.totalCount) || 0,
        );
      }
    }
    this.q(
      "INSERT OR REPLACE INTO users(id,name,status) VALUES(?, 'Admin','active')",
      Number(env.ADMIN_ID),
    );
    this.set("prefs", {
      ...defaults,
      approval: approval !== "off",
      registration: registration !== "closed",
      donation: /^https?:\/\//.test(donation || "") ? donation : "",
      fallback: fallback !== "off",
      analysis: analysis !== "off",
      subtitles: subs !== "off",
      model: ["hydrogen", "lite", "flash"].includes(model) ? model : "hydrogen",
    });
    this.set("imported", true);
  }
  user(id) {
    return this.one("SELECT * FROM users WHERE id=?", id);
  }
  touch(from, start, oldBlock = false) {
    const name = [from.first_name, from.last_name]
      .filter(Boolean)
      .join(" ")
      .slice(0, 85);
    const time = Date.now();
    this.q(
      `INSERT INTO users(id,name,handle,created,seen,starts,status) VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET name=excluded.name,handle=excluded.handle,seen=excluded.seen,starts=users.starts+excluded.starts`,
      from.id,
      name,
      from.username || "",
      time,
      time,
      Number(start),
      oldBlock ? "blocked" : "new",
    );
    return this.user(from.id);
  }
  state(id, value = "", ttl = 600000) {
    this.q(
      "UPDATE users SET state=?,expires=? WHERE id=?",
      value,
      Date.now() + ttl,
      id,
    );
  }
  grant(id, status) {
    const before = this.user(id)?.status;
    this.q(
      "INSERT INTO users(id,status) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status,state=''",
      id,
      status,
    );
    if (before !== status && (status === "pending" || status === "active")) {
      const now = Date.now();
      const pending = status === "pending";
      const first =
        !pending &&
        this.one(
          "INSERT OR IGNORE INTO joined_members VALUES(?,?) RETURNING uid",
          id,
          now,
        );
      if (pending || (first && before !== "blocked"))
        this.q(
          "INSERT INTO events(created,category,payload,pending) VALUES(?,?,?,?)",
          now,
          pending ? "pending" : "member",
          JSON.stringify({ uid: id }),
          Number(pending || this.prefs().notifyMembers),
        );
    }
    if (status !== "active")
      this.q(
        "UPDATE jobs SET status='cancelled',finished=? WHERE uid=? AND status IN ('running','queued')",
        Date.now(),
        id,
      );
  }
  visit(id, video, title) {
    this.q(
      `INSERT INTO shelf(uid,video,title,updated) VALUES(?,?,?,?)
      ON CONFLICT(uid,video) DO UPDATE SET title=excluded.title,updated=excluded.updated`,
      id,
      video,
      title,
      Date.now(),
    );
    this.q(
      "DELETE FROM shelf WHERE uid=? AND saved=0 AND video NOT IN (SELECT video FROM shelf WHERE uid=? ORDER BY updated DESC LIMIT 25)",
      id,
      id,
    );
  }
  day(id) {
    const tz = 12600000;
    const from = Math.floor((Date.now() + tz) / 86400000) * 86400000 - tz;
    return this.one(
      "SELECT count(*) n FROM jobs WHERE uid=? AND created>=? AND status IN ('done','running','queued') AND mode NOT IN ('sub','study','probe')",
      id,
      from,
    ).n;
  }
  active(uid) {
    return this.q(
      "SELECT * FROM jobs WHERE uid=? AND status IN ('running','queued') ORDER BY id",
      uid,
    );
  }
  estimate(mode) {
    const recent = this.q(
      "SELECT finished-started ms FROM jobs WHERE mode=? AND status='done' AND started>0 AND finished>started AND result!='file_id' AND result NOT LIKE '%_cache' ORDER BY id DESC LIMIT 25",
      mode,
    )
      .map((x) => x.ms)
      .sort((a, b) => a - b);
    if (recent.length < 5) return 0;
    return Math.ceil(recent[Math.floor(recent.length / 2)] / 1000);
  }
  enqueue(u, job, admin) {
    const tasks = this.active(u.id);
    if (
      tasks.some(
        (j) =>
          j.video === job.video &&
          j.mode === job.mode &&
          j.lang === job.lang &&
          j.format === job.format &&
          j.question === (job.question || ""),
      )
    )
      throw Error("DUPLICATE");
    if (
      tasks.length >= 3 ||
      this.one("SELECT count(*) n FROM jobs WHERE status='queued'").n >= 100
    )
      throw Error("BUSY");
    if (
      !admin &&
      !["sub", "study"].includes(job.mode) &&
      this.day(u.id) >= this.prefs().daily
    )
      throw Error("LIMIT");
    return this.one(
      "INSERT INTO jobs(uid,video,title,mode,lang,format,question,created) VALUES(?,?,?,?,?,?,?,?) RETURNING *",
      u.id,
      job.video,
      job.title,
      job.mode,
      job.lang,
      job.format,
      job.question || "",
      Date.now(),
    );
  }
  writePages(key, pages) {
    this.q(
      "INSERT OR REPLACE INTO reading VALUES(?,?,?)",
      key,
      Date.now() + 90 * 86400000,
      JSON.stringify(pages),
    );
  }
  readPages(key) {
    const row = this.one(
      "SELECT payload FROM reading WHERE ref=? AND expires>?",
      key,
      Date.now(),
    );
    return row ? JSON.parse(row.payload) : null;
  }
  readFile(key) {
    const row = this.one(
      "SELECT payload FROM documents WHERE ref=? AND expires>?",
      key,
      Date.now(),
    );
    return row ? JSON.parse(row.payload) : null;
  }
  writeFile(key, data) {
    this.q(
      "INSERT OR REPLACE INTO documents VALUES (?,?,?)",
      key,
      Date.now() + 90 * 86400000,
      JSON.stringify(data),
    );
  }
  dropFile(key) {
    this.q("DELETE FROM documents WHERE ref=?", key);
  }
  textDelivery(id) {
    const row = this.one("SELECT payload FROM text_delivery WHERE job=?", id);
    return row ? JSON.parse(row.payload) : null;
  }
  queueText(id, state, delay = 1250) {
    const updated = this.one(
      "UPDATE jobs SET status='queued',result='TEXT_PENDING',tries=0 WHERE id=? AND status='running' RETURNING id",
      id,
    );
    if (!updated) return;
    this.q(
      "INSERT OR REPLACE INTO text_delivery VALUES (?,?)",
      id,
      JSON.stringify(state),
    );
    this.q(
      "INSERT OR REPLACE INTO deferred VALUES (?,?)",
      id,
      Date.now() + delay,
    );
  }
  wait(job, until, service = false) {
    const due = Math.max(Date.now() + 30000, until);
    const changed = this.one(
      "UPDATE jobs SET status='queued',result=?,tries=? WHERE id=? AND status='running' RETURNING id",
      service ? "SUB_RETRY" : "SUB_LIMIT",
      service ? job.tries : 0,
      job.id,
    );
    if (!changed) return;
    this.q("INSERT OR REPLACE INTO deferred VALUES (?,?)", job.id, due);
    return due;
  }
  nextDue() {
    return this.one(
      "SELECT min(coalesce(d.due,0)) due FROM jobs j LEFT JOIN deferred d ON d.job=j.id WHERE j.status IN ('queued','running') AND (j.result='TEXT_PENDING' OR j.status='running' OR j.uid NOT IN (SELECT uid FROM jobs WHERE status='queued' AND result='TEXT_PENDING'))",
    ).due;
  }
  pending() {
    return this.one(
      "SELECT count(*) n FROM deferred JOIN jobs ON deferred.job=jobs.id WHERE status='queued' AND result='SUB_LIMIT'",
    ).n;
  }
  claim() {
    const next = this.one(
      "SELECT * FROM jobs WHERE status='queued' AND id NOT IN (SELECT job FROM deferred WHERE due>?) AND uid NOT IN (SELECT uid FROM jobs WHERE status='running') AND (result='TEXT_PENDING' OR uid NOT IN (SELECT uid FROM jobs WHERE status='queued' AND result='TEXT_PENDING')) ORDER BY id LIMIT 1",
      Date.now(),
    );
    if (!next) return;
    this.q("DELETE FROM deferred WHERE job=?", next.id);
    return this.one(
      "UPDATE jobs SET status='running',result='',started=?,tries=tries+1 WHERE id=? RETURNING *",
      Date.now(),
      next.id,
    );
  }
  finish(id, status, result = "", tokens = 0) {
    this.q(
      "UPDATE jobs SET status=?,result=?,tokens=?,finished=?,question='' WHERE id=? AND status='running'",
      status,
      result,
      tokens,
      Date.now(),
      id,
    );
  }
  event(payload) {
    this.q(
      "INSERT INTO events(created,category,payload,pending) VALUES(?,'ai',?,?)",
      Date.now(),
      JSON.stringify(payload),
      Number(this.prefs().notifyAI),
    );
  }
  prune() {
    const now = Date.now();
    this.q(
      "DELETE FROM settings WHERE key LIKE 'memberSearch:%' AND json_extract(value,'$.until')<?",
      now,
    );
    this.q("DELETE FROM group_menus WHERE created<?", now - 1800000);
    this.q("DELETE FROM events WHERE created<?", now - 7 * 86400000);
    this.q("DELETE FROM documents WHERE expires<=?", now);
    this.q("DELETE FROM reading WHERE expires<=?", now);
    this.q(
      "DELETE FROM deferred WHERE job NOT IN (SELECT id FROM jobs WHERE status='queued')",
    );
    this.q("DELETE FROM received WHERE created<?", now - 86400000);
    this.q(
      "DELETE FROM jobs WHERE finished>0 AND finished<?",
      now - 2592000000,
    );
    this.q("UPDATE users SET state='' WHERE state!='' AND expires<?", now);
    this.q(
      "DELETE FROM notices WHERE created<? AND status!='active'",
      now - 604800000,
    );
  }
}
