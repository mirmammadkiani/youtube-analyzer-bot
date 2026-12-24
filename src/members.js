import { b, count, esc } from "./telegram.js";

const statuses = {
  active: "فعال",
  pending: "در انتظار",
  blocked: "مسدود",
  new: "مهمان",
  all: "همه",
  find: "جست‌وجو",
};
const labels = {
  quick: "خلاصه",
  deep: "تحلیل کامل",
  timeline: "فصل‌بندی",
  ask: "پرسش",
  sub: "دانلود زیرنویس",
  translate: "ترجمه",
  generate: "ساخت زیرنویس",
  study: "مطالعه",
};
const analysis = ["quick", "deep", "timeline"];
const names = (m) =>
  (m.name || (m.handle ? "@" + m.handle : "کاربر " + m.id)).replace(
    /[\n\r\u202a-\u202e\u2066-\u2069]/g,
    " ",
  );
const date = (ms) =>
  ms
    ? new Date(ms).toLocaleString("fa-IR", {
        timeZone: "Asia/Tehran",
        year: "numeric",
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      })
    : "ثبت نشده";
const live =
  "SELECT CASE WHEN j.uid>0 THEN j.uid ELSE g.owner END person,j.mode,j.status,j.finished,j.uid<0 grouped FROM jobs j LEFT JOIN group_requests g ON g.job=j.id WHERE j.mode!='probe'";
const modes = "'quick','deep','timeline'";

export function members(c, show) {
  const { db, user: admin } = c;
  const searchKey = "memberSearch:" + admin.id;
  const people = (filter = "active", n = 0, sort = "seen") => {
    if (!Object.hasOwn(statuses, filter)) filter = "active";
    const offset = Math.min(100000, Math.max(0, parseInt(n) || 0));
    const top = sort === "top";
    const args = [];
    let condition = "1",
      query = "";
    if (filter === "find") {
      const search = db.get(searchKey);
      if (!search || search.until < Date.now())
        return show("زمان جست‌وجو تمام شد.", [
          [b("جست‌وجوی جدید", "admInput:find")],
        ]);
      query = search.query;
      condition =
        "(instr(lower(u.name),lower(?))>0 OR instr(lower(u.handle),lower(?))>0)";
      args.push(query, query);
    } else if (filter !== "all") {
      condition = "u.status=?";
      args.push(filter);
    }
    const total = db.one(
      "SELECT count(*) n FROM users u WHERE " + condition,
      ...args,
    ).n;
    const users = db.q(
      "WITH live AS (" +
        live +
        "), totals AS (" +
        "SELECT person,count(*) n FROM live WHERE status='done' AND mode IN (" +
        modes +
        ") GROUP BY person UNION ALL " +
        "SELECT uid,sum(n) FROM archived_counts WHERE mode IN (" +
        modes +
        ") GROUP BY uid) " +
        "SELECT u.id,u.name,u.handle,u.status,u.seen,u.prior+coalesce(t.n,0) analyses FROM users u " +
        "LEFT JOIN (SELECT person,sum(n) n FROM totals GROUP BY person) t ON t.person=u.id WHERE " +
        condition +
        " ORDER BY " +
        (top ? "analyses DESC," : "") +
        "u.seen DESC,u.id DESC LIMIT 8 OFFSET ?",
      ...args,
      offset,
    );
    const order = top ? "top" : "seen";
    const path = (off) => "admPeople:" + filter + ":" + off + ":" + order;
    const nav = [];
    if (offset) nav.push(b("قبلی", path(Math.max(0, offset - 8))));
    if (total > offset + 8) nav.push(b("بعدی", path(offset + 8)));
    const filterButton = (s) =>
      b(
        (s === filter ? "✓ " : "") + statuses[s],
        "admPeople:" + s + ":0:" + order,
      );
    return show(
      "<b>اعضا · " +
        statuses[filter] +
        "</b>  ·  " +
        count(total) +
        " نفر" +
        (query ? "\n«" + esc(query) + "»" : "") +
        (users.length
          ? "\nصفحهٔ " +
            count(1 + Math.floor(offset / 8)) +
            " از " +
            count(Math.ceil(total / 8)) +
            "\nعدد کنار نام، مجموع تحلیل‌های ثبت‌شده با احتساب نسخهٔ قبلیه. برای جزئیات روی نام بزن."
          : "\nموردی پیدا نشد."),
      [
        ["active", "pending", "blocked"].map(filterButton),
        ["all", "new"].map(filterButton),
        [b("🔎 نام، یوزرنیم یا شناسه", "admInput:find", "primary")],
        [
          b(
            (top ? "" : "✓ ") + "آخرین فعالیت",
            "admPeople:" + filter + ":0:seen",
          ),
          b(
            (top ? "✓ " : "") + "بیشترین تحلیل",
            "admPeople:" + filter + ":0:top",
          ),
        ],
        ...users.map((m) => [
          b(
            count(m.analyses) +
              " تحلیل · " +
              names(m).slice(0, 26) +
              (m.handle && m.name ? " · @" + m.handle : ""),
            "admUser:" + m.id + ":" + filter + ":" + offset + ":" + order,
          ),
        ]),
        nav,
        [
          b(
            (db.prefs().notifyMembers ? "🟢" : "⚪") + " اعلان عضو جدید",
            "admMemberToggle:" + (db.prefs().notifyMembers ? 0 : 1),
          ),
        ],
      ],
    );
  };
  const search = (input) => {
    const query = input
      .trim()
      .replace(/^@/, "")
      .replace(/[\r\n\u202a-\u202e\u2066-\u2069]/g, " ")
      .slice(0, 64);
    if (!query)
      return show("نام یا شناسه را وارد کن.", [
        [b("جست‌وجو", "admInput:find")],
      ]);
    db.set(searchKey, { query, until: Date.now() + 600000 });
    return people("find");
  };
  const card = (id, filter = "active", offset = "0", sort = "seen") => {
    const m = db.user(id) || { id, name: "کاربر جدید", status: "new" };
    const join = db.one("SELECT joined FROM joined_members WHERE uid=?", id);
    const grouped = db.q(
      "WITH live AS (" +
        live +
        ") SELECT mode,grouped,count(*) n FROM live WHERE person=? AND status='done' GROUP BY mode,grouped UNION ALL SELECT mode,grouped,n FROM archived_counts WHERE uid=?",
      id,
      id,
    );
    const totals = (key) =>
      grouped.filter((r) => r.mode === key).reduce((n, r) => n + r.n, 0);
    const current = analysis.reduce((n, key) => n + totals(key), 0);
    const inGroups = grouped
      .filter((r) => r.grouped && analysis.includes(r.mode))
      .reduce((n, r) => n + r.n, 0);
    const recent = db.one(
      "WITH live AS (" +
        live +
        ") SELECT sum(status='done' AND mode IN (" +
        modes +
        ")) ok,sum(status='failed') failed,sum(status='cancelled') cancelled,max(finished) last FROM live WHERE person=? AND finished>=?",
      id,
      Date.now() - 30 * 86400000,
    );
    const rows = [];
    if (id !== admin.id) {
      rows.push(
        m.status === "active"
          ? [b("قطع دسترسی", "admBlock:" + id, "danger")]
          : [
              b("فعال کردن", "admGrant:" + id, "success"),
              ...(m.status === "pending"
                ? [b("رد درخواست", "admBlock:" + id, "danger")]
                : []),
            ],
      );
      rows.push([b("ارسال پیام", "admInput:reply:" + id)]);
    }
    rows.push([
      b("بازگشت به فهرست", "admPeople:" + filter + ":" + offset + ":" + sort),
      b(
        "تازه‌سازی",
        "admUser:" + id + ":" + filter + ":" + offset + ":" + sort,
      ),
    ]);
    const prior = m.prior || 0;
    return show(
      [
        "<b>" +
          esc(names(m)) +
          "</b>" +
          (m.handle ? "\n@" + esc(m.handle) : ""),
        "<code>" +
          id +
          "</code>  ·  " +
          statuses[m.status] +
          (m.lang ? "  ·  " + (m.lang === "fa" ? "فارسی" : "انگلیسی") : ""),
        "\n<b>کل تحلیل‌های ثبت‌شده  ·  " + count(current + prior) + "</b>",
        "نسخهٔ فعلی  " + count(current) + "  ·  نسخهٔ قبلی  " + count(prior),
        "خصوصی  " + count(current - inGroups) + "  ·  گروه  " + count(inGroups),
        "<blockquote>" +
          Object.entries(labels)
            .map(([k, v]) => v + "  ·  " + count(totals(k)))
            .join("\n") +
          "</blockquote>",
        "تحلیل موفق ۳۰ روز اخیر  ·  " + count(recent.ok || 0),
        "همهٔ درخواست‌های ۳۰ روز اخیر  ·  ناموفق " +
          count(recent.failed || 0) +
          "  ·  لغو " +
          count(recent.cancelled || 0),
        "مصرف سهمیهٔ امروز در خصوصی  ·  " +
          count(db.day(id)) +
          " / " +
          (id === admin.id ? "∞" : count(db.prefs().daily)),
        "\nعضویت  ·  " + date(join?.joined),
        "آخرین فعالیت خصوصی  ·  " + date(m.seen),
        "آخرین درخواست پایان‌یافته در ۳۰ روز  ·  " + date(recent.last),
        "تعداد استارت  ·  " + count(m.starts || 0),
        "\n<i>زمان‌ها به وقت تهران. آمار فعلی شامل خروجی‌های موفق ذخیره‌شده هم هست. درخواست‌های قدیمی حذف‌شده پیش از این به‌روزرسانی در آمار نیستن.</i>",
      ].join("\n"),
      rows,
    );
  };
  return { people, card, search };
}
