import { clock, cached } from "./youtube.js";
import { translateLines, speechCaptions } from "./ai.js";
import { DAY, fetchCaptions } from "./sources.js";

export function normalize(lines) {
  if (!Array.isArray(lines)) throw Error("NO_TRACK");
  const cues = [];
  for (const line of lines) {
    const text = String(line.text || "")
      .replace(/&amp;/g, "&")
      .replace(/&#39;/g, "'")
      .replace(/&quot;/g, '"')
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/[\u0000-\u001f\s]+/g, " ")
      .trim();
    if (!text) continue;
    const start = Math.round(Number(line.start) * 1000),
      duration = Math.round(Number(line.duration) * 1000);
    if (
      !Number.isSafeInteger(start) ||
      start < 0 ||
      !Number.isSafeInteger(duration) ||
      duration < 0
    )
      throw Error("SUB_FORMAT");
    cues.push({ start, end: start + duration, text });
  }
  if (!cues.length) throw Error("NO_TRACK");
  cues.sort((a, b) => a.start - b.start);
  for (const [i, cue] of cues.entries())
    if (cue.end === cue.start)
      cue.end =
        cues[i + 1]?.start > cue.start ? cues[i + 1].start : cue.start + 1500;
  return cues;
}

export async function subtitle(env, id, lang, translate, check = () => {}, db) {
  const translationKey = "v3:translated:" + id + ":" + lang;
  if (translate) {
    const old = await env.BOT_KV.get(translationKey, "json").catch(() => null);
    if (old?.lines) return old;
  }
  const source = await fetchCaptions(env, id, lang, normalize, db);
  check();
  if (source.lang === lang) return { ...source, translated: false };
  if (!translate) throw Error("LANGUAGE");
  const output = [];
  for (let i = 0; i < source.lines.length; i += 65) {
    check();
    const batch = source.lines.slice(i, i + 65);
    const translated = await cached(
      env,
      translationKey +
        ":" +
        source.lang +
        ":" +
        i +
        ":" +
        batch[0].start +
        ":" +
        batch.length,
      () =>
        translateLines(
          env,
          batch.map((c) => c.text),
          lang,
        ),
      DAY,
    );
    output.push(...batch.map((c, j) => ({ ...c, text: translated[j] })));
  }
  const value = { lang, from: source.lang, lines: output, translated: true };
  if (JSON.stringify(value).length < 4000000)
    await env.BOT_KV.put(translationKey, JSON.stringify(value), {
      expirationTtl: 90 * DAY,
    }).catch(() => {});
  return value;
}

export function generateCaptions(env, id, lang, prefs) {
  return cached(
    env,
    "v3:speech:" + id + ":" + lang,
    () => speechCaptions(env, id, lang, prefs),
    90 * DAY,
  );
}

const stamp = (ms) =>
  clock(ms, true) + "," + String(ms % 1000).padStart(3, "0");
export function* exportFiles(cues, fmt, limit) {
  for (const part of exportParts(cues, fmt, limit)) yield part.content;
}
export function* exportParts(cues, fmt, limit = 4_000_000) {
  if (!["srt", "txt", "vtt"].includes(fmt) || !cues.length)
    throw Error("SUB_FORMAT");
  const encoder = new TextEncoder();
  const header = fmt === "vtt" ? "WEBVTT\n\n" : "";
  let first = 0,
    data = [],
    size = header.length;
  for (const [index, cue] of cues.entries()) {
    const range = stamp(cue.start) + " --> " + stamp(cue.end);
    const line =
      (fmt === "txt"
        ? ""
        : (fmt === "vtt" ? range.replaceAll(",", ".") : range) + "\n") +
      cue.text +
      (fmt === "txt" ? "\n" : "\n\n");
    const bytes = encoder.encode(line).length + 16;
    if (bytes + header.length > limit) throw Error("SUB_FORMAT");
    if (size + bytes > limit) {
      yield { content: header + data.join(""), cues: cues.slice(first, index) };
      first = index;
      data = [];
      size = header.length;
    }
    data.push((fmt === "srt" ? data.length + 1 + "\n" : "") + line);
    size += bytes;
  }
  if (data.length)
    yield { content: header + data.join(""), cues: cues.slice(first) };
}
