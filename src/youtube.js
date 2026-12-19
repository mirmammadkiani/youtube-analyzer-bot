export const valid = (id) => typeof id === "string" && /^[\w-]{11}$/.test(id);
export const watch = (id) => "https://www.youtube.com/watch?v=" + id;
export const seconds = (ms) => Math.floor(ms / 1000);
export function clock(ms, full = false) {
  const t = seconds(ms);
  const fields = [Math.floor(t / 3600), Math.floor(t / 60) % 60, t % 60];
  if (!full && !fields[0]) fields.shift();
  return fields.map((v) => String(v).padStart(2, "0")).join(":");
}

const hosts =
  /^(?:(?:www|m|music|studio|gaming|kids|tv)\.)?(?:youtube\.com|youtu\.be|youtubekids\.com|youtube-nocookie\.com)$/;
function decode(value, depth = 0) {
  if (depth > 3) return;
  try {
    const u = new URL(value, "https://www.youtube.com");
    if (
      !hosts.test(u.hostname) ||
      u.username ||
      u.password ||
      u.port ||
      !/^https?:$/.test(u.protocol)
    )
      return;
    const get = (k) => u.searchParams.get(k);
    const [first = "", next = "", tab] = decodeURIComponent(u.pathname)
      .split("/")
      .filter(Boolean);
    if (u.hash.startsWith("#/")) return decode(u.hash.slice(1), depth + 1);
    if (["redirect", "attribution_link", "oembed"].includes(first))
      return decode(get("url") || get("u") || get("q") || "", depth + 1);
    const pathID =
      /^(shorts?|live|embed|v|e|watch|video|vi|w)$/.test(first) &&
      next.split("&")[0];
    const id = u.hostname.endsWith("youtu.be")
      ? first
      : [pathID, ...["v", "videoId", "video_id", "vi"].map(get)].find(valid);
    if (valid(id)) return { id };
    if (/^[\w-]{2,160}$/.test(get("list") || ""))
      return { path: "playlist?list=" + get("list") };
    if (first === "clip" && /^[\w-]{5,140}$/.test(next))
      return { path: "clip/" + next, original: true };
    const handle = first.startsWith("@");
    if (handle || ["channel", "c", "user"].includes(first)) {
      const name = handle ? first : next;
      if (!/^@?[\p{L}\p{N}_.-]+$/u.test(name)) return;
      const section = (handle ? next : tab) || "videos";
      return {
        path:
          (handle ? name : first + "/" + name) +
          "/" +
          (["streams", "shorts", "live"].includes(section)
            ? section
            : "videos"),
        original: section === "live",
      };
    }
  } catch {}
}

export function parseLinks(message) {
  const text = [
    message.text || message.caption || "",
    ...(message.entities || message.caption_entities || []).map(
      (x) => x.url || "",
    ),
  ].join("\n");
  const found = new Map();
  const urls =
    /(?:https?:\/\/|\/\/)?(?:[\w-]+\.)*(?:youtu\.be|youtube\.com|youtube-nocookie\.com|youtubekids\.com)\/[^\s<>"'،؟؛\u200b-\u200f]+/gi;
  for (const m of text.matchAll(urls)) {
    if (m.index && /[.\w@=\/-]/.test(text[m.index - 1])) continue;
    const raw = m[0].replace(/&amp;/gi, "&").replace(/[)\]}.!?,;:]+$/, "");
    const item = decode(
      /^https?:/i.test(raw) ? raw : "https://" + raw.replace(/^\/\//, ""),
    );
    if (item) found.set(item.id || item.path, item);
    if (found.size === 12) break;
  }
  return [...found.values()];
}

export async function collection(item) {
  const r = await fetch("https://www.youtube.com/" + item.path, {
    redirect: "manual",
    signal: AbortSignal.timeout(6000),
  });
  if (!r.ok) return [];
  const page = await r.text();
  if (item.original) {
    const id = page.match(
      /(?:<meta itemprop="videoId" content=|"videoDetails":\{"videoId":)"([\w-]{11})"/,
    )?.[1];
    return id ? [id] : [];
  }
  const ids = new Set();
  for (const m of page.matchAll(
    /"contentId":"([\w-]{11})","contentType":"LOCKUP_CONTENT_TYPE_VIDEO"|"(?:playlistVideoRenderer|videoRenderer|reelWatchEndpoint)":\{"videoId":"([\w-]{11})"/g,
  )) {
    ids.add(m[1] || m[2]);
    if (ids.size === 12) break;
  }
  return [...ids];
}

// Each Durable Object has its own request group. Never share promises across Worker contexts.
const groups = new WeakMap();
export function shared(env, key, operation) {
  // Job-local wrappers share the same Studio store, but not cancellation.
  const owner = env.aiStore ?? env;
  let group = groups.get(owner);
  if (!group) groups.set(owner, (group = new Map()));
  if (group.has(key)) {
    return group.get(key).catch(error => {
      if (!["CANCELLED", "OFF"].includes(error.message)) throw error;
      env.checkJob?.();
      return shared(env, key, operation);
    });
  }
  const pending = Promise.resolve()
    .then(operation)
    .finally(() => group.delete(key));
  group.set(key, pending);
  return pending;
}
export function cached(env, key, load, ttl = 86400) {
  return shared(env, "cache:" + key, () => readThrough(env, key, load, ttl));
}
async function readThrough(env, key, load, ttl) {
  const old = await env.BOT_KV.get(key, "json").catch(() => null);
  if (old) return old;
  const value = await load();
  if (value && JSON.stringify(value).length < 4000000)
    await env.BOT_KV.put(key, JSON.stringify(value), {
      expirationTtl: ttl,
    }).catch(() => {});
  return value;
}
export async function metadata(env, id) {
  return (
    (await cached(env, "v2:meta:" + id, async () => {
      const r = await fetch(
        "https://www.youtube.com/oembed?format=json&url=" +
          encodeURIComponent(watch(id)),
        { redirect: "manual", signal: AbortSignal.timeout(4200) },
      );
      if (!r.ok) return null;
      const data = await r.json();
      return {
        title: data.title.slice(0, 150),
        author: (data.author_name || "").slice(0, 80),
      };
    }).catch(() => null)) || { title: id, author: "" }
  );
}
