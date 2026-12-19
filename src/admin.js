import { groupPanel } from "./groups.js";
import { reports } from "./reports.js";
import { quotaSnapshot } from "./sources.js";
import { b, esc, count, link } from "./telegram.js";
import { getKeys, labels, rotation } from "./ai.js";
const back = [b("⌂  مدیریت", "adm"), b("خانه", "home")];
const flags = {
  registration: "عضوگیری",
  approval: "تأیید دستی",
  analysis: "تحلیل و پرسش",
  subtitles: "دانلود زیرنویس",
  translation: "ترجمه با هوش مصنوعی",
  generation: "ساخت زیرنویس با Gemini",
  fallback: "مدل پشتیبان",
};
const num = (s) => {
  const v = s.replace(/[۰-۹٠-٩]/g, (c) => String(c.charCodeAt(0) & 15));
  return /^\d+$/.test(v) && Number.isSafeInteger(+v) ? +v : 0;
};
const who = (u) =>
  (u.name || "کاربر").slice(0, 32) + (u.handle ? " · @" + u.handle : "");
const statuses = {
  active: "فعال",
  blocked: "مسدود",
  pending: "منتظر تأیید",
  new: "مهمان",
};
export async function manage(c, data, input = "") {
  const { user: u, db, env, tg, page } = c;
  if (u.id !== Number(env.ADMIN_ID)) return;
  const p = db.prefs(),
    [action, x, y] = data.split(":");
  const q = db.q,
    one = db.one;
  const total = (sql, ...args) =>
    count(one("SELECT count(*) n FROM " + sql, ...args).n);
  const show = (text, rows = []) => page(text, [...rows, back]);
  if (["admGroup", "admGroups"].includes(action))
    return groupPanel(db, show, data, tg);
  const people = (filter = "active", n = 0) => {
    const offset = Math.max(0, Number(n) || 0);
    const users = q(
      "SELECT * FROM users WHERE status=? ORDER BY seen DESC LIMIT 9 OFFSET ?",
      filter,
      offset,
    );
    const nav = [];
    if (offset) nav.push(b("قبلی", "admPeople:" + filter + ":" + (offset - 8)));
    if (users.length > 8)
      nav.push(b("بعدی", "admPeople:" + filter + ":" + (offset + 8)));
    return show(
      "<b>اعضا  /  " +
        statuses[filter] +
        "</b>  ·  " +
        total("users WHERE status=?", filter) +
        " نفر",
      [
        [
          b("فعال", "admPeople:active"),
          b("در انتظار", "admPeople:pending"),
          b("مسدود", "admPeople:blocked"),
        ],
        [b("جست‌وجو یا افزودن با شناسه", "admInput:find", "primary")],
        ...users
          .slice(0, 8)
          .map((m) => [b(who(m) + "  ·  " + m.id, "admUser:" + m.id)]),
        nav,
      ],
    );
  };
  const card = (id) => {
    const m = db.user(id) || { id, name: "کاربر جدید", status: "new" };
    const rows = [];
    if (id !== u.id) {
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
    rows.push([b("فهرست اعضا", "admPeople:active")]);
    return show(
      "<b>" +
        esc(who(m)) +
        "</b>\n<code>" +
        id +
        "</code>  ·  " +
        statuses[m.status] +
        "\n\nدرخواست‌های امروز  " +
        count(db.day(id)) +
        "\nشروع ربات  " +
        count(m.starts || 0) +
        "\nتحلیل‌های نسخه قبل  " +
        count(m.prior || 0),
      rows,
    );
  };
  if (data === "adm") {
    db.state(u.id);
    return page(
      "⚙️  <b>مدیریت استودیو</b>\n\n" +
        "<blockquote>" +
        total("users WHERE status='active'") +
        " عضو فعال   ·   " +
        total("users WHERE status='pending'") +
        " در انتظار\n" +
        total("jobs WHERE status='running'") +
        " در حال اجرا   ·   " +
        total("jobs WHERE status='queued'") +
        " در صف</blockquote>\n\n" +
        labels[p.model] +
        "   ·   سقف روزانه " +
        count(p.daily) +
        " درخواست هوش مصنوعی",
      [
        [
          b("اعضا و دسترسی", "admPeople:active", "primary"),
          b("درخواست‌ها", "admPeople:pending"),
        ],
        [b("تنظیمات", "admSettings"), b("مدل و کلیدها", "admAI")],
        [
          b("مدیریت گروه‌ها", "admGroups"),
          b("سهمیه و کش زیرنویس", "admCaptions"),
        ],
        [b("صف پردازش", "admJobs"), b("گزارش عملکرد", "admStats")],
        [b("پیام همگانی", "admNews"), b("حمایت مالی", "admDonate")],
        [b("به‌روزرسانی منوی تلگرام", "admSync")],
        [b("بازگشت به خانه", "home")],
      ],
    );
  }
  if (action === "admPeople") return people(x, y);
  if (action === "admUser" && num(x)) return card(num(x));
  if (
    ["admGrant", "admBan", "admBlock"].includes(action) &&
    num(x) &&
    num(x) !== u.id
  ) {
    const id = num(x);
    if (action === "admBlock")
      return show(
        "دسترسی <code>" + id + "</code> قطع و درخواست‌های در صف او لغو شود؟",
        [
          [
            b("قطع دسترسی", "admBan:" + id, "danger"),
            b("انصراف", "admUser:" + id),
          ],
        ],
      );
    const grant = action === "admGrant";
    db.grant(id, grant ? "active" : "blocked");
    if (grant)
      await tg
        .page(id, "دسترسی شما فعال شد. لینک ویدیو را بفرستید.", [
          [b("شروع", "home", "primary")],
        ])
        .catch(() => {});
    return card(id);
  }
  if (action === "admInput") {
    db.state(u.id, "admText:" + x + ":" + (y || ""));
    return show(
      {
        find: "شناسه عددی تلگرام را بفرست.",
        reply: "متن پاسخ را بفرست.",
        donate: "نشانی با https را بفرست.",
        notice: "متن پیام را بفرست. قبل از ارسال، پیش‌نمایش را می‌بینی.",
        daily: "سقف روزانه هر کاربر را بین ۱ تا ۲۰۰ وارد کن.",
      }[x],
    );
  }
  if (action === "admText" && input) {
    db.state(u.id);
    if (x === "find" && num(input)) return card(num(input));
    if (x === "reply" && num(y) && input.length <= 3000) {
      await tg.page(num(y), "✉️  <b>پیام پشتیبانی</b>\n\n" + esc(input), [
        [b("پاسخ", "support")],
      ]);
      return show("پیام به کاربر تحویل داده شد.");
    }
    if (x === "daily" && num(input) > 0 && num(input) <= 200) {
      db.set("prefs", { ...p, daily: num(input) });
      return manage(c, "admSettings");
    }
    if (x === "donate") {
      let url;
      try {
        url = new URL(input);
      } catch {}
      if (
        url?.protocol === "https:" &&
        !url.username &&
        !url.password &&
        input.length < 600
      ) {
        db.set("prefs", { ...p, donation: url.href });
        return manage(c, "admDonate");
      }
    }
    if (x === "notice" && input.length <= 3000) {
      const draft = one(
        "INSERT INTO notices(body,status,created) VALUES(?,'draft',?) RETURNING id",
        input,
        Date.now(),
      );
      return show(
        "<b>پیش‌نمایش پیام</b>\n\n" +
          esc(input) +
          "\n\nارسال به " +
          total("users WHERE status='active' AND id!=?", u.id) +
          " عضو؟",
        [
          [
            b("تأیید ارسال", "admSend:" + draft.id, "success"),
            b("لغو", "admStop:" + draft.id),
          ],
        ],
      );
    }
    return show("مقدار قابل استفاده نیست. دوباره از پنل شروع کن.");
  }
  if (
    action === "admSet" &&
    Object.hasOwn(flags, x) &&
    ["0", "1"].includes(y)
  ) {
    db.set("prefs", { ...p, [x]: y === "1" });
    return manage(c, "admSettings");
  }
  if (data === "admSettings")
    return show(
      "<b>تنظیمات دسترسی و مصرف</b>\nسقف برای تحلیل، پرسش و ترجمه است. دانلود مستقیم جداست.",
      [
        ...Object.entries(flags).map(([key, title]) => [
          b(
            title + (p[key] ? "  ·  روشن" : "  ·  خاموش"),
            "admSet:" + key + ":" + (p[key] ? 0 : 1),
            p[key] ? "success" : undefined,
          ),
        ]),
        [b("سقف روزانه  ·  " + count(p.daily), "admInput:daily")],
      ],
    );
  if (action === "admModel" && Object.hasOwn(labels, x)) {
    db.set("prefs", { ...p, model: x });
    return manage(c, "admAI");
  }
  if (data === "admAI") {
    const state = rotation(env);
    const stats = state.counts.length
      ? "\nانتخاب امروز به وقت تهران\n" +
        state.counts
          .map((n, i) => "کلید " + count(i + 1) + "  ·  " + count(n))
          .join("\n") +
          "\nنوبت پایه پیش از بررسی عملکرد  " +
        count(state.next + 1)
      : "";
    return show(
      "<b>مدل اصلی</b>\n" +
        count(getKeys(env).length) +
        " کلید تنظیم شده\n" +
        stats +
        "\n\nآزمون همه، برای هر کلید یک درخواست واقعی به مدل اصلی می‌فرستد و از سهمیه مصرف می‌کند.",
      [
        ...Object.entries(labels).map(([key, title]) => [
          b(
            (p.model === key ? "✓  " : "") + title,
            "admModel:" + key,
            p.model === key ? "primary" : undefined,
          ),
        ]),
        [b("وضعیت مدل‌ها و کلیدها", "admHealth")],
        [b("فهرست مدل‌های گوگل · بدون تولید متن", "admListModels")],
        [b("تست ۳٫۸ · هر کلید یک درخواست", "admProbe38")],
        [b("آزمون همهٔ کلیدها", "admProbeAll", "primary")],
        [
          b("تست کلید بعدی", "admProbe"),
          link("سهمیه گوگل", "https://aistudio.google.com/rate-limit"),
        ],
      ],
    );
  }
  if (
    ["admListModels", "admProbe38", "admProbe", "admProbeAll", "admProbeLite", "admCatalog"].includes(data)
  ) {
    const existing = db.active(u.id);
    if (existing.length >= 3 || existing.some((x) => x.mode === "probe"))
      return show("یک تست یا چند درخواست دیگر در صف است. کمی بعد امتحان کن.");
    const id = db.enqueue(
      u,
      {
        video: "",
        title: "تست مدل",
        mode: "probe",
        lang: "fa",
        format:
          { admListModels: "inventory", admProbe38: "flash38", admProbeAll: "all", admProbeLite: "lite", admCatalog: "catalog" }[
            data
          ] || "txt",
      },
      true,
    ).id;
    await c.wake();
    return show("تست شماره " + count(id) + " در صف قرار گرفت.");
  }
  if (data === "admDonate" || data === "admClear") {
    if (data === "admClear") db.set("prefs", { ...p, donation: "" });
    const url = db.prefs().donation;
    return show("حمایت مالی\n" + (url ? esc(url) : "لینکی ثبت نشده."), [
      [
        b("ثبت لینک", "admInput:donate"),
        ...(url ? [b("حذف لینک", "admClear", "danger")] : []),
      ],
    ]);
  }
  if (data === "admSync") {
    await c.sync();
    return show("منوی فارسی و انگلیسی به‌روز شد.");
  }
  if (action === "admStop")
    q(
      "UPDATE notices SET status='cancelled' WHERE id=? AND status IN ('draft','active')",
      num(x),
    );
  if (action === "admSend") {
    q(
      "UPDATE notices SET status='active' WHERE id=? AND status='draft' AND created>? AND NOT EXISTS(SELECT 1 FROM notices WHERE status='active')",
      num(x),
      Date.now() - 600000,
    );
    await c.wake();
  }
  if (["admNews", "admSend", "admStop"].includes(action)) {
    const n = one(
      "SELECT * FROM notices WHERE status!='draft' ORDER BY status='active' DESC,id DESC LIMIT 1",
    );
    return show(
      "<b>پیام همگانی</b>\n" +
        (n
          ? "تحویل " + count(n.ok) + "   ·   ناموفق " + count(n.failed)
          : "هنوز پیامی ارسال نشده."),
      [
        n?.status === "active"
          ? [b("توقف", "admStop:" + n.id, "danger"), b("وضعیت", "admNews")]
          : [b("نوشتن پیام", "admInput:notice", "primary")],
      ],
    );
  }
  if (action === "admKill")
    q(
      "UPDATE jobs SET status='cancelled',finished=? WHERE id=? AND status IN ('queued','running')",
      Date.now(),
      num(x),
    );
  if (["admJobs", "admKill"].includes(action)) {
    const list = q(
      "SELECT id,mode,status,result FROM jobs WHERE status IN ('queued','running') ORDER BY id LIMIT 12",
    );
    return show(
      "<b>صف پردازش</b>\n" +
        (list.length ? "برای لغو، درخواست را انتخاب کن." : "صف خالی است."),
      [
        ...list.map((j) => [
          b(
            "لغو  ·  " +
              j.id +
              "  ·  " +
              j.mode +
              "  ·  " +
              (j.result === "SUB_LIMIT" && j.status === "queued"
                ? "منتظر سهمیه"
                : j.status),
            "admKill:" + j.id,
            "danger",
          ),
        ]),
        [b("تازه‌سازی", "admJobs")],
      ],
    );
  }
  if (data === "admCaptions") {
    const time = (ms) =>
      new Date(ms).toLocaleString("fa-IR", {
        timeZone: "Asia/Tehran",
        day: "numeric",
        month: "short",
        hour: "2-digit",
        minute: "2-digit",
      });
    const stats = quotaSnapshot(db).map((r) => {
      const title = {
        youtube: "YouTube",
        free: "FreeTranscriptAPI",
        transcribe: "TranscribeYouTube",
      }[r.name];
      const waiting =
        r.until > Date.now() ? "\nتلاش بعدی  " + time(r.until) : "";
      const limit =
        r.reset * 1000 > Date.now() && r.remaining !== undefined
          ? "\nباقی‌مانده در آخرین پاسخ  " +
            count(r.remaining) +
            " از " +
            count(r.limit || 20) +
            " · بازنشانی " +
            time(r.reset * 1000)
          : "";
      return (
        "<b>" +
        title +
        "</b>\nبررسی  " +
        count(r.calls) +
        "   ·   دریافت  " +
        count(r.hits) +
        limit +
        waiting
      );
    });
    const files = one(
      "SELECT count(*) n FROM documents WHERE expires>?",
      Date.now(),
    ).n;
    const reused = one(
      "SELECT count(*) n FROM jobs WHERE result='file_id' AND finished>?",
      Date.now() - 86400000,
    ).n;
    return show(
      "<b>زیرنویس · امروز به وقت UTC</b>\n\n" +
        stats.join("\n\n") +
        "\n\nفایل آماده  " +
        count(files) +
        "  ·  منتظر سهمیه  " +
        count(db.pending()) +
        "\nارسال مجدد در ۲۴ ساعت  " +
        count(reused) +
        "\n\nسقف اعلامی TranscribeYouTube در دقیقه ۵، در ساعت ۳۰ و در روز ۱۰۰ درخواست است. FreeTranscriptAPI در ساعت ۲۰ درخواست دارد. سهمیه به IP خروجی بستگی دارد. زمان‌ها به وقت تهران هستند.",
      [[b("تازه‌سازی", "admCaptions"), b("صف", "admJobs")]],
    );
  }
  if (
    action === "admNotify" &&
    ["notifyJobs", "notifyAI", "monitor"].includes(x) &&
    ["0", "1"].includes(y)
  ) {
    db.set("prefs", { ...p, [x]: y === "1" });
    if (y === "0" && x !== "monitor")
      db.q(
        "UPDATE events SET pending=0 WHERE pending=1 AND category=?",
        x === "notifyJobs" ? "job" : "ai",
      );
    return reports(c, "admStats:" + data.split(":")[3], show);
  }
  if (["admStats", "admEvents", "admHealth", "admSpeed"].includes(action))
    return reports(c, data, show);
  return manage(c, "adm");
}
