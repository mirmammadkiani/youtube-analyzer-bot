import { clock, cached } from "./youtube.js";
import { translateLines } from "./ai.js";

const root = "https://api.freetranscriptapi.com/v1/";
async function read(env, path, id, lang) {
  const params = new URLSearchParams({ video_url: id });
  if (lang) params.set("lang", lang);
  const options = { redirect: "manual", signal: AbortSignal.timeout(17000) };
  if (env.TRANSCRIPT_KEY) options.headers = { Authorization: "Bearer " + env.TRANSCRIPT_KEY };
  const r = await fetch(root + path + "?" + params, options);
  if (r.status === 429) throw Error("SUB_LIMIT");
  if (r.status === 404) throw Error("NO_TRACK");
  if (!r.ok) throw Error("SUB_SERVICE");
  return r.json();
}

export async function languages(env, id) {
  return cached(env, "v2:languages:" + id, async () => {
    const { languages = [] } = await read(env, "languages", id);
    return languages
      .filter((t) => /^[\w-]{1,16}$/.test(t.code))
      .map((t) => ({ code: t.code, auto: t.auto_generated === true }));
  });
}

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

export async function native(env, id, lang) {
  return cached(
    env,
    "v2:native:" + id + ":" + lang,
    async () => {
      const d = await read(env, "transcript", id, lang);
      const code = String(d.language || "").toLowerCase();
      if (!/^[a-z]{2,3}(-[\w-]+)?$/.test(code)) throw Error("SUB_FORMAT");
      return { lang: code, lines: normalize(d.transcript) };
    },
    604800,
  );
}

function base(lang) {
  return lang.split("-")[0].toLowerCase();
}

export async function subtitle(
  env,
  id,
  lang,
  translate,
  check = async () => {},
) {
  let source;
  const tracks = await languages(env, id).catch(() => []);
  const exact = tracks.filter((t) => base(t.code) === lang);
  const target = exact.find((t) => !t.auto) || exact[0];
  const desired = target?.code || lang;
  source = await native(env, id, desired);
  await check();
  if (base(source.lang) === lang) {
    return {
      ...source,
      auto: exact.length > 0 && exact.every((t) => t.auto),
      translated: false,
    };
  }
  if (!translate) throw Error("LANGUAGE");
  const lines = await cached(
    env,
    "v2:translation:" + id + ":" + source.lang + ":" + lang,
    async () => {
      const output = [];
      for (let i = 0; i < source.lines.length; i += 65) {
        await check();
        const batch = source.lines.slice(i, i + 65);
        const translated = await translateLines(
          env,
          batch.map((c) => c.text),
          lang,
        );
        output.push(...batch.map((c, j) => ({ ...c, text: translated[j] })));
      }
      return output;
    },
    604800,
  );
  return { lang, from: source.lang, lines, translated: true };
}

const stamp = (ms) =>
  clock(ms, true) + "," + String(ms % 1000).padStart(3, "0");
export function* exportFiles(cues, fmt, limit = 4_000_000) {
  if (!["srt", "txt", "vtt"].includes(fmt) || !cues.length)
    throw Error("SUB_FORMAT");
  const encoder = new TextEncoder();
  const header = fmt === "vtt" ? "WEBVTT\n\n" : "";
  let data = [],
    size = header.length;
  for (const cue of cues) {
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
      yield header + data.join("");
      data = [];
      size = header.length;
    }
    data.push((fmt === "srt" ? data.length + 1 + "\n" : "") + line);
    size += bytes;
  }
  if (data.length) yield header + data.join("");
}
