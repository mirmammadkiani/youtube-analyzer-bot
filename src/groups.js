import { b, esc, count, keyboard } from "./telegram.js";
import { parseLinks, valid, watch } from "./youtube.js";
import { readMore } from "./reader.js";

export const group = (db, id) =>
  db.one("SELECT * FROM bot_groups WHERE id=?", id);
const request = (db, id) =>
  db.one("SELECT * FROM group_requests WHERE job=?", id);
export function groupContext(db, j) {
  const r = request(db, j.id);
  return { id: j.uid, lang: "fa", thread: r?.thread, owner: r?.owner };
}
export function inTopic(tg, thread) {
  if (!thread) return tg;
  const scoped = Object.create(tg);
  scoped.call = (method, body, ...args) => {
    if (method.startsWith("send")) {
      if (body instanceof FormData)
        body.set("message_thread_id", String(thread));
      else body = { ...body, message_thread_id: thread };
    }
    return tg.call(method, body, ...args);
  };
  return scoped;
}
const cancel = (id) => [[b("لغو درخواست", "gc:" + id, "danger")]];
export const groupCancel = cancel;
function used(db, id) {
  const day = 86400000,
    tz = 12600000;
  return db.one(
    "SELECT count(*) n FROM jobs WHERE uid=? AND created>=?",
    id,
    Math.floor((Date.now() + tz) / day) * day - tz,
  ).n;
}
export async function groupPanel(db, show, data, tg) {
  const [, raw, op] = data.split(":");
  const id = Number(raw);
  if (
    data.startsWith("admGroup:") &&
    Number.isSafeInteger(id) &&
    id < 0 &&
    group(db, id)
  ) {
    if (["allow", "deny"].includes(op)) {
      db.q(
        "UPDATE bot_groups SET status=? WHERE id=?",
        op === "allow" ? "active" : "blocked",
        id,
      );
      if (op === "deny")
        db.q(
          "UPDATE jobs SET status='cancelled',finished=? WHERE uid=? AND status IN ('queued','running')",
          Date.now(),
          id,
        );
    }
    if (["1", "5", "10", "20", "50"].includes(op))
      db.q("UPDATE bot_groups SET daily=? WHERE id=?", +op, id);
    const g = group(db, id);
    return show(
      "<b>" +
        esc(g.title) +
        "</b>\n<code>" +
        id +
        "</code>\n" +
        { active: "فعال", pending: "در انتظار تأیید", blocked: "غیرفعال" }[
          g.status
        ] +
        "\nدرخواست‌های امروز  " +
        count(used(db, id)) +
        " از " +
        count(g.daily) +
        "\n\nسقف روزانهٔ مشترک گروه را انتخاب کن.",
      [
        [1, 5, 10, 20, 50].map((n) =>
          b(
            count(n),
            "admGroup:" + id + ":" + n,
            n === g.daily ? "primary" : undefined,
          ),
        ),
        [
          g.status === "active"
            ? b("قطع دسترسی", "admGroup:" + id + ":deny", "danger")
            : b("فعال‌سازی", "admGroup:" + id + ":allow", "success"),
          ...(g.status === "pending"
            ? [b("رد درخواست", "admGroup:" + id + ":deny", "danger")]
            : []),
        ],
        [b("گروه‌ها", "admGroups")],
      ],
    );
  }
  const offset = Math.min(100000, Math.max(0, parseInt(raw) || 0));
  const groups = db.q(
    "SELECT * FROM bot_groups ORDER BY status='pending' DESC,status='active' DESC,id LIMIT 9 OFFSET ?",
    offset,
  );
  const me = await tg.call("getMe", {}).catch(() => null);
  const access = me?.can_read_all_group_messages
    ? "دریافت پیام‌های عادی فعال است."
    : me?.username
      ? "حریم خصوصی تلگرام روشن است. برای دریافت لینک‌های عادی، ربات باید در گروه موردنظر مدیر باشد."
      : "وضعیت دریافت پیام‌ها مشخص نیست.";
  return show(
    "<b>مدیریت گروه‌ها</b>\n" +
      access +
      "\nبرای ثبت گروه این دستور را در گروه بفرست و اینجا تأیید کن.\n<code>/yt@" +
      esc(me?.username || "BotUsername") +
      "</code>\nپس از تأیید، هر لینک ویدیو یک پاسخ با دکمه‌های تحلیل و زیرنویس می‌گیرد.",
    [
      ...groups
        .slice(0, 8)
        .map((g) => [
          b(
            { active: "🟢", pending: "🟡", blocked: "🔴" }[g.status] +
              " " +
              g.title.slice(0, 40),
            "admGroup:" + g.id,
          ),
        ]),
      [
        ...(offset ? [b("قبلی", "admGroups:" + (offset - 8))] : []),
        b("تازه‌سازی", "admGroups:" + offset),
        ...(groups.length > 8 ? [b("بعدی", "admGroups:" + (offset + 8))] : []),
      ],
    ],
  );
}

export async function groupRoute(
  studio,
  update,
  from,
  msg,
  permitted,
  failure,
) {
  const { db, env } = studio;
  const id = msg.chat.id,
    cb = update.callback_query;
  const thread = msg.is_topic_message ? msg.message_thread_id : 0;
  const tg = inTopic(studio.tg, thread);
  const post = (text, rows = []) =>
    tg.call("sendMessage", {
      chat_id: id,
      text,
      parse_mode: "HTML",
      reply_markup: keyboard(rows),
      link_preview_options: { is_disabled: true },
      reply_parameters: { message_id: msg.message_id },
    });
  const text = msg.text || msg.caption || "";

  if (cb && !/^(gm|gc|read):/.test(cb.data || "")) return;
  const me = (studio.identity ??= await studio.tg.call("getMe", {}));
  if (!me?.username || !me.id) return;
  if (cb && msg.from?.id !== me.id) return;
  const item = !cb && parseLinks(msg).find((v) => valid(v.id));
  if (
    !cb &&
    !item &&
    text.trim().toLowerCase() !== "/yt@" + me.username.toLowerCase()
  )
    return;
  if (group(db, id)?.status === "blocked") return;
  const member = db.user(from.id);
  if (
    member?.status === "blocked" ||
    (!member && (await env.BOT_KV.get("revoked_" + from.id)))
  )
    return;
  const g = group(db, id);
  if (!g) {
    if (cb) return;
    const title = (msg.chat.title || "گروه").slice(0, 100);
    const created = db.one(
      "INSERT OR IGNORE INTO bot_groups(id,title) VALUES(?,?) RETURNING id",
      id,
      title,
    );
    if (!created) return;
    await studio.tg
      .page(
        studio.admin,
        "درخواست فعال‌سازی گروه\n" + esc(title) + "\n<code>" + id + "</code>",
        [[b("بررسی گروه", "admGroup:" + id)]],
      )
      .catch(() => {});
    return post(
      "درخواست فعال‌سازی برای مدیر ربات فرستاده شد. پس از تأیید، لینک را دوباره بفرست.",
    );
  }
  if (g.status !== "active") return;
  if (!cb) {
    if (!item)
      return post("گروه فعال است. لینک ویدیوی یوتیوب را مستقیم در گروه بفرست.");
    const now = Date.now();
    const menu = db.one(
      "INSERT INTO group_menus(chat,owner,video,thread,created) VALUES(?,?,?,?,?) RETURNING id",
      id,
      from.id,
      item.id,
      thread || 0,
      now,
    );
    const btn = (label, mode) => b(label, "gm:" + menu.id + ":" + mode);
    return post(
      "<b>میوتیوب</b>\n" +
        watch(item.id) +
        "\nنتیجه در همین گروه ارسال می‌شود. فقط فرستندهٔ درخواست می‌تواند انتخاب کند.\nسهمیهٔ امروز  " +
        count(used(db, id)) +
        " از " +
        count(g.daily) +
        "\nبرای تحلیل، لینک به گوگل و برای زیرنویس در صورت نیاز به سرویس‌های عمومی دریافت زیرنویس می‌رسد.",
      [
        [
          btn("خلاصه", "quick"),
          btn("تحلیل کامل", "deep"),
          btn("فصل‌ها", "timeline"),
        ],
        [btn("زیرنویس فارسی", "fa"), btn("English subtitles", "en")],
      ],
    );
  }
  const [type, key, action, part, chunk] = cb.data.split(":");
  if (!/^\d{1,15}$/.test(key)) return;
  if (type !== "gm") {
    const r = request(db, +key);
    if (
      !r ||
      r.chat !== id ||
      r.thread !== (thread || 0) ||
      r.owner !== from.id
    )
      return;
    if (type === "gc") {
      if (
        db.one(
          "UPDATE jobs SET status='cancelled',finished=? WHERE uid=? AND id=? AND status IN ('queued','running') RETURNING id",
          Date.now(),
          id,
          +key,
        )
      )
        return tg.page(id, "درخواست لغو شد.", [], msg.message_id);
    } else if (
      db.prefs().subtitles &&
      /^read:\d+:\d{1,5}:\d{1,7}:\d{1,2}$/.test(cb.data)
    ) {
      return readMore(
        { db, tg, user: { id, lang: "fa" } },
        +key,
        +action,
        +part,
        +chunk,
      );
    }
    return;
  }
  if (!["fa", "en", "quick", "timeline", "deep"].includes(action)) return;
  const menu = db.one(
    "SELECT * FROM group_menus WHERE id=? AND chat=? AND owner=? AND thread=? AND created>?",
    +key,
    id,
    from.id,
    thread || 0,
    Date.now() - 1800000,
  );
  if (!menu) return;
  const mode = ["fa", "en"].includes(action) ? "sub" : action;
  if (!permitted(db.prefs(), mode)) return post(failure("OFF", "fa"));
  if (used(db, id) >= g.daily)
    return post(
      "سهمیهٔ امروز این گروه تمام شده است. فردا به وقت تهران دوباره امتحان کن.",
    );
  let job;
  try {
    job = db.enqueue(
      { id },
      {
        video: menu.video,
        title: menu.video,
        mode,
        lang: mode === "sub" ? action : "fa",
        format: "srt",
      },
      true,
    );
  } catch (e) {
    return post(failure(e.message, "fa"));
  }
  db.q(
    "INSERT INTO group_requests(job,chat,owner,thread) VALUES(?,?,?,?)",
    job.id,
    id,
    from.id,
    thread || 0,
  );
  db.q("DELETE FROM group_menus WHERE id=?", +key);
  db.q("UPDATE jobs SET progress=? WHERE id=?", msg.message_id, job.id);
  await studio.wake();
  return tg.page(
    id,
    "درخواست در صف قرار گرفت. #" + job.id,
    cancel(job.id),
    msg.message_id,
  );
}
