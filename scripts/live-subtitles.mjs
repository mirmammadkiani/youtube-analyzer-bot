// Opt-in test: no Telegram or Gemini credentials, no writes to the production store.
import assert from "node:assert/strict";
import { subtitle, exportFiles } from "../src/subtitles.js";
const db = new Map(),
  kv = new Map(),
  calls = [];
const env = {
  BOT_KV: {
    get: async (k) => JSON.parse(kv.get(k) || "null"),
    put: async (k, v, options) => {
      assert.ok(options.expirationTtl);
      kv.set(k, v);
    },
  },
};
const network = globalThis.fetch;
globalThis.fetch = (raw, opts) => {
  const u = new URL(raw);
  assert.ok(
    [
      "www.youtube.com",
      "transcribeyoutube.com",
      "api.freetranscriptapi.com",
    ].includes(u.hostname),
  );
  assert.equal(u.protocol, "https:");
  assert.equal(opts.redirect, "manual");
  assert.ok(!opts.headers?.Authorization && !opts.headers?.["x-goog-api-key"]);
  calls.push(u.hostname);
  return network(raw, opts);
};
for (const [id, lang, pattern] of [
  ["DHjqpvDnNGE", "en", /javascript/i],
  ["arj7oStGLkU", "fa", /[آ-ی]/],
  ["jNQXAC9IVRw", "en", /elephant/i],
]) {
  const start = calls.length;
  const promises = Array.from({ length: 4 }, () =>
    subtitle(env, id, lang, false, undefined, db),
  );
  const [item, ...rest] = await Promise.all(promises);
  assert.ok(rest.every((x) => x.lines === item.lines));
  const used = calls.length;
  const srt = [...exportFiles(item.lines, "srt")].join("");
  assert.equal(item.lang, lang);
  assert.ok(item.lines.every((c) => c.start >= 0 && c.end > c.start));
  assert.ok(pattern.test(srt), "content mismatch " + id + " in srt");
  assert.equal(srt.match(/ --> /g)?.length, item.lines.length);
  const cached = await subtitle(env, id, lang, false, undefined, db);
  const txt = [...exportFiles(cached.lines, "txt")].join("");
  assert.ok(pattern.test(txt), "content mismatch " + id + " in txt");
  assert.equal(calls.length, used);
  console.log({
    id,
    lang,
    auto: item.auto,
    source: item.source,
    cues: item.lines.length,
    requests: calls.slice(start),
    repeat: 0,
  });
}
