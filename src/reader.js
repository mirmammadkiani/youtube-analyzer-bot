import { b, esc, keyboard, local } from "./telegram.js";
import { exportParts } from "./subtitles.js";
import { clock, watch, seconds } from "./youtube.js";

export function fileKey(j) {
  return [j.mode, j.video, j.lang, j.format].join("/");
}
const pageKey = (job, part, n) => fileKey(job) + "/" + part + "/" + n;

// Preserve the start of each paragraph for the seek link. Long unspaced
// strings can cross a boundary, so never break a UTF-16 surrogate pair.
function* splitText(text, limit) {
  for (let i = 0; i < text.length; ) {
    let end = Math.min(text.length, i + limit);
    if (end < text.length) {
      const space = text.lastIndexOf(" ", end);
      if (space > i + limit * 0.65) end = space;
      if (/[\uD800-\uDBFF]/.test(text[end - 1])) end--;
    }
    yield text.slice(i, end);
    i = text[end] === " " ? end + 1 : end;
  }
}
function* paragraphs(cues) {
  let start = 0,
    body = "";
  for (const cue of cues) {
    for (const text of splitText(cue.text, 900)) {
      if (
        body &&
        (body.length + text.length > 900 ||
          (body.length >= 380 && /[.!?؟…]$/.test(body)) ||
          (body.length >= 150 && cue.start - start > 90000))
      ) {
        yield { start, body };
        body = "";
      }
      if (!body) start = cue.start;
      body += (body ? " " : "") + text;
    }
  }
  if (body) yield { start, body };
}
export function saveText(db, job, part, cues) {
  // Leave room for title, numbering, timestamps and paragraph breaks within
  // Telegram's 32,768-character / 500-block limits.
  const pages = [[]];
  let used = 0;
  for (const p of paragraphs(cues)) {
    const cost = p.body.length + 24;
    if (used + cost > 32000 || pages.at(-1).length >= 190) {
      pages.push([]);
      used = 0;
    }
    pages.at(-1).push(p);
    used += cost;
  }
  pages.forEach((blocks, n) =>
    db.writePages(pageKey(job, part, n), { blocks, total: pages.length }),
  );
}

// Upgrade references created before the reader without another provider call.
export async function restoreText(studio, job, file) {
  const { db, env } = studio;
  if (db.readPages(pageKey(job, 0, 0))) return;
  const type =
    { generated: "speech", translation: "translated" }[file.kind] || "track";
  const key = ["v3", type, job.video, job.lang].join(":");
  const cached = await env.BOT_KV.get(key, "json").catch(() => null);
  if (!cached?.lines?.length) return;
  const parts = [...exportParts(cached.lines, job.format)];
  if (parts.length === file.ids.length)
    parts.forEach((p, i) => saveText(db, job, i, p.cues));
}
const callback = (job, part, page, chunk = 0) =>
  ["read", job.id, part, page, chunk].join(":");
export function withText(db, job, part, header, rows, lang) {
  const page = db.readPages(pageKey(job, part, 0));
  if (!page) return { caption: header, rows };
  const text = page.blocks.map((p) => p.body).join(" ");
  const caption = header + "\n\n" + text;
  if (page.total === 1 && caption.length <= 1024) return { caption, rows };
  return {
    caption: header,
    page,
    rows: [
      [b(local(lang)("خواندن متن", "Read transcript"), callback(job, part, 0))],
      ...rows,
    ],
  };
}

export async function sendText(tg, job, part, lang, n, page, reply, chunk = 0) {
  const t = local(lang);
  const { total, blocks } = page;
  const base = {
    chat_id: job.uid,
    disable_notification: true,
    ...(reply
      ? {
          reply_parameters: {
            message_id: reply,
            allow_sending_without_reply: true,
          },
        }
      : {}),
  };
  const nav = (next, section = 0) =>
    next < total
      ? {
          reply_markup: keyboard([
            [
              b(
                t("ادامهٔ متن", "Continue") +
                  (section ? "" : "  ·  " + (next + 1) + "/" + total),
                callback(job, part, next, section),
                "primary",
              ),
            ],
          ]),
        }
      : {};
  if (!chunk) {
    const header =
      esc(job.title) + (total > 1 ? "  ·  " + (n + 1) + "/" + total : "");
    const html =
      "<h2>" +
      header +
      "</h2>" +
      blocks
        .map(
          ({ start, body }) =>
            '<p><a href="' +
            watch(job.video) +
            "&amp;t=" +
            seconds(start) +
            's">' +
            clock(start) +
            "</a>  " +
            esc(body) +
            "</p>",
        )
        .join("");
    try {
      return await tg.call("sendRichMessage", {
        ...base,
        ...nav(n + 1),
        rich_message: {
          html,
          is_rtl: job.lang === "fa",
          skip_entity_detection: true,
        },
      });
    } catch (error) {
      if (!["TG_400", "TG_404"].includes(error.message)) throw error;
    }
  }
  const texts = [...splitText(blocks.map((p) => p.body).join("\n\n"), 4000)];
  if (!texts[chunk]) return;
  return tg.call("sendMessage", {
    ...base,
    ...(chunk + 1 < texts.length ? nav(n, chunk + 1) : nav(n + 1)),
    text: texts[chunk],
    link_preview_options: { is_disabled: true },
  });
}
export async function readMore(c, id, part, n, chunk) {
  const { db, tg, user } = c;
  const job = db.one(
    "SELECT * FROM jobs WHERE id=? AND uid=? AND status IN ('done','running') AND mode IN ('sub','translate','generate')",
    id,
    user.id,
  );
  const page = job && db.readPages(pageKey(job, part, n));
  if (!page || n >= page.total)
    return tg.page(
      user.id,
      local(user.lang)(
        "این متن دیگر در دسترس نیست. فایل را دوباره درخواست کن.",
        "Transcript unavailable. Request the file again.",
      ),
    );
  return sendText(tg, job, part, user.lang, n, page, undefined, chunk);
}
