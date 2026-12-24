import { parseLinks } from "./src/youtube.js";
import {
  groupRoute,
  groupContext,
  group,
  inTopic,
  groupCancel,
} from "./src/groups.js";
import { continueText } from "./src/reader.js";
import { flush } from "./src/reports.js";
import { checkCatalog } from "./src/ai.js";
import { Store } from "./src/store.js";
import { Telegram, b, commands, esc, local } from "./src/telegram.js";
import { route, permitted, failure, resultRows, modeName } from "./src/ui.js";
import { analyze, runModel, labels, listModels, probeKeys } from "./src/ai.js";
import { deliver } from "./src/delivery.js";
import { trackJob } from "./src/progress.js";
import { studyMenu } from "./src/study.js";
import { subtitle } from "./src/subtitles.js";

const ok = () => new Response("OK");
const generic = () => new Response("Unavailable", { status: 503 });
function studio(env) {
  return env.STUDIO.get(env.STUDIO.idFromName("production-v2"));
}
export default {
  async fetch(request, env) {
    if (request.method === "GET") {
      if (new URL(request.url).pathname === "/ready")
        return studio(env).fetch("https://studio/ready");
      return new Response("YouTube Analyzer Bot · Studio");
    }
    if (request.method !== "POST") return new Response(null, { status: 405 });
    if (
      !env.WEBHOOK_SECRET ||
      !env.TELEGRAM_TOKEN ||
      !Number.isSafeInteger(+env.ADMIN_ID) ||
      +env.ADMIN_ID <= 0
    )
      return generic();
    if (
      request.headers.get("X-Telegram-Bot-Api-Secret-Token") !==
      env.WEBHOOK_SECRET
    )
      return new Response("Forbidden", { status: 403 });
    let update;
    try {
      update = await request.json();
    } catch {
      return new Response("Invalid JSON", { status: 400 });
    }
    if (!update?.message && !update?.callback_query) return ok();
    try {
      return await studio(env).fetch("https://studio/update", {
        method: "POST",
        body: JSON.stringify(update),
      });
    } catch {
      return generic();
    }
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      studio(env).fetch("https://studio/maintenance", { method: "POST" }),
    );
  },
};

export class Studio {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.tg = new Telegram(env.TELEGRAM_TOKEN);
    this.db = new Store(ctx.storage.sql);
    this.env = Object.assign(Object.create(env), { aiStore: this.db });
    this.admin = Number(env.ADMIN_ID);
    this.uploads = new Map();
    this.busy = false;
    ctx.blockConcurrencyWhile(async () => {
      await this.db.migrate(env);
      if (!this.db.get("autoRoutingV1")) {
        this.db.set("prefs", { ...this.db.prefs(), fallback: true });
        this.db.set("autoRoutingV1", true);
      }
      if (!this.db.user(this.admin)) this.db.grant(this.admin, "active");
    });
  }
  async sync() {
    for (const lang of ["fa", "en"]) {
      const language_code = lang === "en" ? "en" : "";
      await this.tg.call("setMyCommands", {
        language_code,
        commands: commands(lang),
      });
      await this.tg.call("setMyShortDescription", {
        language_code,
        short_description:
          lang === "fa"
            ? "دریافت زیرنویس فارسی و انگلیسی، خلاصه و فصل‌بندی ویدیوهای یوتیوب"
            : "Download Persian and English subtitles, summaries and chapters for YouTube videos.",
      });
    }
    await this.tg.call("setMyCommands", {
      scope: { type: "chat", chat_id: this.admin },
      commands: commands(this.db.user(this.admin)?.lang, true),
    });
    await this.tg.call("setChatMenuButton", {
      menu_button: { type: "commands" },
    });
    this.db.set("menu4", true);
  }
  async wake() {
    const alarm = await this.ctx.storage.getAlarm();
    const next = this.db.one("SELECT 1 FROM notices WHERE status='active'")
      ? 0
      : this.db.nextDue();
    if (next === null) return;
    const when = Math.max(next, Date.now() + 500);
    if (!alarm || alarm > when) await this.ctx.storage.setAlarm(when);
  }
  async fetch(req) {
    const path = new URL(req.url).pathname;
    const db = this.db;
    if (path === "/ready") return db.get("imported") ? ok() : generic();
    if (path === "/maintenance") {
      db.prune();
      await checkCatalog(this.env).catch(() => {});
      await flush(this);
      if (!db.get("menu4")) await this.sync().catch(() => {});
      if (
        db.one("SELECT 1 FROM jobs WHERE status IN ('queued','running')") ||
        db.one("SELECT 1 FROM notices WHERE status='active'")
      )
        await this.wake();
      return ok();
    }
    if (path !== "/update") return new Response(null, { status: 404 });
    const update = await req.json();
    const cb = update.callback_query,
      msg = cb?.message || update.message,
      from = cb?.from || msg?.from;
    const isGroup =
      ["group", "supergroup"].includes(msg?.chat?.type) &&
      Number.isSafeInteger(msg.chat.id) &&
      msg.chat.id < 0;
    if (
      !Number.isSafeInteger(update.update_id) ||
      !Number.isSafeInteger(from?.id) ||
      from.is_bot ||
      from.id <= 0 ||
      (!cb && msg?.sender_chat) ||
      (!isGroup && (msg?.chat?.type !== "private" || msg.chat.id !== from.id))
    )
      return ok();
    if (
      isGroup &&
      !cb &&
      !/^\/yt@\w+/i.test(msg.text || "") &&
      !parseLinks(msg).some((x) => x.id)
    )
      return ok();
    if (
      !db.one(
        "INSERT OR IGNORE INTO received VALUES (?,?) RETURNING id",
        update.update_id,
        Date.now(),
      )
    )
      return ok();
    if (cb)
      this.ctx.waitUntil(
        this.tg
          .call("answerCallbackQuery", { callback_query_id: cb.id })
          .catch(() => {}),
      );
    if (isGroup) {
      this.ctx.waitUntil(
        groupRoute(this, update, from, msg, permitted, failure).catch(() => {}),
      );
      return ok();
    }
    this.ctx.waitUntil(
      this.dispatch(update, from, msg).catch(async (e) => {
        const lang = db.user(from.id)?.lang || "fa";
        await this.tg
          .page(from.id, failure(e.message, lang), [
            [b(local(lang)("خانه", "Home"), "home")],
          ])
          .catch(() => {});
      }),
    );
    return ok();
  }
  async dispatch(update, from, msg) {
    const { db, env, tg } = this;
    const blocked =
      !db.user(from.id) &&
      from.id !== this.admin &&
      !!(await env.BOT_KV.get("revoked_" + from.id));
    const user = db.touch(from, msg.text === "/start", blocked);
    const mid = update.callback_query ? msg.message_id : undefined;
    const page = (text, rows, preview) =>
      tg.page(user.id, text, rows, mid, preview);
    try {
      await route(
        {
          db,
          env,
          tg,
          user,
          page,
          wake: () => this.wake(),
          sync: () => this.sync(),
        },
        update,
      );
    } finally {
      if (
        db.one(
          "SELECT 1 FROM events WHERE pending=1 AND category IN ('pending','member') LIMIT 1",
        )
      )
        this.ctx.waitUntil(flush(this));
    }
  }
  async alarm() {
    if (this.busy) return;
    this.busy = true;
    const { db } = this;
    try {
      // Replay unfinished work only after a previous instance was interrupted.
      db.q(
        "UPDATE jobs SET status='failed',finished=?,result='INTERRUPTED',question='' WHERE status='running' AND tries>=2",
        Date.now(),
      );
      db.q("UPDATE jobs SET status='queued' WHERE status='running'");
      const jobs = [];
      for (let i = 0; i < db.prefs().parallel; i++) {
        const job = db.claim();
        if (!job) break;
        jobs.push(job);
      }
      await Promise.all([
        ...jobs.map((j) => this.process(j)),
        this.broadcast(),
      ]);
    } finally {
      this.ctx.waitUntil(flush(this));
      this.busy = false;
      if (
        db.one("SELECT 1 FROM jobs WHERE status IN ('queued','running')") ||
        db.one("SELECT 1 FROM notices WHERE status='active'")
      )
        await this.wake();
    }
  }
  async process(j) {
    const { db } = this;
    const env = Object.create(this.env);
    const isGroup = j.uid < 0;
    const user = isGroup ? groupContext(db, j) : db.user(j.uid),
      tg = inTopic(this.tg, user.thread),
      target = { db, env, tg, uploads: this.uploads },
      t = local(user.lang);
    const check = () => {
      if (
        (!isGroup && db.user(j.uid)?.status !== "active") ||
        db.one("SELECT status FROM jobs WHERE id=?", j.id)?.status !== "running"
      )
        throw Error("CANCELLED");
      if (
        isGroup &&
        (!user.owner ||
          group(db, j.uid)?.status !== "active" ||
          db.user(user.owner)?.status === "blocked")
      )
        throw Error("OFF");
      if (!permitted(db.prefs(), j.mode)) throw Error("OFF");
      if (Date.now() - j.started > 450000) throw Error("TIMEOUT");
    };
    const progress = async (text, rows = []) => {
      const id = db.one("SELECT progress FROM jobs WHERE id=?", j.id)?.progress;
      if (id) await tg.page(j.uid, text, rows, id).catch(() => {});
    };
    let tracker;
    let result = "",
      tokens = 0;
    try {
      check();
      const action = modeName(j.mode, user.lang);
      const pendingText = db.textDelivery(j.id);
      if (!pendingText) {
        const controls = isGroup
          ? groupCancel(j.id)
          : [[b(t("لغو", "Cancel"), "cancel:" + j.id, "danger")]];
        await progress(
          "◐  <b>" +
            action +
            "</b>   ·   #" +
            j.id +
            "\n" +
            esc(j.title) +
            "\n\n" +
            t(
              "در حال پردازش… می‌توانی گفت‌وگو را ببندی.",
              "Working… You can close this chat.",
            ),
          controls,
        );
        if (j.mode !== "probe") {
          tracker = trackJob({
            job: j,
            lang: user.lang,
            action,
            rows: controls,
            tg,
            check,
            messageId: () =>
              db.one("SELECT progress FROM jobs WHERE id=?", j.id)?.progress,
          });
          env.onAttempt = tracker.attempt;
          env.onSending = tracker.sending;
          env.jobSignal = tracker.signal;
          env.jobDeadline = j.started + 450000;
          env.checkJob = check;
        }
      }
      const rows = isGroup
        ? []
        : resultRows({ ...j, trackLang: j.lang, lang: user.lang });
      if (j.mode === "probe" && j.format === "catalog") {
        if (j.uid !== this.admin) throw Error("OFF");
        const checks = await checkCatalog(env, true);
        check();
        await tg.page(
          this.admin,
          "بررسی فهرست مدل‌ها انجام شد.\n" +
            checks
              .map(
                (x) =>
                  "کلید " +
                  x.slot +
                  "  ·  " +
                  labels[x.model] +
                  "  ·  " +
                  x.status,
              )
              .join("\n"),
          [[b("وضعیت مدل‌ها", "admHealth")]],
        );
        result = "CATALOG";
      } else if (j.mode === "probe" && j.format === "inventory") {
        if (j.uid !== this.admin) throw Error("OFF");
        const checks = await listModels(env, check);
        check();
        const catalogs = new Map();
        for (const x of checks) {
          if (!catalogs.has(x.catalog)) catalogs.set(x.catalog, []);
          catalogs.get(x.catalog).push(x.number);
        }
        for (const [catalog, slots] of catalogs) {
          const heading =
            "فهرست گوگل · کلید " +
            slots.join(", ") +
            "\nنمایش مدل به‌تنهایی دسترسی تولید را تأیید نمی‌کند.\n";
          for (let i = 0; i < catalog.length; i += 3600)
            await tg.page(this.admin, heading + catalog.slice(i, i + 3600), [
              [b("مدل و کلیدها", "admAI")],
            ]);
        }
        result = "INVENTORY";
      } else if (
        j.mode === "probe" &&
        ["all", "lite", "flash38"].includes(j.format)
      ) {
        if (j.uid !== this.admin) throw Error("OFF");
        const model = j.format === "all" ? db.prefs().model : j.format;
        const checks = await probeKeys(env, model, check);
        check();
        const lines = checks.map(
          (x) =>
            (x.status === "OK" ? "✅" : "⚠️") +
            " کلید " +
            x.number +
            "   <code>" +
            x.label +
            "</code>\n<code>" +
            x.status +
            " · " +
            x.ms +
            " ms</code>" +
            (x.details ? "\n<code>" + x.details + "</code>" : ""),
        );
        await tg.page(
          this.admin,
          "<b>آزمون جداگانهٔ کلیدها · " +
            labels[model] +
            "</b>\n\n" +
            (lines.join("\n\n") || "کلیدی ثبت نشده است.") +
            (model === "flash38"
              ? "\nتوکن‌ها به ترتیب ورودی، خروجی، تفکر و مجموع هستند."
              : "") +
            "\n\nهر کلید فقط با مدل بالای گزارش بررسی شد. خطای 429 یعنی محدودیت درخواست.",
          [[b("مدل و کلیدها", "admAI")]],
        );
        tokens = checks.reduce((sum, c) => sum + c.tokens, 0);
        result =
          "PROBE_" +
          checks.filter((x) => x.status === "OK").length +
          "_OF_" +
          checks.length;
      } else if (j.mode === "probe") {
        const p = db.prefs(),
          r = await runModel(
            env,
            [p.model],
            [{ text: "Reply only with OK" }],
            512,
          );
        check();
        await tg.page(
          j.uid,
          "✓  " +
            labels[r.model] +
            "  ·  کلید " +
            r.key +
            "  ·  " +
            (Date.now() - j.started) +
            " ms",
          [[b("مدیریت", "adm")]],
        );
        result = r.model;
        tokens = r.tokens;
      } else if (j.mode === "study") {
        const track = await subtitle(env, j.video, j.lang, false, check, db);
        check();
        await tg.page(
          j.uid,
          "<b>" +
            esc(j.title) +
            "</b>\n" +
            t(
              "ابزار مطالعه آماده‌ست. تمرین‌ها از خود زیرنویس ساخته می‌شن.",
              "Study tools are ready. Exercises use the original captions.",
            ),
          studyMenu(j, user.lang),
        );
        result = track.auto ? "auto" : "youtube";
      } else if (["sub", "translate", "generate"].includes(j.mode)) {
        result = pendingText
          ? await continueText(target, j, user, check, pendingText)
          : await deliver(target, j, user, check, rows);
        if (!result) {
          await tracker?.stop();
          return;
        }
      } else {
        const r = await analyze(
          env,
          j.video,
          j.mode,
          j.lang,
          db.prefs(),
          j.question,
        );
        check();
        tracker.sending();
        await tg.article(j.uid, j, r, rows);
        if (!isGroup && ["quick", "deep", "timeline"].includes(j.mode))
          db.q(
            "INSERT OR REPLACE INTO articles VALUES(?,?,?)",
            j.id,
            r.model,
            r.text,
          );
        result = r.model + (r.cached ? "_cache" : "");
        tokens = r.cached ? 0 : r.tokens;
      }
      await tracker?.stop();
      db.finish(j.id, "done", result, tokens);
      await progress("✓  " + action + "  ·  #" + j.id + "\n" + esc(j.title));
    } catch (e) {
      await tracker?.stop();
      const code = /^[A-Z0-9_]{1,30}$/.test(e.message) ? e.message : "ERROR";
      if (code === "CANCELLED") return;
      if (
        code === "SUB_SERVICE" &&
        ["study", "sub"].includes(j.mode) &&
        j.tries < 3 &&
        Date.now() - j.created < 1800000
      ) {
        const delay = j.tries === 1 ? 60 : 300;
        if (db.wait(j, Date.now() + delay * 1000, true)) {
          await progress(
            t(
              "سرویس زیرنویس فعلاً پاسخ نمی‌ده. درخواستت در صف می‌مونه و ",
              "The caption service is unavailable. I’ll retry in ",
            ) +
              (delay === 60
                ? t("یک دقیقه", "one minute")
                : t("پنج دقیقه", "five minutes")) +
              t(" دیگه خودم دوباره تلاش می‌کنم.", "."),
            isGroup
              ? groupCancel(j.id)
              : [[b(t("لغو", "Cancel"), "cancel:" + j.id, "danger")]],
          );
        }
        return;
      }
      if (
        code === "SUB_LIMIT" &&
        Number.isFinite(e.until) &&
        Date.now() - j.created < 2 * 86400000
      ) {
        const due = db.wait(j, e.until);
        if (!due) return;
        const text =
          t(
            "سهمیهٔ رایگان فعلاً تموم شده. درخواستت توی صفه و خودم دوباره تلاش می‌کنم.\nزمان تلاش بعدی به وقت تهران ",
            "Free quota reached. I’ll retry automatically.\nNext attempt, Tehran time: ",
          ) +
          new Date(due).toLocaleString(user.lang === "fa" ? "fa-IR" : "en-GB", {
            timeZone: "Asia/Tehran",
            day: "numeric",
            month: "short",
            hour: "2-digit",
            minute: "2-digit",
          });
        const controls = [
          [b(t("لغو درخواست", "Cancel"), "cancel:" + j.id, "danger")],
        ];
        if (
          j.mode === "sub" &&
          j.lang !== "dual" &&
          permitted(db.prefs(), "generate")
        )
          controls.unshift([
            b(
              t("ساخت جداگانه با Gemini", "Generate separately with Gemini"),
              "offer:" + j.video + ":" + j.lang + ":" + j.format,
            ),
          ]);
        const mid = db.one(
          "SELECT progress FROM jobs WHERE id=?",
          j.id,
        )?.progress;
        await tg
          .page(
            j.uid,
            text,
            isGroup ? groupCancel(j.id) : controls,
            mid || undefined,
          )
          .catch(() => {});
        return;
      }
      db.finish(j.id, "failed", code);
      const rows = [];
      if (code === "LANGUAGE" && j.mode !== "study" && db.prefs().translation) {
        rows.push([
          b(
            t("ترجمه با Gemini", "Translate with Gemini") +
              " · " +
              (j.lang === "fa" ? "فارسی" : "English"),
            "translate:" + j.video + ":" + j.lang + ":" + j.format,
            "primary",
          ),
        ]);
      }
      if (
        j.lang !== "dual" &&
        ["sub", "translate"].includes(j.mode) &&
        [
          "SUB_SERVICE",
          "SUB_LIMIT",
          "NO_TRACK",
          "LANGUAGE",
          "SUB_FORMAT",
        ].includes(code) &&
        permitted(db.prefs(), "generate")
      )
        rows.push([
          b(
            t("ساخت زیرنویس با Gemini", "Generate with Gemini"),
            "offer:" + j.video + ":" + j.lang + ":" + j.format,
          ),
        ]);
      if (j.video)
        rows.push([b(t("بازگشت به ویدیو", "Video menu"), "v:" + j.video)]);
      rows.push([b(t("خانه", "Home"), "home")]);
      const id = db.one("SELECT progress FROM jobs WHERE id=?", j.id)?.progress;
      await tg
        .page(
          j.uid,
          "#" + j.id + "  ·  " + failure(code, user.lang),
          isGroup ? [] : rows,
          id || undefined,
        )
        .catch(() => {});
    }
  }
  async broadcast() {
    const { db, tg } = this;
    const notice = db.one(
      "SELECT * FROM notices WHERE status='active' LIMIT 1",
    );
    if (!notice) return;
    const batch = db.q(
      "SELECT id FROM users WHERE status='active' AND id>? AND id!=? ORDER BY id LIMIT 8",
      notice.after_id,
      this.admin,
    );
    for (const { id } of batch) {
      if (
        !db.one(
          "SELECT 1 FROM notices WHERE id=? AND status='active'",
          notice.id,
        )
      )
        return;
      let ok = 0;
      if (db.user(id).status === "active") {
        try {
          await tg.page(id, esc(notice.body));
          ok = 1;
        } catch (e) {
          if (e.message === "TG_429") return;
        }
      }
      db.q(
        "UPDATE notices SET after_id=?,ok=ok+?,failed=failed+? WHERE id=?",
        id,
        ok,
        1 - ok,
        notice.id,
      );
      await new Promise((resolve) => setTimeout(resolve, 120));
    }
    if (batch.length < 8) {
      const final = db.one(
        "UPDATE notices SET status='done' WHERE id=? AND status='active' RETURNING *",
        notice.id,
      );
      if (final)
        await tg
          .page(
            this.admin,
            "ارسال پایان یافت. تحویل " + final.ok + " · ناموفق " + final.failed,
          )
          .catch(() => {});
    }
  }
}
