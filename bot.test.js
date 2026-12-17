import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import assert from "node:assert/strict";
import worker, { Studio } from "./worker.js";
import { parseLinks, watch } from "./src/youtube.js";
import { normalize, exportFiles, subtitle } from "./src/subtitles.js";
import { analyze } from "./src/ai.js";
import { renderArticle } from "./src/telegram.js";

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
      put: async (k, v) => kv.set(k, v),
    },
    ADMIN_ID: "1",
    TELEGRAM_TOKEN: "mock",
    WEBHOOK_SECRET: "secret",
    GEMINI_KEYS: "mock",
  };
  const room = new Studio(ctx, env);
  await init;
  const f = { room, env, kv, store: room.db, calls, api, track };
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
      if (method === "sendRichMessage" && f.noRich)
        return Response.json({ ok: false, error_code: 400 });
      return Response.json({
        ok: true,
        result: { message_id: 100 + calls.length },
      });
    }
    if (u.pathname === "/oembed")
      return Response.json({ title: "JS <demo>", author_name: "Example" });
    if (u.hostname === "api.freetranscriptapi.com") {
      if (f.subLimit) return new Response("", { status: 429 });
      if (u.pathname.endsWith("/languages"))
        return Response.json({
          languages: [{ code: "en", auto_generated: true }],
        });
      return Response.json(f.track);
    }
    if (u.hostname === "generativelanguage.googleapis.com") {
      const body = JSON.parse(opts.body);
      api.push({ url: raw, body });
      if (f.fail || (f.failPrimary && raw.includes("hydrogen")))
        return new Response("", { status: 503 });
      const text = body.generationConfig.responseSchema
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
  f.run = async (value, uid = 2, secret = "secret", key = ++seq) => {
    const from = { id: uid, first_name: "<User>" },
      message = { from, message_id: 7, chat: { id: uid, type: "private" } };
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
test("slow primary uses lite, successful result cached, legacy client receives HTML", async (t) => {
  const f = await app(t);
  f.noRich = f.failPrimary = true;
  await f.run("an:" + id + ":quick");
  await f.drain();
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

test("optional transcript key stays in provider headers", async (t) => {
  const env = {
    TRANSCRIPT_KEY: "test-only",
    BOT_KV: { get: async () => null, put: async () => {} },
  };
  let seen = 0;
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    assert.equal(new URL(url).origin, "https://api.freetranscriptapi.com");
    assert.equal(opts.headers.Authorization, "Bearer test-only");
    assert.equal(url.includes("test-only"), false);
    assert.equal(opts.redirect, "manual");
    seen++;
    return Response.json(url.includes("languages?") ? { languages: [] } : track);
  });
  await subtitle(env, id, "en", false);
  assert.equal(seen, 2);
});
