export const videoPattern = /^[\w-]{11}$/;
export const canonical = id => "https://www.youtube.com/watch?v=" + id;
const youtubeHost = /^(?:(?:www|m|music|gaming|kids|studio|tv)\.)?(?:youtube\.com|youtube-nocookie\.com|youtu\.be|youtubekids\.com)$/i;

function decodeLink(raw, depth = 0) {
  if (depth > 3) return null;
  let url;
  try {
    url = new URL(raw, "https://www.youtube.com");
    if (!youtubeHost.test(url.hostname) || url.username || url.password || url.port ||
        !["http:", "https:"].includes(url.protocol)) return null;
    if (url.hash.startsWith("#/")) return decodeLink(url.hash.slice(1), depth + 1);
    const path = decodeURIComponent(url.pathname).split("/").filter(Boolean);
    const type = path[0]?.toLowerCase();
    const param = key => url.searchParams.get(key);
    if (["attribution_link", "redirect", "oembed"].includes(type)) {
      const inner = param("u") || param("q") || param("url");
      return inner ? decodeLink(inner, depth + 1) : null;
    }
    const id = url.hostname.endsWith("youtu.be") ? path[0] :
      ["shorts","live","embed","v","e","video","watch","vi","short","w"].includes(type) && path[1]
        ? path[1].split("&")[0] : param("v") || param("vi") || param("video_id") || param("videoId");
    if (videoPattern.test(id || "")) return { videoId: id, url: canonical(id) };
    if (type === "clip" && /^[\w-]{6,128}$/.test(path[1] || ""))
      return { clip: true, page: "https://www.youtube.com/clip/" + path[1] };
    if (/^[\w-]{2,128}$/.test(param("list") || ""))
      return { page: "https://www.youtube.com/playlist?list=" + param("list") };
    if (type?.startsWith("@") || ["user","channel","c"].includes(type)) {
      const isHandle = type.startsWith("@");
      const name = path[isHandle ? 0 : 1];
      if (!name || !/^@?[\p{L}\p{N}_.-]+$/u.test(name)) return null;
      const tab = path[isHandle ? 1 : 2];
      const channel = isHandle ? name : type + "/" + name;
      return { live: tab === "live", page: "https://www.youtube.com/" + channel + "/" +
        (["shorts","streams","live"].includes(tab) ? tab : "videos") };
    }
  } catch { return null; }
  return null;
}

export function links(text) {
  const unique = new Map();
  const pattern = /(?:https?:\/\/|\/\/)?(?:[\w-]+\.)*(?:youtube\.com|youtu\.be|youtube-nocookie\.com|youtubekids\.com)\/[^\s<>"'،؛؟\u200b-\u200f]+/gi;
  for (const match of text.matchAll(pattern)) {
    if (match.index && /[\w@./=-]/.test(text[match.index - 1])) continue;
    let raw = match[0].replace(/&amp;/gi, "&").replace(/[)\]},.!?;:]+$/, "");
    if (!/^https?:\/\//i.test(raw)) raw = "https://" + raw.replace(/^\/\//, "");
    const item = decodeLink(raw);
    if (item) unique.set(item.url || item.page, item);
  }
  return [...unique.values()];
}

export async function publicVideos(item) {
  const response = await fetch(item.page, { redirect: "manual", signal: AbortSignal.timeout(5500) });
  if (!response.ok) return [];
  const html = await response.text();
  if (item.clip || item.live) {
    const id = html.match(/<meta itemprop="videoId" content="([\w-]{11})"/)?.[1]
      || html.match(/"videoDetails":\{"videoId":"([\w-]{11})"/)?.[1];
    return id ? [id] : [];
  }
  const ids = new Set();
  for (const m of html.matchAll(/"(?:playlistVideoRenderer|videoRenderer|reelItemRenderer|shortsLockupViewModel)":\{.{0,1000}?"videoId":"([\w-]{11})"/g)) {
    ids.add(m[1]);
    if (ids.size === 12) break;
  }
  for (const m of html.matchAll(/"contentId":"([\w-]{11})","contentType":"LOCKUP_CONTENT_TYPE_VIDEO"|"reelWatchEndpoint":\{"videoId":"([\w-]{11})"/g)) {
    if (ids.size >= 12) break;
    ids.add(m[1] || m[2]);
  }
  return [...ids];
}
