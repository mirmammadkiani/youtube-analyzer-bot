import { b, count, esc, link } from "./telegram.js";
import { getKeys, labels, health, keyLabel, performanceOf } from "./ai.js";

const actions = {
  quick: "خلاصه",
  deep: "تحلیل",
  timeline: "فصل‌بندی",
  ask: "پرسش",
  sub: "دانلود زیرنویس",
  study: "مطالعه با زیرنویس",
  translate: "ترجمهٔ زیرنویس",
  generate: "ساخت زیرنویس",
};
const outcomes = {
  done: "✅ انجام شد",
  failed: "❌ ناموفق",
  cancelled: "لغو شد",
};
const reasons = {
  HTTP_429: "محدودیت سهمیه یا سرعت",
  HTTP_403: "عدم دسترسی",
  HTTP_401: "خطای اعتبار",
  INVALID_KEY: "کلید نامعتبر",
  HTTP_404: "مدل در دسترس نیست",
  HTTP_410: "مدل حذف شده",
  HTTP_503: "سرویس در دسترس نیست",
  HTTP_400: "درخواست رد شد",
  TIMEOUT: "پایان مهلت پاسخ",
  NO_CONTENT: "پاسخ خالی",
  TRUNCATED: "خروجی ناقص",
  RECOVERED: "دسترسی برگشت",
  OK: "موفق",
};
const time = (ms) =>
  new Date(ms).toLocaleString("fa-IR", {
    timeZone: "Asia/Tehran",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
function line(db, event) {
  const e = JSON.parse(event.payload);
  if (["member", "pending"].includes(event.category)) {
    const m = db.user(e.uid);
    const label =
      event.category === "pending" ? "درخواست عضویت" : "🎉 عضو جدید";
    return (
      "<b>" +
      label +
      "</b>  ·  " +
      time(event.created) +
      "\n" +
      esc(
        (m?.name || "کاربر")
          .replace(/[\r\n\u202a-\u202e\u2066-\u2069]/g, " ")
          .slice(0, 42),
      ) +
      (m?.handle ? "  ·  @" + esc(m.handle.slice(0, 32)) : "") +
      "\n<code>" +
      e.uid +
      "</code>"
    );
  }
  if (event.category === "job") {
    const owner =
      e.uid < 0
        ? db.one("SELECT owner FROM group_requests WHERE job=?", e.job)?.owner
        : e.uid;
    const u = db.user(owner || e.uid);
    const name = esc(
      (u?.name || "کاربر")
        .replace(/[\n\r\u202a-\u202e\u2066-\u2069]/g, " ")
        .slice(0, 35),
    );
    return (
      name +
      "  ·  <code>" +
      (owner || e.uid) +
      (e.uid < 0 ? " · گروه" : "") +
      "</code>\n" +
      actions[e.mode] +
      "  ·  " +
      outcomes[e.status] +
      "  #" +
      e.job
    );
  }
  const who = (m, n) => labels[m] + " (کلید " + count(n) + ")";
  const title = e.to
    ? "🔄 تغییر مسیر"
    : e.reason === "RECOVERED"
      ? "✅ بازیابی"
      : e.metadata
        ? "⚠️ بررسی فهرست"
        : "⚠️ خطای مدل";
  return (
    title +
    "  ·  " +
    who(e.model, e.slot) +
    (e.to ? " ← " + who(e.to, e.next) : "") +
    "\n" +
    (reasons[e.reason] || "خطای سرویس") +
    "  ·  " +
    esc(e.reason)
  );
}

export async function flush(studio) {
  if (studio.sendingReports) return;
  const { db, tg, admin } = studio;
  const rows = db.q(
    "SELECT * FROM events WHERE pending=1 ORDER BY category IN ('pending','member') DESC,id LIMIT 8",
  );
  if (!rows.length) return;
  studio.sendingReports = true;
  try {
    const p = db.prefs();
    const visible = rows.filter((e) =>
      e.category === "pending"
        ? db.user(JSON.parse(e.payload).uid)?.status === "pending"
        : e.category === "member"
          ? p.notifyMembers
          : e.category === "job"
            ? p.notifyJobs
            : p.notifyAI,
    );
    const lines = visible.map((e) => line(db, e));
    const controls = visible
      .filter((e) => ["pending", "member"].includes(e.category))
      .map((e) => {
        const id = JSON.parse(e.payload).uid;
        return [
          ...(e.category === "pending"
            ? [b("پذیرش", "admGrant:" + id, "success")]
            : []),
          b("پروفایل " + id, "admUser:" + id),
        ];
      });
    if (lines.length)
      await tg.page(admin, "<b>گزارش استودیو</b>\n\n" + lines.join("\n\n"), [
        ...controls,
        [b("گزارش عملکرد", "admStats")],
      ]);
    db.q(
      "UPDATE events SET pending=0 WHERE id IN (" +
        rows.map(() => "?").join(",") +
        ")",
      ...rows.map((row) => row.id),
    );
  } catch {
    /* Retry on maintenance without failing the user's task. */
  } finally {
    studio.sendingReports = false;
  }
}

export function reports(c, data, show) {
  const { db, env } = c;
  const [action, arg, page] = data.split(":");
  const p = db.prefs();
  if (action === "admSpeed") {
    const model = Object.hasOwn(labels, arg) ? arg : p.model;
    const lines = getKeys(env).map((_, i) => {
      const { n, ok, ms } = performanceOf(db, model, i + 1);
      return (
        "<b>کلید " +
        count(i + 1) +
        "</b>  ·  " +
        (n
          ? count(ok) +
            " از " +
            count(n) +
            " موفق  ·  " +
            count(Math.round((ok * 100) / n)) +
            "٪" +
            (ms == null
              ? ""
              : "\nمیانگین زمان پاسخ موفق  ·  " +
                count(Math.round(ms / 100) / 10) +
                " ثانیه")
          : "بدون نمونه")
      );
    });
    return show(
      "<b>سرعت و پایداری  ·  " +
        labels[model] +
        "</b>\nحداکثر ۳۰ تلاش اخیر هر کلید در هفت روز گذشته، بدون آزمون اضافه.\n\n" +
        lines.join("\n\n"),
      [
        ...Object.entries(labels).map(([m, title]) => [
          b((m === model ? "✓  " : "") + title, "admSpeed:" + m),
        ]),
        [b("گزارش عملکرد", "admStats"), b("وضعیت کلیدها", "admHealth")],
      ],
    );
  }
  if (action === "admHealth") {
    const keys = getKeys(env);
    const rows = keys.map((key, i) => {
      const info = Object.keys(labels).map((model) => {
        const { block, catalog, last } = health(db, model, i + 1);
        const item = (x) =>
          x ? esc(x.status) + " · " + time(x.at) : "بررسی نشده";
        return (
          labels[model] +
          (block ? "  ⏸ " + esc(block) : "") +
          "\nفهرست  " +
          item(catalog) +
          "\nتولید  " +
          item(last)
        );
      });
      return (
        "<b>کلید " +
        count(i + 1) +
        "</b>  <code>" +
        keyLabel(key) +
        "</code>\n" +
        info.join("\n")
      );
    });
    return show(
      "<b>وضعیت Gemini</b>\nفهرست، دسترسی به مشخصات مدل را نشان می‌دهد. تولید، نتیجهٔ آخرین درخواست واقعی است. زمان‌ها به وقت تهران هستند.\n\n" +
        (rows.join("\n\n") || "کلیدی وجود ندارد."),
      [
        [b("تازه‌سازی", "admHealth"), b("بررسی فهرست", "admCatalog")],
        [b("سرعت و پایداری کلیدها", "admSpeed")],
        [b("آزمون Flash Lite", "admProbeLite"), b("مدل و کلیدها", "admAI")],
        [
          link(
            "تاریخ توقف مدل‌ها",
            "https://ai.google.dev/gemini-api/docs/deprecations",
          ),
        ],
        [b("گزارش عملکرد", "admStats")],
      ],
    );
  }
  if (action === "admEvents") {
    const type = arg === "ai" ? "ai" : "job",
      n = Math.max(0, Math.min(10000, parseInt(page) || 0));
    const rows = db.q(
      "SELECT * FROM events WHERE category=? ORDER BY id DESC LIMIT 7 OFFSET ?",
      type,
      6 * n,
    );
    const button = (label, k) => b(label, "admEvents:" + type + ":" + k);
    const nav = [
      ...(n ? [button("جدیدتر", n - 1)] : []),
      button("تازه‌سازی", n),
      ...(rows.length > 6 ? [button("قدیمی‌تر", n + 1)] : []),
    ];
    return show(
      (type === "ai" ? "<b>رویدادهای Gemini</b>" : "<b>درخواست‌های اخیر</b>") +
        "\nزمان تهران · حداکثر هفت روز\n\n" +
        (rows
          .slice(0, 6)
          .map((r) => time(r.created) + "\n" + line(db, r))
          .join("\n\n") || "رویدادی ثبت نشده."),
      [nav, [b("گزارش عملکرد", "admStats")]],
    );
  }
  const days = arg === "7" ? 7 : 1,
    since = Date.now() - days * 86400000;
  const stats = db.one(
    "SELECT count(*) n,count(distinct uid) users,sum(status='done') ok,sum(status='failed') failed,sum(status='cancelled') stopped,sum(result='file_id' OR result LIKE '%_cache') reused,avg(CASE WHEN status='done' THEN finished-started END) duration,sum(tokens) tokens FROM jobs WHERE finished>? AND mode!='probe'",
    since,
  );
  const modes = db.q(
    "SELECT mode,count(*) n FROM jobs WHERE finished>? AND mode!='probe' AND status='done' GROUP BY mode ORDER BY n DESC",
    since,
  );
  const errors = db.q(
    "SELECT result,count(*) n FROM jobs WHERE finished>? AND status='failed' AND mode!='probe' GROUP BY result ORDER BY n DESC LIMIT 6",
    since,
  );
  const switches = db.one(
    "SELECT count(*) n FROM events WHERE category='ai' AND created>? AND json_extract(payload,'$.to') IS NOT NULL",
    since,
  ).n;
  const votes = db.one(
    "SELECT count(*) n,coalesce(sum(positive),0) good FROM ratings JOIN jobs ON jobs.id=ratings.job WHERE finished>?",
    since,
  );
  const rate =
    stats.ok + stats.failed
      ? count(Math.round((100 * stats.ok) / (stats.ok + stats.failed))) + "٪"
      : "—";
  const toggle = (key, name) =>
    b(
      (p[key] ? "🟢 " : "⚪ ") + name,
      "admNotify:" + key + ":" + (p[key] ? 0 : 1) + ":" + days,
    );
  return show(
    [
      "<b>گزارش عملکرد  ·  " + (days === 1 ? "۲۴ ساعت" : "۷ روز") + "</b>",
      count(stats.users) +
        " کاربر  ·  " +
        count(stats.n) +
        " درخواست پایان‌یافته",
      "<blockquote>موفق  " +
        count(stats.ok) +
        "  ·  ناموفق  " +
        count(stats.failed) +
        "  ·  لغو  " +
        count(stats.stopped) +
        "\nنرخ موفقیت  " +
        rate +
        "  ·  میانگین پردازش  " +
        count(Math.round(stats.duration / 1000)) +
        " ثانیه</blockquote>",
      "<b>خروجی‌ها</b>\n" +
        (modes.map((m) => actions[m.mode] + "  ·  " + count(m.n)).join("\n") ||
          "هنوز خروجی ثبت نشده."),
      "بازخورد  ·  👍 " +
        count(votes.good) +
        "   👎 " +
        count(votes.n - votes.good),
      "بازاستفاده از فایل یا تحلیل  " +
        count(stats.reused) +
        (stats.ok
          ? "  ·  " +
            count(Math.round((100 * stats.reused) / stats.ok)) +
            "٪ از خروجی‌های موفق"
          : "") +
        "\nتغییر مسیر Gemini  " +
        count(switches) +
        "\nتوکن تحلیل ثبت‌شده  " +
        count(stats.tokens),
      "<b>خطاهای نهایی</b>\n" +
        (errors.map((e) => esc(e.result) + "  ×  " + count(e.n)).join("\n") ||
          "بدون خطا"),
      "دکمه‌های سبز روشن‌اند. اعلان‌ها فقط به مدیر می‌رسند.",
    ].join("\n\n"),
    [
      [
        b("۲۴ ساعت", "admStats:1"),
        b("۷ روز", "admStats:7"),
        b("تازه‌سازی", "admStats:" + days),
      ],
      [
        b("درخواست‌های اخیر", "admEvents:job:0"),
        b("تغییر مسیر و خطا", "admEvents:ai:0"),
      ],
      [b("وضعیت مدل‌ها و کلیدها", "admHealth", "primary")],
      [b("سرعت و پایداری کلیدها", "admSpeed")],
      [toggle("notifyJobs", "اعلان کاربر"), toggle("notifyAI", "اعلان مدل")],
      [toggle("notifyMembers", "اعلان عضو جدید")],
      [toggle("monitor", "پایش دوره‌ای مدل‌ها")],
    ],
  );
}
