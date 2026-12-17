// YouTube's public watch page exposes temporary caption URLs. Never persist those URLs.
const encoder = new TextEncoder();
import { videoPattern } from "./links.js";

export function parseTracks(html) {
  const match = /"captionTracks"\s*:\s*\[/.exec(html);
  if (!match) {
    if (!/"playabilityStatus"\s*:\s*\{\s*"status"\s*:\s*"OK"/.test(html))
      throw Error("یوتیوب دسترسی به فهرست زیرنویس این ویدیو را نداد.");
    return [];
  }
  const start = match.index + match[0].length - 1;
  let depth = 0, quoted = false;
  for (let i = start; i < html.length; i++) {
    const ch = html[i];
    if (quoted && ch === "\\") { i++; continue; }
    if (ch === '"') quoted = !quoted;
    if (quoted) continue;
    if (ch === "[") depth++;
    if (ch === "]" && --depth === 0) {
      return JSON.parse(html.slice(start, i + 1)).filter(track => {
        try {
          const url = new URL(track.baseUrl);
          return url.origin === "https://www.youtube.com" && url.pathname === "/api/timedtext"
            && !url.username && !url.password && /^[\w-]{1,24}$/.test(track.languageCode);
        } catch { return false; }
      });
    }
  }
  throw Error("فهرست زیرنویس ناقص دریافت شد.");
}

async function fetchText(url) {
  const response = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(6500) });
  if (!response.ok) throw Error("یوتیوب دریافت زیرنویس را نپذیرفت.");
  return response.text();
}

function timestamp(ms) {
  const pad = n => String(Math.floor(n)).padStart(2, "0");
  return pad(ms / 3600000) + ":" + pad(ms / 60000 % 60) + ":" + pad(ms / 1000 % 60)
    + "," + String(ms % 1000).padStart(3, "0");
}

export function* captionFiles(events, format, limit = 4_000_000) {
  let blocks = [], bytes = 0, lastEnd = 0;
  for (const event of events) {
    const text = event.segs?.map(seg => seg.utf8 || "").join("").trim().replace(/\r?\n+/g, "\n");
    const start = event.tStartMs;
    if (!text || !Number.isSafeInteger(start) || start < 0) continue;
    const end = start + (Number.isSafeInteger(event.dDurationMs) && event.dDurationMs > 0 ? event.dDurationMs : 2000);
    const body = format === "txt" ? text + "\n" :
      timestamp(start) + " --> " + timestamp(end) + "\n" + text + "\n\n";
    const size = encoder.encode(body).length + 16;
    if (size > limit) throw Error("یک بخش از زیرنویس بیش از حد بزرگ است.");
    if (blocks.length && bytes + size > limit) {
      yield blocks.join("");
      blocks = [];
      bytes = 0;
    }
    blocks.push((format === "srt" ? (blocks.length + 1) + "\n" : "") + body);
    bytes += size;
    lastEnd = end;
  }
  if (!lastEnd) throw Error("زیرنویس قابل خواندن نیست. زبان دیگری را امتحان کنید.");
  yield blocks.join("");
}

function trackId(track) {
  return track.languageCode + (track.kind === "asr" ? "-a" : "-m");
}

// Opt-in provider. Only request existing captions, never generated transcripts.
async function nativeTranscript(key, id, lang) {
  const params = new URLSearchParams({ url: "https://youtu.be/" + id, mode: "native", text: "false" });
  if (lang) params.set("lang", lang);
  const root = "https://api.supadata.ai/v1/transcript";
  const signal = AbortSignal.timeout(8500);
  const options = { signal, redirect: "manual", headers: { "x-api-key": key } };
  let response = await fetch(root + "?" + params, options);
  if (!response.ok) throw Error("دریافت زیرنویس از مسیر پشتیبان ممکن نشد.");
  let data = await response.json();
  if (response.status === 202) {
    const job = encodeURIComponent(data.jobId);
    for (let i=0; i<3; i++) {
      await new Promise(resolve => setTimeout(resolve, 1200));
      response = await fetch(root + "/" + job, options);
      if (!response.ok) break;
      const poll = await response.json();
      if (poll.status === "completed") { data = poll.result || poll; break; }
      if (poll.status === "failed") break;
    }
  }
  if (!Array.isArray(data.content) || !data.content.length || !/^[\w-]{1,24}$/.test(data.lang)
      || (lang && data.lang.toLowerCase() !== lang.toLowerCase()))
    throw Error("متن زیرنویس انتخابی در دسترس نیست.");
  return { languageCode: data.lang, events: data.content.map(c => ({
    tStartMs: Math.round(c.offset), dDurationMs: Math.round(c.duration), segs: [{ utf8: c.text }],
  })) };
}

export async function captions(data, chat, send, upload, nativeKey) {
  const [action, id, token, fmt] = data.split(":");
  if (!videoPattern.test(id)) return;
  let tracks;
  try { tracks = parseTracks(await fetchText("https://www.youtube.com/watch?v=" + id)); }
  catch (e) { if (!nativeKey) throw e; tracks = []; }
  if (nativeKey && !tracks.length) tracks = [{ languageCode: "default", name: {simpleText:"زبان اصلی"} }];
  if (!tracks.length) return send(chat, "برای این ویدیو زیرنویس عمومی پیدا نشد.");
  if (action === "subs") {
    const offset = Math.max(0, Number(token) || 0);
    const rows = tracks.slice(offset, offset + 8).map((t, i) => {
      const label = (t.name?.simpleText || t.name?.runs?.[0]?.text || t.languageCode)
        + (t.kind === "asr" ? " · خودکار" : "");
      const key = "subfile:" + id + ":" + (offset + i) + "." + trackId(t) + ":";
      return ["srt","txt"].map(f => ({ text: label + " · " + f.toUpperCase(), callback_data: key + f }));
    });
    const nav = [];
    if (offset) nav.push({ text: "قبلی", callback_data: "subs:" + id + ":" + (offset - 8) });
    if (offset + 8 < tracks.length) nav.push({ text: "بعدی", callback_data: "subs:" + id + ":" + (offset + 8) });
    if (nav.length) rows.push(nav);
    return send(chat, "زیرنویس یوتیوب را انتخاب کن.\nSRT برای پخش همراه ویدیو و TXT برای خواندن متن است.", {
      reply_markup: { inline_keyboard: rows },
    });
  }
  const [index, expected] = token.split(".");
  const track = tracks[index];
  if (!track || trackId(track) !== expected || !["srt","txt"].includes(fmt))
    throw Error("فهرست تغییر کرده. دوباره زبان را انتخاب کنید.");
  let events, source = trackId(track), lang = track.languageCode;
  try {
    const url = new URL(track.baseUrl);
    url.searchParams.set("fmt", "json3");
    const raw = await fetchText(url);
    if (!raw.trim()) throw Error("یوتیوب فایل خالی برگرداند. بعداً دوباره امتحان کنید.");
    events = JSON.parse(raw).events || [];
    if (!events.some(e => e.segs?.some(s => s.utf8?.trim())))
      throw Error("زیرنویس قابل خواندن نیست.");
  } catch (error) {
    if (!nativeKey) throw error;
    const transcript = await nativeTranscript(nativeKey, id, lang === "default" ? null : lang);
    events = transcript.events;
    lang = transcript.languageCode;
    source = lang + "-native";
  }
  let part = 0;
  for (const content of captionFiles(events, fmt)) {
    const name = id + "." + source + ".part" + (++part) + "." + fmt;
    const result = await upload(chat, name, content, "زیرنویس یوتیوب · " + lang + " · بخش " + part);
    if (!result.ok) throw Error("تلگرام بخش " + part + " را دریافت نکرد. دوباره امتحان کنید.");
  }
}
