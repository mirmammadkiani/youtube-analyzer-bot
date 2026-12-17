import { Store } from "./src/store.js";
import { Telegram, b, commands, esc, local } from "./src/telegram.js";
import { route, permitted, failure, resultRows, modeName } from "./src/ui.js";
import { analyze, runModel, labels } from "./src/ai.js";
import { exportFiles, subtitle } from "./src/subtitles.js";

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
    this.env = env;
    this.tg = new Telegram(env.TELEGRAM_TOKEN);
    this.db = new Store(ctx.storage.sql);
    this.admin = Number(env.ADMIN_ID);
    this.busy = false;
    ctx.blockConcurrencyWhile(async () => {
      await this.db.migrate(env);
      if (!this.db.user(this.admin)) this.db.grant(this.admin, "active");
    });
  }
  async sync() {
    const setup = [
      ["setMyCommands", { commands }],
      [
        "setMyCommands",
        {
          scope: { type: "chat", chat_id: this.admin },
          commands: [
            ...commands,
            { command: "admin", description: "مدیریت استودیو" },
          ],
        },
      ],
      ["setChatMenuButton", { menu_button: { type: "commands" } }],
      [
        "setMyShortDescription",
        {
          short_description:
            "زیرنویس فارسی و انگلیسی، خلاصه و پرسش از ویدیوهای یوتیوب · YouTube subtitles & chapters",
        },
      ],
    ];
    for (const [method, body] of setup) await this.tg.call(method, body);
    this.db.set("menu2", true);
  }
  async wake() {
    const due = await this.ctx.storage.getAlarm();
    if (!due || due > Date.now() + 1000)
      await this.ctx.storage.setAlarm(Date.now() + 500);
  }
  async fetch(req) {
    const path = new URL(req.url).pathname;
    const db = this.db;
    if (path === "/ready") return db.get("imported") ? ok() : generic();
    if (path === "/maintenance") {
      db.prune();
      if (!db.get("menu2")) await this.sync().catch(() => {});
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
    if (
      !Number.isSafeInteger(update.update_id) ||
      !Number.isSafeInteger(from?.id) ||
      from.is_bot ||
      msg?.chat?.type !== "private" ||
      msg.chat.id !== from.id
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
      this.busy = false;
      if (
        db.one("SELECT 1 FROM jobs WHERE status IN ('queued','running')") ||
        db.one("SELECT 1 FROM notices WHERE status='active'")
      )
        await this.wake();
    }
  }
  async process(j) {
    const { db, env, tg } = this;
    const user = db.user(j.uid),
      t = local(user.lang);
    const check = () => {
      if (
        db.user(j.uid)?.status !== "active" ||
        db.one("SELECT status FROM jobs WHERE id=?", j.id)?.status !== "running"
      )
        throw Error("CANCELLED");
      if (!permitted(db.prefs(), j.mode)) throw Error("OFF");
      if (Date.now() - j.started > 450000) throw Error("TIMEOUT");
    };
    const progress = async (text, rows = []) => {
      const id = db.one("SELECT progress FROM jobs WHERE id=?", j.id)?.progress;
      if (id) await tg.page(j.uid, text, rows, id).catch(() => {});
    };
    let result = "",
      tokens = 0;
    try {
      check();
      const action = modeName(j.mode, user.lang);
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
        [[b(t("لغو", "Cancel"), "cancel:" + j.id, "danger")]],
      );
      const rows = resultRows({ ...j, lang: user.lang });
      if (j.mode === "probe") {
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
      } else if (j.mode === "sub" || j.mode === "translate") {
        const output = await subtitle(
          env,
          j.video,
          j.lang,
          j.mode === "translate",
          check,
        );
        check();
        const kind = output.translated
          ? t("ترجمه با Gemini", "Gemini translation")
          : output.auto
            ? t("خودکار یوتیوب", "YouTube auto captions")
            : t("زیرنویس یوتیوب", "YouTube captions");
        const label = j.lang === "fa" ? "فارسی" : "English";
        const caption =
          j.title +
          "\n" +
          label +
          "  ·  " +
          kind +
          "  ·  " +
          j.format.toUpperCase();
        const chunks = [...exportFiles(output.lines, j.format)];
        for (const [i, chunk] of chunks.entries()) {
          check();
          const suffix = chunks.length > 1 ? "." + (i + 1) : "";
          const filename =
            [
              j.video,
              j.lang,
              output.translated
                ? "translated"
                : output.auto
                  ? "auto"
                  : "youtube",
            ].join(".") +
            suffix +
            "." +
            j.format;
          await tg.file(
            j.uid,
            filename,
            chunk,
            caption + (suffix ? "  ·  " + (i + 1) + "/" + chunks.length : ""),
            i === chunks.length - 1 ? rows : [],
          );
        }
        result = output.translated
          ? "translation"
          : output.auto
            ? "auto"
            : "youtube";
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
        await tg.article(j.uid, j, r, rows);
        result = r.model + (r.cached ? "_cache" : "");
        tokens = r.cached ? 0 : r.tokens;
      }
      db.finish(j.id, "done", result, tokens);
      await progress("✓  " + action + "  ·  #" + j.id + "\n" + esc(j.title));
    } catch (e) {
      const code = /^[A-Z0-9_]{1,30}$/.test(e.message) ? e.message : "ERROR";
      if (code === "CANCELLED") return;
      db.finish(j.id, "failed", code);
      const rows = [];
      if (code === "LANGUAGE" && db.prefs().translation) {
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
      if (j.video)
        rows.push([b(t("بازگشت به ویدیو", "Video menu"), "v:" + j.video)]);
      rows.push([b(t("خانه", "Home"), "home")]);
      const id = db.one("SELECT progress FROM jobs WHERE id=?", j.id)?.progress;
      await tg
        .page(
          j.uid,
          "#" + j.id + "  ·  " + failure(code, user.lang),
          rows,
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
