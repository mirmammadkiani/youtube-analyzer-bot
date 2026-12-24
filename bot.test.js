import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import assert from "node:assert/strict";
import worker, { Studio } from "./worker.js";
import { parseLinks, watch, shared } from "./src/youtube.js";
import { normalize, exportFiles, subtitle } from "./src/subtitles.js";
import { analyze, runModel, checkCatalog } from "./src/ai.js";
import { renderArticle } from "./src/telegram.js";
import { alignTracks } from "./src/subtitles.js";
import { lesson } from "./src/study.js";
import { makePdf } from "./src/pdf.js";

const id = "DHjqpvDnNGE";
const real = watch(id);
const track = {
  language: "en",
  transcript: [
    { text: "<demo> & test", start: 0, duration: 1.5 },
    { text: "next", start: 3600.25, duration: 2 },
  ],
};
for (const url of [
  real,
  "youtu.be/" + id + "?t=12",
  "youtube.com/live/" + id,
  "m.youtube.com/watch?list=PLxx&v=" + id,
  "https://music.youtube.com/watch?v=" + id,
  "www.youtube.com/shorts/" + id + "?si=Test",
  "youtube.com/embed/" + id,
  "youtube-nocookie.com/embed/" + id,
  "youtube.com/v/" + id,
  "youtube.com/attribution_link?u=" + encodeURIComponent("/watch?v=" + id),
  "youtube.com/redirect?q=" + encodeURIComponent(real),
  "studio.youtube.com/video/" + id + "/edit",
  "youtube.com/#/watch?v=" + id,
])
  test(url, () =>
    assert.deepEqual(parseLinks({ text: "ویدیو (" + url + ")" }), [{ id }]),
  );

test("links ignore malicious hosts, deduplicate, parse Telegram entities and public collections", () => {
  assert.deepEqual(
    parseLinks({
      text:
        "https://badexampleyoutube.com/watch?v=" +
        id +
        " https://youtube.com.evil.test/" +
        id,
    }),
    [],
  );
  assert.deepEqual(
    parseLinks({
      text: real + " " + real,
      entities: [{ url: "https://youtu.be/" + id }],
    }),
    [{ id }],
  );
  assert.equal(
    parseLinks({ text: "youtube.com/@youtube/streams" })[0].path,
    "@youtube/streams",
  );
  assert.equal(
    parseLinks({ text: "youtube.com/playlist?list=PL123" })[0].path,
    "playlist?list=PL123",
  );
});
test("SRT, VTT and UTF-8 byte limits preserve whole cues", () => {
  const cues = normalize(track.transcript);
  assert.match(
    [...exportFiles(cues, "srt")][0],
    /01:00:00,250 --> 01:00:02,250/,
  );
  assert.match(
    [...exportFiles(cues, "vtt")][0],
    /^WEBVTT\n\n00:00:00.000 --> 00:00:01.500/,
  );
  const many = Array(10000).fill({ start: 1000, end: 2000, text: "سلام" });
  for (const format of ["txt", "srt", "vtt"]) {
    const files = [...exportFiles(many, format, 10000)];
    assert.ok(
      files.length > 1 && files.every((x) => Buffer.byteLength(x) <= 10000),
    );
    assert.equal(files.join("").match(/سلام/g).length, many.length);
  }
  assert.throws(() => normalize([]), /NO_TRACK/);
});

async function app(t) {
  const db = new DatabaseSync(":memory:");
  const sql = {
    exec: (q, ...a) =>
      q.includes("CREATE TABLE") ? (db.exec(q), []) : db.prepare(q).all(...a),
  };
  const calls = [],
    api = [],
    pending = [];
  let alarm,
    init,
    seq = 0;
  const ctx = {
    storage: {
      sql,
      getAlarm: async () => alarm,
      setAlarm: async (n) => {
        alarm = n;
      },
    },
    waitUntil: (p) => pending.push(p),
    blockConcurrencyWhile: (fn) => {
      init = fn();
    },
  };
  const kv = new Map([
    ["users", "[1,2,4]"],
    ["revoked_4", "1"],
    ["stats_2", JSON.stringify({ name: "member", totalCount: 6 })],
  ]);
  const env = {
    BOT_KV: {
      get: async (k, type) =>
        Array.isArray(k)
          ? new Map(k.map((i) => [i, kv.get(i)]))
          : type === "json"
            ? JSON.parse(kv.get(k) ?? "null")
            : (kv.get(k) ?? null),
      put: async (k, v, opts) => {
        if (opts) f.ttls.set(k, opts.expirationTtl);
        kv.set(k, v);
      },
    },
    ADMIN_ID: "1",
    TELEGRAM_TOKEN: "mock",
    WEBHOOK_SECRET: "secret",
    GEMINI_KEYS: "mock",
  };
  const room = new Studio(ctx, env);
  await init;
  const f = {
    room,
    env,
    kv,
    store: room.db,
    calls,
    api,
    track,
    probes: [],
    ttls: new Map(),
  };
  env.STUDIO = {
    idFromName: (n) => n,
    get: () => ({ fetch: (url, opts) => room.fetch(new Request(url, opts)) }),
  };
  t.mock.method(globalThis, "fetch", async (raw, opts = {}) => {
    const u = new URL(raw);
    if (u.hostname === "api.telegram.org") {
      const method = u.pathname.split("/").pop();
      const body =
        opts.body instanceof FormData
          ? Object.fromEntries(opts.body)
          : JSON.parse(opts.body);
      calls.push({ method, ...body });
      if (method === "getMe")
        return Response.json({
          ok: true,
          result: { id: 99, username: "VideoBot" },
        });
      if (
        method === "sendDocument" &&
        f.failRef &&
        typeof body.document === "string"
      )
        return Response.json({ ok: false, error_code: 400 });
      if (method === "sendRichMessage" && f.noRich)
        return Response.json({ ok: false, error_code: 400 });
      return Response.json({
        ok: true,
        result: {
          message_id: 100 + calls.length,
          document: { file_id: "telegram-" + calls.length },
        },
      });
    }
    if (u.pathname === "/oembed")
      return Response.json({ title: "JS <demo>", author_name: "Example" });
    if (u.hostname !== "generativelanguage.googleapis.com")
      f.probes.push({ raw: String(raw), opts });
    if (u.hostname === "www.youtube.com" && u.pathname === "/watch")
      return new Response(f.watchHtml || "", {
        status: f.watchHtml ? 200 : 403,
      });
    if (u.hostname === "www.youtube.com" && u.pathname === "/api/timedtext")
      return Response.json({
        events: [
          { tStartMs: 250, dDurationMs: 500, segs: [{ utf8: "direct" }] },
        ],
      });
    if (
      ["transcribeyoutube.com", "api.freetranscriptapi.com"].includes(
        u.hostname,
      )
    ) {
      const first = u.hostname === "transcribeyoutube.com";
      if (f.unavailable) return new Response("", { status: 503 });
      if (f.subLimit || (first && f.firstLimit))
        return new Response("", {
          status: 429,
          headers: { "retry-after": first ? "90" : "240" },
        });
      if (f.noTrack) return new Response("", { status: 404 });
      if (first)
        return Response.json({
          ok: true,
          selectedLang: f.track.language,
          videoId: id,
          isAutoGenerated: true,
          transcript: f.track.transcript,
        });
      return Response.json(f.track);
    }
    if (u.hostname === "generativelanguage.googleapis.com") {
      if (!opts.body) {
        if (u.pathname === "/v1beta/models")
          return Response.json({
            models: [
              { name: "models/gemini-3.8-flash" },
              { name: "models/<unsafe>" },
            ],
          });
        f.catalog ??= [];
        f.catalog.push({
          name: u.pathname.split("/").pop(),
          redirect: opts.redirect,
        });
        if (f.missingModel) return new Response("", { status: 404 });
        return Response.json({
          name: "models/" + f.catalog.at(-1).name,
          supportedGenerationMethods: ["generateContent"],
        });
      }
      const body = JSON.parse(opts.body);
      api.push({ url: raw, body, slot: opts.headers["x-goog-api-key"] });
      if (f.onGenerate) await f.onGenerate(opts.signal);
      if (f.reject === api.at(-1).slot)
        return new Response("", { status: 403 });
      if (f.aiLimit) return new Response("", { status: 429 });
      if (f.fail || (f.failPrimary && raw.includes("hydrogen")))
        return new Response("", { status: 503 });
      const text =
        body.generationConfig.responseSchema?.items?.type === "OBJECT"
          ? JSON.stringify([
              {
                start: "00:00:00.500",
                end: f.invalidTime ? "00:00:00.000" : "00:00:02.500",
                text: "demo",
              },
            ])
          : body.generationConfig.responseSchema
            ? '["سلام","دوم"]'
            : "## Video <unsafe>\n[01:02] پاسخ";
      const response = {
        candidates: [
          {
            finishReason: "STOP",
            content: { parts: [{ thought: true, text: "SECRET" }, { text }] },
          },
        ],
        usageMetadata: { totalTokenCount: 200 },
      };
      return raw.includes("streamGenerate")
        ? new Response("data: " + JSON.stringify(response) + "\n\n")
        : Response.json(response);
    }
    throw Error("Unexpected URL");
  });
  f.run = async (value, uid = 2, secret = "secret", key = ++seq, chat) => {
    const from = { id: uid, first_name: "<User>" },
      message = { from, message_id: 7, chat: { id: uid, type: "private" } };
    if (chat)
      Object.assign(message, {
        chat,
        is_topic_message: true,
        message_thread_id: 14,
        ...(typeof value === "string"
          ? { from: { id: 99, is_bot: true } }
          : {}),
      });
    const update =
      typeof value === "string"
        ? { callback_query: { from, id: "x", data: value, message } }
        : { message: { ...message, ...value } };
    const req = new Request("https://bot.test/", {
      method: "POST",
      headers: { "X-Telegram-Bot-Api-Secret-Token": secret },
      body: JSON.stringify({ ...update, update_id: key }),
    });
    const res = await worker.fetch(req, env);
    while (pending.length) await Promise.all(pending.splice(0));
    return res.status;
  };
  f.last = () => calls.at(-1);
  f.drain = async () => {
    alarm = null;
    await room.alarm();
    while (pending.length) await Promise.all(pending.splice(0));
  };
  f.textTick = async () => {
    f.store.q(
      "UPDATE deferred SET due=0 WHERE job IN (SELECT job FROM text_delivery)",
    );
    await f.drain();
  };
  f.finishText = async () => {
    for (let i = 0; i < 100 && f.store.one("SELECT 1 FROM text_delivery"); i++)
      await f.textTick();
    assert.ok(!f.store.one("SELECT 1 FROM text_delivery"));
  };
  return f;
}
test("access and webhook verification", async (t) => {
  const f = await app(t);
  assert.equal(await f.run("adm", 1, "invalid"), 403);
  assert.equal(f.calls.length, 0);
  await f.run({ text: "/admin" }, 1);
  assert.match(f.last().text, /مدیریت استودیو/);
  await f.run("admSet:analysis:0");
  assert.equal(f.store.prefs().analysis, true);
  await f.run("admSet:analysis:0", 1);
  assert.equal(f.store.prefs().analysis, false);
  await f.run("an:" + id + ":quick");
  assert.equal(f.store.active(2).length, 0);
  assert.equal(f.store.user(2).prior, 6);
  assert.equal(f.store.user(4).status, "blocked");
  delete f.env.WEBHOOK_SECRET;
  assert.equal(await f.run("home"), 503);
});
test("members are admin-only, searchable and retain analysis counts across cleanup", async (t) => {
  const f = await app(t);
  const db = f.store;
  db.q("UPDATE users SET name=?,handle=? WHERE id=2", "کیا <تست>", "Kia_User");
  const old = Date.now() - 31 * 86400000;
  for (const [uid, mode, status, finished] of [
    [2, "quick", "done", old],
    [-10, "deep", "done", old],
    [2, "timeline", "done", Date.now()],
    [2, "sub", "done", Date.now()],
    [2, "deep", "failed", Date.now()],
    [2, "ask", "done", Date.now()],
    [2, "probe", "done", Date.now()],
  ]) {
    const row = db.one(
      "INSERT INTO jobs(uid,mode,status,title,question,finished,created) VALUES(?,?,?,'PRIVATE TITLE','PRIVATE TEXT',?,?) RETURNING id",
      uid,
      mode,
      status,
      finished,
      finished,
    );
    if (uid < 0)
      db.q("INSERT INTO group_requests VALUES(?,?,2,0)", row.id, uid);
  }
  for (let i = 0; i < 2; i++) {
    await f.run({ text: "/members" }, 1);
    assert.match(f.last().text, /اعضا/);
    await f.run("admPeople:active:0:top", 1);
    const button = f
      .last()
      .reply_markup.inline_keyboard.flat()
      .find((x) => x.callback_data?.startsWith("admUser:2:"));
    assert.match(button.text, /۹ تحلیل/);
    await f.run(button.callback_data, 1);
    assert.match(f.last().text, /ثبت‌شده  ·  ۹/);
    assert.match(f.last().text, /خصوصی  ۲  ·  گروه  ۱/);
    assert.match(f.last().text, /تحلیل موفق ۳۰ روز اخیر  ·  ۱/);
    assert.match(f.last().text, /پرسش  ·  ۱/);
    assert.doesNotMatch(f.last().text, /PRIVATE/);
    db.prune();
  }
  for (const text of ["کیا", "@kia_user", "۲"]) {
    await f.run("admInput:find", 1);
    await f.run({ text }, 1);
    assert.match(JSON.stringify(f.last()), /کیا/);
  }
  await f.run("admUser:2", 3);
  assert.doesNotMatch(JSON.stringify(f.last()), /Kia_User|تحلیل موفق/);
});
test("free registration alerts admin once, independent of Gemini and job reports", async (t) => {
  const f = await app(t);
  f.store.set("prefs", {
    ...f.store.prefs(),
    approval: false,
    notifyJobs: false,
    notifyAI: false,
  });
  await f.run({ text: "/start" }, 30);
  await f.run({ text: "/start" }, 30);
  await f.run("admGrant:30", 1);
  await f.run("admBan:30", 1);
  await f.run("admGrant:30", 1);
  const notices = () => f.calls.filter((x) => x.text?.includes("🎉 عضو جدید"));
  assert.equal(notices().length, 1);
  assert.equal(notices()[0].chat_id, 1);
  assert.match(notices()[0].text, /&lt;User&gt;/);
  assert.ok(
    notices()[0]
      .reply_markup.inline_keyboard.flat()
      .some((b) => b.callback_data === "admUser:30"),
  );
  await f.run("admMemberToggle:0", 1);
  await f.run("home", 31);
  assert.equal(notices().length, 1);
  await f.run("admMemberToggle:1", 2);
  assert.equal(f.store.prefs().notifyMembers, false);
});
test("pending membership survives Telegram failure and approval gets a distinct notice", async (t) => {
  const f = await app(t);
  const page = f.room.tg.page.bind(f.room.tg);
  let fail = true;
  f.room.tg.page = async (...args) => {
    if (fail && args[0] === 1) {
      fail = false;
      throw Error("TG_NETWORK");
    }
    return page(...args);
  };
  await f.run("join", 39);
  assert.equal(
    f.store.one("SELECT pending FROM events WHERE category='pending'").pending,
    1,
  );
  await f.run("home", 39);
  assert.equal(
    f.store.one("SELECT pending FROM events WHERE category='pending'").pending,
    0,
  );
  assert.ok(
    f.calls.some((x) => x.chat_id === 1 && x.text?.includes("درخواست عضویت")),
  );
  await f.run("admGrant:39", 1);
  assert.ok(
    f.calls.some((x) => x.chat_id === 1 && x.text?.includes("🎉 عضو جدید")),
  );
});

test("registration, review, ban, reopen and legacy revocations", async (t) => {
  const f = await app(t);
  await f.run("join", 3);
  assert.equal(f.store.user(3).status, "pending");
  await f.run("admGrant:3", 1);
  assert.equal(f.store.user(3).status, "active");
  await f.run("admBan:3", 1);
  await f.run("admSet:approval:0", 1);
  await f.run("home", 3);
  assert.equal(f.store.user(3).status, "blocked");
  await f.run("home", 5);
  assert.equal(f.store.user(5).status, "active");
  f.kv.set("revoked_9", "1");
  await f.run("home", 9);
  assert.equal(f.store.user(9).status, "blocked");
  await f.run("admSet:registration:0", 1);
  await f.run("home", 10);
  assert.equal(f.store.user(10).status, "new");
});
test("bilingual tracks follow time boundaries and use no AI or AI allowance", async (t) => {
  const f = await app(t);
  const fa = [{ start: 0, end: 2000, text: "سلام" }],
    en = [
      { start: 0, end: 900, text: "Hi" },
      { start: 900, end: 2000, text: "there" },
    ];
  assert.deepEqual(
    alignTracks(fa, en).map((c) => c.text),
    ["سلام\nHi", "سلام\nthere"],
  );
  for (const [lang, lines] of [
    ["fa", fa],
    ["en", en],
  ])
    f.kv.set("v3:track:" + id + ":" + lang, JSON.stringify({ lang, lines }));
  await f.run("file:" + id + ":dual:srt");
  await f.drain();
  const file = f.calls.find((c) => c.method === "sendDocument");
  assert.match(await file.document.text(), /سلام\nHi[\s\S]+سلام\nthere/);
  assert.equal(f.store.day(2), 0);
  assert.equal(f.api.length, 0);
  assert.ok(!JSON.stringify(file.reply_markup).includes("learn:"));
});
test("a temporary caption outage resumes automatically without an AI call", async (t) => {
  const f = await app(t);
  f.unavailable = true;
  await f.run("file:" + id + ":en:srt");
  await f.drain();
  assert.equal(f.store.one("SELECT result FROM jobs").result, "SUB_RETRY");
  assert.equal(f.store.one("SELECT count(*) n FROM deferred").n, 1);
  f.unavailable = false;
  f.store.q("UPDATE deferred SET due=0");
  await f.drain();
  assert.equal(f.store.one("SELECT status FROM jobs").status, "done");
  assert.equal(f.api.length, 0);
});
test("duration estimate uses the median and ignores cached results", async (t) => {
  const f = await app(t);
  assert.equal(f.store.estimate("deep"), 0);
  for (const ms of [100, 100, 3000, 4000, 6000, 8000, 200000])
    f.store.q(
      "INSERT INTO jobs(mode,status,started,finished,result) VALUES('deep','done',1000,?,?)",
      ms + 1000,
      ms === 100 ? "flash_cache" : "flash",
    );
  assert.equal(f.store.estimate("deep"), 6);
});
test("bilingual downloads may reuse a previous translation without generating text", async (t) => {
  const f = await app(t);
  f.kv.set(
    "v3:translated:" + id + ":fa",
    JSON.stringify({
      translated: true,
      lang: "fa",
      lines: [{ start: 250, end: 1750, text: "سلام" }],
    }),
  );
  await f.run("file:" + id + ":dual:txt");
  await f.drain();
  assert.equal(f.store.one("SELECT result FROM jobs").result, "dualCached");
  assert.equal(f.api.length, 0);
});

test("missing second language never triggers generation", async (t) => {
  const f = await app(t);
  await f.run("file:" + id + ":dual:vtt");
  await f.drain();
  assert.equal(f.store.one("SELECT result FROM jobs").result, "NO_PAIR");
  assert.equal(f.api.length, 0);
  assert.ok(!f.calls.some((c) => c.method === "sendDocument"));
});
test("study opens a real quiz, search, flashcards and PDF using only the source track", async (t) => {
  const f = await app(t);
  f.track = {
    language: "en",
    transcript: [
      "Climate changes around mountains",
      "Winter brings fresh snowfall",
      "Learn several useful techniques",
      "Bright stars above valleys",
    ].map((text, i) => ({ text, start: i * 4, duration: 3 })),
  };
  await f.run("study:" + id + ":en");
  await f.drain();
  const job = f.store.one("SELECT * FROM jobs");
  const key = "learn:" + job.id + ":";
  assert.equal(job.status, "done");
  await f.run(key + "card:0");
  assert.match(f.last().text, /____/);
  await f.run(key + "answer:0");
  assert.match(f.last().text, /Climate/);
  await f.run(key + "quiz:0");
  const poll = f.last();
  assert.equal(poll.method, "sendPoll");
  assert.equal(poll.options.length, 4);
  assert.equal(poll.options[poll.correct_option_ids[0]].text, "climate");
  await f.run(key + "search");
  await f.run({ text: "winter" });
  assert.match(f.last().text, /00:04/);
  await f.run(key + "review");
  assert.match(f.last().text, /Bright/);
  await f.run(key + "terms");
  assert.match(f.last().text, /climate/);
  await f.run(key + "pdf");
  assert.equal(f.last().document.type, "application/pdf");
  await f.run(key + "pdf", 1);
  assert.ok(!f.last().document);
  assert.equal(f.api.length, 0);
  assert.equal(f.store.day(2), 0);
  assert.ok(
    lesson([{ start: 0, text: "امروز دربارهٔ تغییرات آب و هوا صحبت می‌کنیم" }])
      .cards.length,
  );
});
test("PDF preserves multiple pages and valid byte offsets", () => {
  const data = makePdf(
    "مرور ویدیو",
    Array.from({ length: 100 }, () => ({
      tag: "00:01",
      text: "سلام دنیا · test",
    })),
  );
  const raw = Buffer.from(data).toString("latin1");
  assert.match(raw, /^%PDF-1.7/);
  assert.match(raw, /\/Count [2-9]/);
  assert.equal(
    raw.slice(
      +raw.match(/startxref\n(\d+)/)[1],
      +raw.match(/startxref\n(\d+)/)[1] + 4,
    ),
    "xref",
  );
});
test("private folders reject cross-user moves and follow unsave", async (t) => {
  const f = await app(t);
  await f.run("v:" + id);
  await f.run("newFolder:" + id);
  await f.run({ text: "آموزش <کلاس>" });
  await f.run("folder:1");
  assert.match(f.last().text, /&lt;کلاس&gt;/);
  assert.equal(f.store.one("SELECT saved FROM shelf WHERE uid=2").saved, 1);
  await f.run("folder:1", 1);
  assert.doesNotMatch(f.last().text, /آموزش/);
  await f.run("fileIn:" + id + ":1", 1);
  assert.equal(f.store.one("SELECT count(*) n FROM filing").n, 1);
  await f.run("unsave:" + id);
  assert.equal(f.store.one("SELECT count(*) n FROM filing").n, 0);
  await f.run("emptyFolder:1");
  assert.equal(f.store.one("SELECT count(*) n FROM folders").n, 0);
});
test("history, export and feedback are owner-only, idempotent and reuse results", async (t) => {
  const f = await app(t);
  await f.run("an:" + id + ":deep");
  await f.drain();
  const job = f.store.one("SELECT * FROM jobs");
  await f.run("reopen:" + job.id, 1);
  assert.notEqual(f.last().method, "sendRichMessage");
  await f.run("reopen:" + job.id);
  assert.equal(f.last().method, "sendRichMessage");
  await f.run("paper:" + job.id);
  assert.equal(f.last().document.type, "application/pdf");
  for (const n of [0, 1]) await f.run("vote:" + job.id + ":" + n);
  await f.run("vote:" + job.id + ":0", 1);
  assert.equal(f.store.one("SELECT sum(positive) n FROM ratings").n, 1);
  await f.run("admStats", 1);
  assert.match(f.last().text, /👍 ۱/);
  await f.run("admSpeed", 1);
  assert.match(f.last().text, /۱ از ۱/);
  assert.equal(f.api.length, 1);
  await f.run("an:" + id + ":ask");
  await f.run({ text: "private" });
  await f.drain();
  assert.equal(f.store.one("SELECT count(*) n FROM articles").n, 1);
  f.store.q("DELETE FROM jobs");
  assert.equal(f.store.one("SELECT count(*) n FROM articles").n, 0);
  assert.equal(f.store.one("SELECT count(*) n FROM ratings").n, 0);
});
test("routing prefers a reliable fast key after enough passive samples", async (t) => {
  const f = await app(t);
  f.env.GEMINI_KEYS = "key_A,key_B,key_C";
  for (const [i, ms] of [30000, 3000, 40000].entries())
    f.store.set(
      "samples:flash38:" + (i + 1),
      Array.from({ length: 6 }, () => ({ ms, ok: true, at: Date.now() })),
    );
  const result = await runModel(
    f.room.env,
    ["flash38"],
    [{ text: "demo" }],
    32,
  );
  assert.equal(result.key, 2);
  assert.equal(f.api.length, 1);
});

test("private library, language and result preferences", async (t) => {
  const f = await app(t);
  await f.run({ caption: real });
  assert.match(f.last().text, /&lt;demo&gt;/);
  assert.ok(
    f
      .last()
      .reply_markup.inline_keyboard.flat()
      .some((b) => b.copy_text),
  );
  await f.run("save:" + id);
  await f.run("saved");
  assert.ok(f.last().reply_markup.inline_keyboard[0][0].text.includes("JS"));
  await f.run("lang:en");
  assert.match(f.last().text, /Send a video/);
  await f.run("format:vtt");
  await f.run("sub:" + id);
  assert.match(f.last().text, /FreeTranscriptAPI/);
  assert.ok(
    f
      .last()
      .reply_markup.inline_keyboard.flat()
      .some((b) => b.callback_data.endsWith(":en:vtt")),
  );
});
test("real queue lifecycle: idempotent updates, no duplicate work, cancellation", async (t) => {
  const f = await app(t);
  await f.run("an:" + id + ":deep", 2, "secret", 90);
  const n = f.calls.length;
  await f.run("an:" + id + ":deep", 2, "secret", 90);
  assert.equal(f.calls.length, n);
  await f.run("an:" + id + ":deep");
  assert.equal(f.store.active(2).length, 1);
  await f.run("cancel:1", 1);
  assert.equal(f.store.active(2).length, 1);
  await f.run("cancel:1");
  await f.drain();
  assert.equal(f.api.length, 0);
});
for (const mode of ["quick", "timeline", "deep", "ask"])
  test("video " + mode + " with protected output and links", async (t) => {
    const f = await app(t);
    await f.run("an:" + id + ":" + mode);
    if (mode === "ask") await f.run({ text: "what?" });
    await f.drain();
    assert.equal(f.api[0].body.contents[0].parts[0].fileData.fileUri, real);
    const rich = f.calls.find(
      (v) => v.method === "sendRichMessage",
    ).rich_message;
    assert.equal(rich.is_rtl, true);
    assert.match(rich.html, /&amp;t=62s/);
    assert.doesNotMatch(rich.html, /SECRET|<unsafe>/);
    assert.equal(f.store.one("SELECT status FROM jobs").status, "done");
  });
test("parallel jobs share work and a cancelled producer does not cancel a follower", async () => {
  const aiStore = {};
  const first = { aiStore },
    second = { aiStore };
  let requests = 0;
  const work = () => ++requests;
  assert.deepEqual(
    await Promise.all([
      shared(first, "one", work),
      shared(second, "one", work),
    ]),
    [1, 1],
  );
  const producer = shared(first, "two", () => {
    throw Error("CANCELLED");
  });
  const follower = shared(second, "two", work);
  await assert.rejects(producer, /CANCELLED/);
  assert.equal(await follower, 2);
});

test("slow Gemini edits the same progress message and stops after delivery", async (t) => {
  const f = await app(t);
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const deadlines = t.mock.method(AbortSignal, "timeout");
  await f.run("admModel:flash38", 1);
  await f.run("an:" + id + ":quick");
  const job = f.store.one("SELECT * FROM jobs");
  const slow = Promise.withResolvers();
  const started = Promise.withResolvers();
  f.onGenerate = async () => {
    started.resolve();
    await slow.promise;
  };
  const draining = f.drain();
  await started.promise;
  const tick = async () => {
    t.mock.timers.tick(20000);
    await new Promise((resolve) => setImmediate(resolve));
  };
  for (let i = 0; i < 4; i++) await tick();
  const edits = () => f.calls.filter((c) => c.text?.includes("زمان سپری‌شده"));
  assert.equal(edits().length, 4);
  assert.match(edits().at(-1).text, /۱:۲۰/);
  for (const edit of edits()) {
    assert.equal(edit.method, "editMessageText");
    assert.equal(edit.message_id, job.progress);
    assert.equal(
      edit.reply_markup.inline_keyboard[0][0].callback_data,
      "cancel:" + job.id,
    );
  }
  assert.ok(deadlines.mock.calls.some((c) => c.arguments[0] === 150000));
  slow.resolve();
  await draining;
  await tick();
  assert.equal(edits().length, 4);
  assert.equal(f.api.length, 1);
  assert.equal(f.store.one("SELECT status FROM jobs").status, "done");
});

test("cancelling while waiting aborts generation without starting fallback", async (t) => {
  const f = await app(t);
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  await f.run("an:" + id + ":quick");
  const started = Promise.withResolvers();
  f.onGenerate = (signal) =>
    new Promise((resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), {
        once: true,
      });
      started.resolve();
    });
  const draining = f.drain();
  await started.promise;
  const job = f.store.one("SELECT id FROM jobs");
  await f.run("cancel:" + job.id);
  t.mock.timers.tick(20000);
  await draining;
  assert.equal(f.store.one("SELECT status FROM jobs").status, "cancelled");
  assert.equal(f.api.length, 1);
  assert.ok(!f.calls.some((c) => c.text?.includes("زمان سپری‌شده")));
});

test("a timeout leaves the next key healthy and reserves time for fallback", async (t) => {
  const f = await app(t);
  f.env.GEMINI_KEYS = "key_A,key_B";
  const deadlines = t.mock.method(AbortSignal, "timeout");
  const env = f.room.env;
  const start = Date.now();
  t.mock.method(Date, "now", () => start + (f.api.length ? 150000 : 0));
  f.onGenerate = () => {
    if (f.api.length === 1) throw Error("TIMEOUT");
  };
  const run = () => runModel(env, ["flash38", "lite"], [{ text: "ok" }], 512);
  assert.equal((await run()).model, "lite");
  assert.ok(deadlines.mock.calls.some((c) => c.arguments[0] === 90000));
  assert.equal((await run()).model, "flash38");
  assert.equal(f.api.at(-1).slot, "key_B");
});

test("slow primary uses lite, successful result cached, legacy client receives HTML", async (t) => {
  const f = await app(t);
  f.noRich = f.failPrimary = true;
  await f.run("an:" + id + ":quick");
  await f.drain();
  const retries = f.calls.filter((c) =>
    c.text?.includes("دارم دوباره تلاش می‌کنم"),
  );
  assert.equal(retries.length, 1);
  assert.equal(retries[0].method, "editMessageText");
  assert.doesNotMatch(retries[0].text, /امتحان کن|درخواست بدی/);
  assert.equal(f.api.length, 2);
  assert.ok(f.calls.some((x) => x.text?.includes("Flash Lite")));
  await f.run("an:" + id + ":quick");
  await f.drain();
  assert.equal(f.api.length, 2);
});
test("no synthetic captions when preferred language is missing", async (t) => {
  const f = await app(t);
  await f.run("file:" + id + ":fa:srt");
  await f.drain();
  assert.equal(f.api.length, 0);
  assert.equal(f.store.one("SELECT result FROM jobs").result, "LANGUAGE");
  await f.run("translate:" + id + ":fa:srt");
  await f.drain();
  const doc = f.calls.find((c) => c.document);
  assert.ok(doc.document.name.endsWith(".fa.translated.srt"));
  assert.match(await doc.document.text(), /01:00:00,250 --> 01:00:02,250\nدوم/);
});
test("download automatic track, preserve timestamps, no Gemini call", async (t) => {
  const f = await app(t);
  await f.run("file:" + id + ":en:srt");
  await f.drain();
  const doc = f.calls.find((c) => c.document);
  assert.equal(doc.document.name, id + ".en.auto.srt");
  assert.ok(doc.caption.includes("خودکار"));
  assert.equal(f.api.length, 0);
});
test("limits, processing failures and user isolation", async (t) => {
  const f = await app(t);
  f.subLimit = true;
  f.fail = true;
  await f.run("file:" + id + ":en:srt");
  await f.run("an:" + id + ":timeline", 1);
  await f.drain();
  assert.deepEqual(
    f.store.q("SELECT result FROM jobs ORDER BY id").map((j) => j.result),
    ["SUB_LIMIT", "HTTP_503"],
  );
  assert.equal(f.store.day(1), 0);
  assert.equal(f.store.day(2), 0);
});
test("broadcast requires preview and can be cancelled, panel routes", async (t) => {
  const f = await app(t);
  for (const action of [
    "adm",
    "admSettings",
    "admPeople:active",
    "admUser:2",
    "admAI",
    "admStats",
    "admJobs",
    "admDonate",
    "admNews",
    "admSync",
    "admInput:notice",
  ])
    await f.run(action, 1);
  await f.run({ text: "test broadcast" }, 1);
  assert.equal(f.store.one("SELECT status FROM notices").status, "draft");
  await f.run("admSend:1", 1);
  await f.run("admStop:1", 1);
  await f.drain();
  assert.equal(f.store.one("SELECT status FROM notices").status, "cancelled");
  assert.ok(!f.calls.some((c) => c.chat_id === 2));
});

test("anonymous backup after 429, no credentials or user details", async (t) => {
  const f = await app(t);
  f.firstLimit = true;
  f.env.TRANSCRIPT_KEY = "test-only";
  const result = await subtitle(f.env, id, "en", false, undefined, f.store);
  assert.equal(result.source, "free");
  assert.equal(f.probes.length, 3);
  for (const { raw, opts } of f.probes) {
    assert.equal(opts.redirect, "manual");
    assert.doesNotMatch(
      JSON.stringify([raw, opts]),
      /test-only|mock|secret|chat_id|Bearer|User/,
    );
  }
  assert.deepEqual(JSON.parse(f.probes[1].opts.body), {
    url: real,
    lang: "en",
  });
});
test("direct track priority, bounded trust and metadata", async (t) => {
  const f = await app(t);
  const html = (url) =>
    JSON.stringify({
      captionTracks: [{ baseUrl: url, languageCode: "en", kind: "asr" }],
    });
  f.watchHtml = html(
    "https://www.youtube.com/api/timedtext?v=" + id + "&sig=private",
  );
  const x = await subtitle(f.env, id, "en", false, undefined, f.store);
  assert.equal(x.source, "youtube");
  assert.deepEqual(x.lines, [{ start: 250, end: 750, text: "direct" }]);
  assert.equal(f.ttls.get("v3:tracks:" + id), 30 * 86400);
  assert.doesNotMatch(JSON.stringify([...f.kv]), /sig=private/);
  f.kv.clear();
  f.watchHtml = html("https://outside.test/api/timedtext?v=" + id);
  assert.equal(
    (await subtitle(f.env, id, "en", false, undefined, f.store)).source,
    "transcribe",
  );
  assert.ok(!f.probes.some((p) => p.raw.includes("outside.test")));
});
test("users share a download and Telegram file, expired references recover", async (t) => {
  const f = await app(t);
  const file = "file:" + id + ":en:srt";
  await f.run(file, 1);
  await f.run(file);
  await f.drain();
  const docs = () => f.calls.filter((x) => x.document);
  assert.equal(docs().length, 2);
  assert.equal(typeof docs()[1].document, "string");
  assert.notEqual(+docs()[0].chat_id, +docs()[1].chat_id);
  assert.equal(f.ttls.get("v3:track:" + id + ":en"), 90 * 86400);
  f.failRef = true;
  await f.run(file);
  await f.drain();
  assert.ok(docs().at(-1).document.name.endsWith(".srt"));
  await f.run("file:" + id + ":en:txt");
  await f.drain();
  assert.ok(docs().at(-1).document.name.endsWith(".txt"));
  assert.equal(f.probes.length, 2);
});
test("quota waits for earliest reset, survives polling, resumes and permits cancellation", async (t) => {
  const f = await app(t);
  f.subLimit = true;
  const file = "file:" + id + ":en:srt";
  await f.run(file);
  await f.drain();
  assert.equal(f.store.pending(), 1);
  assert.ok(
    f.store.nextDue() > Date.now() + 85000 &&
      f.store.nextDue() < Date.now() + 100000,
  );
  await f.drain();
  assert.equal(f.probes.length, 3);
  await f.run("admCaptions", 1);
  assert.match(f.last().text, /TranscribeYouTube/);
  await f.run("cancel:1");
  assert.equal(f.store.pending(), 0);
  await f.run(file);
  await f.drain();
  assert.equal(f.store.pending(), 1);
  f.subLimit = false;
  f.store.q("UPDATE deferred SET due=0");
  f.store.set("cap:transcribe", {});
  await f.drain();
  assert.equal(f.store.pending(), 0);
  assert.equal(
    f.store.one("SELECT status FROM jobs WHERE id=2").status,
    "done",
  );
  assert.equal(f.api.length, 0);
});
test("no track cached for six hours, AI requires opt-in and admin permission", async (t) => {
  const f = await app(t);
  f.noTrack = true;
  for (const fmt of ["srt", "txt"]) {
    await f.run("file:" + id + ":en:" + fmt);
    await f.drain();
  }
  assert.equal(f.probes.length, 3);
  assert.equal(f.ttls.get("v3:missing:" + id + ":en"), 21600);
  await f.run("offer:" + id + ":en:srt");
  await f.drain();
  assert.equal(f.api.length, 0);
  await f.run("generate:" + id + ":en:srt");
  await f.drain();
  assert.equal(f.api.length, 1);
  const doc = f.calls.find((c) => c.document);
  assert.match(doc.caption, /Gemini/);
  assert.match(await doc.document.text(), /00:00:00,500 --> 00:00:02,500/);
  await f.run("admSet:generation:0", 1);
  await f.run("generate:" + id + ":fa:srt");
  assert.equal(f.store.active(2).length, 0);
});
test("reject malformed model timing and never cache it", async (t) => {
  const f = await app(t);
  f.invalidTime = true;
  await f.run("generate:" + id + ":en:srt");
  await f.drain();
  assert.equal(f.store.one("SELECT result FROM jobs").result, "SUB_FORMAT");
  assert.equal(f.kv.has("v3:speech:" + id + ":en"), false);
  assert.ok(!f.calls.some((c) => c.document));
});

test("public analyses coalesce for 30 days while questions stay private", async (t) => {
  const f = await app(t);
  const p = f.store.prefs();
  const results = await Promise.all(
    Array.from({ length: 3 }, () => analyze(f.env, id, "quick", "fa", p)),
  );
  assert.equal(results.filter((r) => !r.cached).length, 1);
  assert.equal(f.api.length, 1);
  const key = [...f.ttls.keys()].find((k) => k.startsWith("v3:analysis:"));
  assert.equal(f.ttls.get(key), 30 * 86400);
  await analyze(f.env, id, "quick", "fa", p);
  assert.equal(f.api.length, 1);
  const before = JSON.stringify([...f.kv]);
  await Promise.all(
    [1, 2].map(() => analyze(f.env, id, "ask", "fa", p, "private question")),
  );
  assert.equal(f.api.length, 3);
  assert.equal(JSON.stringify([...f.kv]), before);
});
test("Gemini quota errors do not cycle through multiple project keys", async (t) => {
  const f = await app(t);
  f.aiLimit = true;
  f.env.GEMINI_KEYS = ["mock-a", "mock-b"];
  await assert.rejects(
    analyze(f.env, id, "quick", "fa", { ...f.store.prefs(), fallback: false }),
    /HTTP_429/,
  );
  assert.equal(f.api.length, 1);
  assert.ok(!f.api[0].url.includes("mock-a"));
  assert.ok(![...f.kv.keys()].some((k) => k.startsWith("v3:analysis:")));
});
test("language fallback keeps original auto metadata and caches the chosen translation across formats", async (t) => {
  const f = await app(t);
  await assert.rejects(
    subtitle(f.env, id, "fa", false, undefined, f.store),
    /LANGUAGE/,
  );
  const en = await subtitle(f.env, id, "en", false, undefined, f.store);
  assert.equal(en.auto, true);
  for (const fmt of ["vtt", "txt"]) {
    await f.run("translate:" + id + ":fa:" + fmt);
    await f.drain();
  }
  assert.equal(f.ttls.get("v3:translated:" + id + ":fa"), 90 * 86400);
  assert.equal(f.api.length, 1);
  assert.equal(f.probes.length, 3);
});

test("three Gemini keys rotate across concurrent jobs and saved cursor, skipping cache hits", async (t) => {
  const f = await app(t);
  f.env.GEMINI_KEYS = '["key_A","key_B","key_A","key_C"]';
  const env = f.room.env;
  const answers = await Promise.all(
    Array.from({ length: 3 }, () =>
      runModel(env, ["flash"], [{ text: "demo" }], 32),
    ),
  );
  assert.deepEqual(
    answers.map((x) => x.key),
    [1, 2, 3],
  );
  await analyze(env, id, "quick", "fa", f.store.prefs());
  await analyze(env, id, "quick", "fa", f.store.prefs());
  await runModel(
    { ...f.env, aiStore: f.store },
    ["flash"],
    [{ text: "demo" }],
    32,
  );
  assert.deepEqual(
    f.api.map((a) => a.slot),
    ["key_A", "key_B", "key_C", "key_A", "key_B"],
  );
  assert.deepEqual(f.store.get("ai:rotation").counts, [2, 2, 1]);
  assert.doesNotMatch(JSON.stringify(f.store.get("ai:rotation")), /key_/);
});
test("authorization fallback reports correct original key number", async (t) => {
  const f = await app(t);
  f.env.GEMINI_KEYS = "key_A, key_B, key_C";
  f.reject = "key_A";
  const result = await runModel(f.room.env, ["lite"], [{ text: "demo" }], 32);
  assert.equal(result.key, 2);
  assert.deepEqual(
    f.api.map((a) => a.slot),
    ["key_A", "key_B"],
  );
});
test("3.8 inventory and generation stay private, pinned and independent of selection", async (t) => {
  const f = await app(t);
  f.env.GEMINI_KEYS = "key_A,key_B,key_C";
  f.reject = "key_B";
  await f.run("admProbe38", 2);
  await f.drain();
  assert.equal(f.api.length, 0);
  await f.run("admProbe38", 1);
  await f.drain();
  assert.deepEqual(
    f.api.map((a) => a.slot),
    ["key_A", "key_B", "key_C"],
  );
  assert.ok(
    f.api.every((a) => a.url.endsWith("gemini-3.8-flash:generateContent")),
  );
  await f.run("admListModels", 1);
  await f.drain();
  assert.equal(f.api.length, 3);
  const list = f.calls.find((c) => c.text?.includes("فهرست گوگل"));
  assert.equal(list.chat_id, 1);
  assert.match(list.text, /1, 2, 3.*\ngemini-3.8-flash/s);
  assert.doesNotMatch(list.text, /unsafe|key_/);
  assert.ok(f.calls.some((c) => c.text?.includes("HTTP_403")));
  assert.equal(f.store.prefs().model, "hydrogen");
  await f.run("admModel:flash38", 1);
  assert.equal(f.store.prefs().model, "flash38");
});

test("admin-only pinned tests report each key once without fallback or full credentials", async (t) => {
  const f = await app(t);
  const keys = ["1234", "abcd", "9810"].map(
    (s) => "dummy-private-credential-" + s,
  );
  f.env.GEMINI_KEYS = keys.join("\n");
  f.reject = keys[1];
  await f.run("admProbeAll", 2);
  await f.drain();
  assert.equal(f.api.length, 0);
  await f.run("admAI", 1);
  assert.ok(
    f
      .last()
      .reply_markup.inline_keyboard.flat()
      .some((x) => x.callback_data === "admProbeAll"),
  );
  await f.run("admProbeAll", 1);
  await f.drain();
  assert.deepEqual(
    f.api.map((a) => a.slot),
    keys,
  );
  const report = f.calls.find((c) => c.text?.includes("HTTP_403"));
  assert.equal(report.chat_id, 1);
  assert.match(
    report.text,
    /1234[\s\S]*OK[\s\S]*abcd[\s\S]*HTTP_403[\s\S]*9810[\s\S]*OK/,
  );
  assert.doesNotMatch(
    JSON.stringify([f.calls, [...f.kv], f.store.q("SELECT * FROM jobs")]),
    /dummy-private-credential/,
  );
  assert.equal(f.store.get("ai:rotation"), null);
});
test("admin gets private activity and switch reasons without video, prompt or title", async (t) => {
  const f = await app(t);
  f.failPrimary = true;
  await f.run({ text: real });
  await f.run("an:" + id + ":ask");
  await f.run({ text: "PRIVATE QUESTION" });
  await f.drain();
  const data = f.store.q("SELECT * FROM events ORDER BY id");
  assert.equal(data.length, 2);
  assert.equal(data[0].category, "ai");
  const reports = f.calls.filter(
    (c) => +c.chat_id === 1 && c.text?.includes("گزارش استودیو"),
  );
  assert.equal(reports.length, 1);
  assert.match(reports[0].text, /HTTP_503/);
  assert.match(reports[0].text, /پرسش/);
  assert.match(reports[0].text, /&lt;User&gt;/);
  assert.doesNotMatch(
    JSON.stringify([data, reports]),
    /PRIVATE QUESTION|DHjqpvDnNGE|JS |youtu|SECRET/,
  );
  await f.run("admStats:7", 1);
  assert.match(f.last().text, /نرخ موفقیت/);
  await f.run("admEvents:job:0", 1);
  assert.match(f.last().text, /پرسش/);
  await f.run("admEvents:ai:0", 1);
  assert.match(f.last().text, /HTTP_503/);
  await f.run("admNotify:notifyJobs:0:1", 2);
  assert.ok(f.store.prefs().notifyJobs);
  await f.run("admNotify:notifyJobs:0:1", 1);
  assert.equal(f.store.prefs().notifyJobs, false);
  await f.run("an:" + id + ":deep");
  await f.drain();
  assert.equal(f.api.length, 3);
  assert.equal(
    f.store.one("SELECT count(*) n FROM events WHERE pending=1").n,
    0,
  );
});
test("catalog monitor rotates without generation, avoids absent model and expires outages", async (t) => {
  const f = await app(t);
  const env = f.room.env;
  f.missingModel = true;
  await checkCatalog(env);
  await checkCatalog(env);
  assert.equal(f.catalog.length, 1);
  assert.equal(f.catalog[0].redirect, "manual");
  assert.equal(f.api.length, 0);
  const result = await runModel(
    env,
    ["hydrogen", "lite"],
    [{ text: "ok" }],
    512,
  );
  assert.equal(result.model, "lite");
  assert.equal(f.api.length, 1);
  f.missingModel = false;
  await checkCatalog(env, true);
  assert.equal(f.catalog.length, 5);
  assert.equal(
    (await runModel(env, ["hydrogen", "lite"], [{ text: "ok" }], 512)).model,
    "hydrogen",
  );
  await f.run("admHealth", 1);
  assert.match(f.last().text, /وضعیت Gemini/);
  await f.run("admNotify:monitor:0:1", 1);
  f.store.set("catalog:next", 0);
  await checkCatalog(env);
  assert.equal(f.catalog.length, 5);
});
test("a rejected key is skipped on future requests and all-key Lite test is pinned", async (t) => {
  const f = await app(t);
  f.env.GEMINI_KEYS = ["first", "second"];
  f.reject = "first";
  for (let i = 0; i < 3; i++)
    await runModel(f.room.env, ["flash", "lite"], [{ text: "ok" }], 128);
  assert.deepEqual(
    f.api.map((x) => x.slot),
    ["first", "second", "second", "second"],
  );
  await f.run("admProbeLite", 1);
  await f.drain();
  assert.equal(f.api.length, 6);
  assert.ok(f.api.slice(-2).every((x) => x.url.includes("flash-lite")));
  assert.equal(f.store.prefs().model, "hydrogen");
});

test("short YouTube transcripts survive uploads and file_id reuse without markup parsing", async (t) => {
  const f = await app(t);
  for (const uid of [1, 2]) {
    await f.run("file:" + id + ":en:srt", uid);
    await f.drain();
  }
  const docs = f.calls.filter((c) => c.method === "sendDocument");
  assert.equal(docs.length, 2);
  assert.equal(typeof docs[1].document, "string");
  for (const doc of docs) {
    assert.match(doc.caption, /<demo> & test next/);
    assert.ok(doc.caption.length <= 1024);
    assert.equal(doc.parse_mode, undefined);
  }
  assert.equal(f.api.length, 0);
});
test("long Persian captions arrive as RTL rich text with safe links, even for pre-reader file IDs", async (t) => {
  const f = await app(t);
  const lines = Array.from({ length: 80 }, (_, i) => ({
    start: i * 15000,
    end: i * 15000 + 1000,
    text: "این یک آزمایش <b> & سلام است.",
  }));
  f.kv.set("v3:track:" + id + ":fa", JSON.stringify({ lang: "fa", lines }));
  f.store.writeFile("sub/" + id + "/fa/vtt", { ids: ["oldref"], kind: "auto" });
  await f.run("file:" + id + ":fa:vtt");
  await f.drain();
  await f.finishText();
  const doc = f.calls.find((c) => c.document);
  assert.equal(doc.document, "oldref");
  assert.ok(doc.caption.length <= 1024);
  const rich = f.calls.find((c) => c.rich_message);
  assert.equal(rich.rich_message.is_rtl, true);
  assert.equal(rich.rich_message.skip_entity_detection, true);
  assert.ok(rich.reply_parameters.message_id > 0);
  assert.match(rich.rich_message.html, /&lt;b&gt; &amp;/);
  assert.match(rich.rich_message.html, /&amp;t=\d+s/);
  assert.equal(rich.rich_message.html.match(/سلام/g).length, 80);
  assert.equal(f.api.length + f.probes.length, 0);
});
test("very long reader has lossless, owner-only pages within Telegram limits", async (t) => {
  const f = await app(t);
  f.track = {
    language: "en",
    transcript: [{ start: 0, duration: 20, text: "🎬".repeat(41000) }],
  };
  await f.run("file:" + id + ":en:txt");
  await f.drain();
  const messages = () => f.calls.filter((c) => c.rich_message);
  const btn = JSON.parse(f.calls.find((c) => c.document).reply_markup)
    .inline_keyboard[0][0].callback_data;
  assert.equal(messages().length, 0);
  await f.finishText();
  const total = messages().length;
  assert.ok(total > 20);
  assert.equal(f.calls.filter((c) => c.document).length, 1);
  assert.equal(f.store.one("SELECT status FROM jobs").status, "done");
  await f.run(btn, 1);
  assert.equal(messages().length, total);
  assert.ok(
    messages().every(
      (m, i) =>
        m.rich_message.html.includes("Part " + (i + 1) + " of " + total) &&
        !m.reply_markup,
    ),
  );
  let length = 0;
  for (const msg of messages()) {
    const html = msg.rich_message.html;
    assert.ok(html.replace(/<[^>]+>/g, "").length <= 4000);
    assert.ok(html.isWellFormed());
    assert.equal(msg.rich_message.is_rtl, false);
    length += html.match(/🎬/gu).length;
  }
  assert.equal(length, 41000);
  assert.equal(f.probes.length, 2);
});
test("rejected rich messages fall back to bounded, plain continuation messages", async (t) => {
  const f = await app(t);
  f.noRich = true;
  f.track = {
    language: "en",
    transcript: [{ start: 0, duration: 20, text: "<text> & 🎬 ".repeat(1000) }],
  };
  await f.run("file:" + id + ":en:txt");
  await f.drain();
  const pages = () =>
    f.calls.filter((c) => c.method === "sendMessage" && c.text.includes("🎬"));
  await f.finishText();
  assert.ok(pages().length >= 3);
  assert.ok(
    pages().every(
      (p) => p.text.length <= 4096 && !p.parse_mode && p.text.isWellFormed(),
    ),
  );
  assert.equal(
    pages()
      .map((p) => p.text)
      .join("")
      .match(/🎬/gu).length,
    1000,
  );
  assert.equal(f.store.one("SELECT status FROM jobs").status, "done");
});
test("legacy long messages are repaginated and can be cancelled between sends", async (t) => {
  const f = await app(t);
  const key = "sub/" + id + "/fa/srt";
  f.store.writeFile(key, { ids: ["oldref"], kind: "auto" });
  f.store.writePages(key + "/0/0", {
    total: 1,
    blocks: Array.from({ length: 45 }, (_, i) => ({
      start: i * 15000,
      body: "آزمایش ".repeat(45),
    })),
  });
  await f.run("file:" + id + ":fa:srt");
  await f.drain();
  assert.equal(f.store.pending(), 0);
  assert.ok(f.store.readPages(key + "/0/0").total > 2);
  await f.textTick();
  await f.run("cancel:1");
  await f.finishText();
  assert.equal(f.calls.filter((c) => c.rich_message).length, 1);
  assert.equal(f.store.one("SELECT status FROM jobs").status, "cancelled");
  assert.equal(f.probes.length, 0);
});
test("Telegram throttling resumes from the unsent part without resending the file", async (t) => {
  const f = await app(t);
  f.track = {
    language: "en",
    transcript: [{ start: 0, duration: 20, text: "test ".repeat(2400) }],
  };
  await f.run("file:" + id + ":en:srt");
  await f.drain();
  await f.textTick();
  const call = f.room.tg.call.bind(f.room.tg);
  let limited = true;
  f.room.tg.call = async (method, ...args) => {
    if (method === "sendRichMessage" && limited) {
      limited = false;
      throw Object.assign(Error("TG_429"), { retryMs: 45000 });
    }
    return call(method, ...args);
  };
  await f.textTick();
  assert.ok(f.store.nextDue() > Date.now() + 40000);
  assert.equal(f.store.textDelivery(1).next, 1);
  await f.finishText();
  assert.equal(f.calls.filter((c) => c.document).length, 1);
  assert.equal(
    f.calls
      .filter((c) => c.rich_message)
      .map((m) => m.rich_message.html)
      .join("")
      .match(/test/g).length,
    2400,
  );
});
test("localized help, commands and menu descriptions stay separate", async (t) => {
  const f = await app(t);
  await f.run({ text: "/help" });
  assert.match(f.last().text, /راهنمای استودیو/);
  assert.doesNotMatch(f.last().text, /Shorts|Gemini|Studio/);
  assert.match(f.last().text, /\u2066SRT\u2069/);
  await f.run("lang:en");
  await f.run("help");
  assert.match(f.last().text, /Studio guide/);
  assert.doesNotMatch(f.last().text, /[آ-ی]/);
  await f.run("admSync", 1);
  const menus = f.calls.filter((c) => c.method === "setMyCommands");
  assert.ok(menus.some((c) => c.language_code === "en"));
  assert.ok(menus.some((c) => c.language_code === ""));
  for (const menu of menus) {
    const labels = menu.commands.map((c) => c.description).join("");
    assert.ok(!(/[آ-ی]/.test(labels) && /[a-zA-Z]/.test(labels)));
    assert.equal(
      menu.commands.some((c) => c.command === "admin"),
      menu.scope?.chat_id === 1,
    );
  }
});
for (const type of ["group", "supergroup"])
  test(
    type +
      " requires owner approval then replies directly to ordinary links in the same topic",
    async (t) => {
      const f = await app(t);
      const chat = { type, id: -1234, title: "my <test>" };
      const run = (x, u = 2) => f.run(x, u, "secret", undefined, chat);
      await run({ text: "hi" });
      assert.equal(f.calls.length, 0);
      await run({ text: real });
      assert.equal(
        f.store.one("SELECT status FROM bot_groups").status,
        "pending",
      );
      assert.equal(f.api.length + f.probes.length, 0);
      await run("admGroup:-1234:allow", 1);
      await f.run("admGroup:-1234:allow", 2);
      assert.equal(
        f.store.one("SELECT status FROM bot_groups").status,
        "pending",
      );
      await f.run("admGroups", 1);
      assert.match(f.last().text, /VideoBot/);
      await f.run("admGroup:-1234:allow", 1);
      await run({ text: "look " + real });
      const menu = f.last();
      assert.equal(menu.chat_id, chat.id);
      assert.equal(menu.reply_parameters.message_id, 7);
      assert.equal(menu.message_thread_id, 14);
      const action = menu.reply_markup.inline_keyboard[0][0].callback_data;
      await run(action, 3);
      assert.equal(f.store.active(chat.id).length, 0);
      await run(action);
      await run(action);
      assert.equal(f.store.active(chat.id).length, 1);
      await f.drain();
      assert.equal(f.store.one("SELECT status FROM jobs").status, "done");
      const answer = f.calls.find((c) => c.rich_message);
      assert.equal(answer.chat_id, chat.id);
      assert.equal(answer.message_thread_id, 14);
      assert.equal(f.store.day(2), 0);
      await f.run("admGroup:-1234:1", 1);
      await run({ caption: real });
      await run(f.last().reply_markup.inline_keyboard[1][1].callback_data);
      assert.equal(f.store.active(chat.id).length, 0);
      assert.match(f.last().text, /سهمیه/);
      await f.run("admGroup:-1234:5", 1);
      await run({ caption: real });
      await run(f.last().reply_markup.inline_keyboard[1][1].callback_data);
      await f.drain();
      const doc = f.calls.find((c) => c.document);
      assert.equal(+doc.chat_id, chat.id);
      assert.equal(+doc.message_thread_id, 14);
      await run({ text: real });
      await run(f.last().reply_markup.inline_keyboard[0][1].callback_data);
      await f.run("admGroup:-1234:deny", 1);
      await f.drain();
      assert.equal(f.api.length, 1);
      assert.equal(f.store.active(chat.id).length, 0);
      assert.equal(f.store.user(chat.id), undefined);
    },
  );
test("group privacy command, blocked members, channels and cross-chat callbacks", async (t) => {
  const f = await app(t);
  const chat = { type: "group", id: -100, title: "A" };
  const run = (value, uid = 2, c = chat) =>
    f.run(value, uid, "secret", undefined, c);
  await run({ text: "/yt@WrongBot" });
  await run({ text: real }, 4);
  await run({ text: real }, 2, { ...chat, type: "channel" });
  assert.equal(f.store.one("SELECT count(*) n FROM bot_groups").n, 0);
  await run({ text: "/yt@VideoBot" });
  await f.run("admGroup:-100:allow", 1);
  await run({ text: real });
  const action = f.last().reply_markup.inline_keyboard[0][0].callback_data;
  await run(action, 2, { ...chat, id: -222 });
  await run("admNews", 1);
  await run("an:" + id + ":deep");
  assert.equal(f.store.one("SELECT count(*) n FROM jobs").n, 0);
});
