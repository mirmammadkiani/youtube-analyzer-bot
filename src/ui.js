import { readMore } from "./reader.js";
import { study } from "./study.js";
import { library } from "./library.js";
import { b, esc, link, local, count, commands } from "./telegram.js";
import { valid, parseLinks, metadata, collection, watch } from "./youtube.js";
import { manage } from "./admin.js";
import { tasks } from "./ai.js";

export function failure(code, lang) {
  const t = local(lang);
  return (
    {
      NO_PAIR: t(
        "برای این ویدیو دو زیرنویس هم‌زمان فارسی و انگلیسی پیدا نکردم. ترجمهٔ جدیدی انجام نشد.",
        "No matching Persian and English tracks were found. No translation was requested.",
      ),
      NO_SPEECH: t(
        "گفتار کافی برای ساخت زیرنویس پیدا نشد.",
        "No transcribable speech found.",
      ),
      TRUNCATED: t(
        "پاسخ مدل ناقص بود. ویدیوی کوتاه‌تری را امتحان کن.",
        "The model stopped early. Try a shorter video.",
      ),
      BUSY: t(
        "صف پره و این درخواست ثبت نشد. با پایان یکی از درخواست‌ها جا باز می‌شه.",
        "The queue is full. This request wasn’t added. A slot opens when another request finishes.",
      ),
      LIMIT: t(
        "سهمیهٔ امروزت تموم شده. فردا دوباره شارژ می‌شه.",
        "You’ve reached your daily limit. It resets tomorrow.",
      ),
      DUPLICATE: t(
        "همین درخواست در صف است. وضعیتش را در درخواست‌ها ببین.",
        "Already queued. Check My requests.",
      ),
      LANGUAGE: t(
        "زیرنویس یوتیوب به این زبان پیدا نشد. برای ترجمه، زبان دیگری از ویدیو لازم است.",
        "No matching track. Translation needs an existing track.",
      ),
      NO_TRACK: t(
        "زیرنویس قابل دریافت پیدا نشد. ویدیوی دیگری را امتحان کن.",
        "No captions found. Try another video.",
      ),
      SUB_LIMIT: t(
        "سهمیهٔ سرویس زیرنویس تموم شده. فایل‌های ذخیره‌شده هنوز در دسترسن.",
        "Caption service limit reached. Cached files remain available.",
      ),
      SUB_SERVICE: t(
        "نتونستم زیرنویس رو کامل دریافت کنم.",
        "I couldn’t retrieve the full subtitles.",
      ),
      TRANSLATION: t(
        "ترجمه با زمان‌بندی تطبیق نداشت. نسخه اصلی را دریافت کن.",
        "Translation did not align. Download the source instead.",
      ),
      BLOCKED: t(
        "مدل نتوانست به این درخواست پاسخ بدهد. ویدیوی دیگری را امتحان کن.",
        "The model could not answer. Try another video.",
      ),
      HTTP_429: t(
        "سهمیهٔ هوش مصنوعی فعلاً تموم شده.",
        "AI rate limit reached.",
      ),
      TIMEOUT: t(
        "توی زمان در نظر گرفته‌شده پاسخی نگرفتم. پردازش این درخواست متوقف شد.",
        "No response arrived in time. Processing has stopped.",
      ),
      CANCELLED: t("درخواست لغو شد.", "Request cancelled."),
      OFF: t(
        "این قابلیت فعلاً غیرفعال است.",
        "This feature is currently paused.",
      ),
    }[code] ||
    t("نتونستم این درخواست رو کامل کنم.", "I couldn’t complete this request.")
  );
}
export function modeName(mode, lang) {
  const t = local(lang);
  return {
    quick: t("خلاصه", "Summary"),
    deep: t("تحلیل", "Analysis"),
    timeline: t("فصل‌ها", "Chapters"),
    ask: t("پرسش", "Question"),
    sub: t("زیرنویس", "Subtitles"),
    study: t("ابزار مطالعه", "Study tools"),
    translate: t("ترجمه زیرنویس", "Subtitle translation"),
    generate: t("زیرنویس تولیدی", "AI subtitles"),
    probe: "Gemini",
  }[mode];
}
export function resultRows(j) {
  const t = local(j.lang);
  return [
    ...(j.mode === "sub" && (j.trackLang || j.lang) !== "dual"
      ? [[b(t("تمرین و PDF", "Practice & PDF"), "learn:" + j.id + ":menu")]]
      : []),
    [
      b(t("باز کردن ویدیو", "Video menu"), "v:" + j.video, "primary"),
      link(t("تماشا ↗", "Watch ↗"), watch(j.video)),
    ],
    [
      b("👍", "vote:" + j.id + ":1"),
      b("👎", "vote:" + j.id + ":0"),
      ...(["quick", "deep", "timeline"].includes(j.mode)
        ? [b("↓ PDF", "paper:" + j.id)]
        : []),
    ],
  ];
}
export function permitted(p, mode) {
  if (mode === "probe") return true;
  if (["sub", "study"].includes(mode)) return p.subtitles;
  if (mode === "generate") return p.analysis && p.subtitles && p.generation;
  if (mode === "translate") return p.subtitles && p.translation;
  return p.analysis;
}
export async function route(c, update) {
  const { db, user: u, env, tg, page } = c;
  const cb = update.callback_query;
  const msg = update.message || {};
  const text = (msg.text || msg.caption || "").trim();
  const cmd = text.split(/[@\s]/)[0].toLowerCase();
  const admin = u.id === Number(env.ADMIN_ID);
  let a =
    cb?.data ||
    {
      "/start": "home",
      "/help": "help",
      "/settings": "settings",
      "/library": "saved",
      "/status": "jobs",
      "/jobs": "jobs",
      "/updates": "updates",
      "/cancel": "home",
      "/admin": "adm",
      "/quota": "admAI",
      "/logs": "admStats",
      "/broadcast": "admNews",
      "/support": "support",
    }[cmd] ||
    "";
  if (cb && /^act_(quick|desc|full)_/.test(a)) a = "v:" + a.slice(-11);
  if (cb && a === "admin_panel") a = "adm";
  if (cb && a === "main_menu") a = "home";
  if (cb && /^approve_\d+$/.test(a)) a = "admGrant:" + a.slice(8);
  if (cb && /^reject_\d+$/.test(a)) a = "admBlock:" + a.slice(7);
  const [type, id, opt, arg] = a.split(":");
  const settings = db.prefs(),
    t = local(u.lang);
  const home = [b(t("⌂  خانه", "⌂  Home"), "home")];
  const locale = [
    b("فارسی", "lang:fa", u.lang === "fa" ? "success" : undefined),
    b("English", "lang:en", u.lang === "en" ? "success" : undefined),
  ];
  if (type === "lang" && ["fa", "en"].includes(id)) {
    db.state(u.id);
    db.q("UPDATE users SET lang=? WHERE id=?", id, u.id);
    c.user = db.user(u.id);
    await tg
      .call("setMyCommands", {
        scope: { type: "chat", chat_id: u.id },
        commands: commands(id, admin),
      })
      .catch(() => {});
    return route(c, { callback_query: { data: "home" } });
  }
  if (!admin && u.status !== "active") {
    if (u.status === "blocked")
      return page(
        t("دسترسی این حساب بسته شده است.", "Access has been disabled."),
      );
    if (!settings.registration && u.status !== "pending")
      return page(t("عضویت جدید فعلاً بسته است.", "Registration is closed."), [
        locale,
      ]);
    if (settings.approval) {
      if (u.status !== "pending" && type !== "join")
        return page(
          t(
            "<b>خوش آمدی</b>\nبرای تحلیل و دانلود زیرنویس، درخواست عضویت بفرست.",
            "<b>Welcome</b>\nRequest access for analysis and subtitles.",
          ),
          [
            [b(t("درخواست عضویت", "Request access"), "join", "primary")],
            locale,
          ],
        );
      if (u.status !== "pending") {
        db.grant(u.id, "pending");
        await tg
          .page(
            Number(env.ADMIN_ID),
            "درخواست عضویت\n<b>" +
              esc(u.name) +
              "</b>  ·  <code>" +
              u.id +
              "</code>",
            [
              [
                b("پذیرش", "admGrant:" + u.id, "success"),
                b("بررسی", "admUser:" + u.id),
              ],
            ],
          )
          .catch(() => {});
      }
      return page(
        t(
          "درخواستت ثبت شده. پس از تأیید خبرت می‌کنم.",
          "Access requested. You’ll be notified when approved.",
        ),
        [locale],
      );
    }
    db.grant(u.id, "active");
  }
  const state = u.expires > Date.now() ? u.state : "";
  if (a === "updates")
    return page(
      t(
        "✅ <b>میوتیوب به‌روز شد</b>\n\nاز منوی ویدیو «مطالعه و تمرین» رو باز کن. می‌تونی بخش‌های منتخب زیرنویس رو مرور کنی، کلمه پیدا کنی، فلش‌کارت بسازی و آزمون بدی.\n\nدر بخش زیرنویس، اگر هر دو متن موجود باشن، می‌تونی فایل دوزبانه بگیری. متن و تحلیل‌های ذخیره‌شده رو هم می‌تونی به صورت پی‌دی‌اف دانلود کنی.\n\nپوشه‌ها و تحلیل‌های من رو در کتابخانه ببین. این امکانات سهمیهٔ هوش مصنوعی مصرف نمی‌کنن.\n\nبرای شروع /start رو بزن.",
        "✅ <b>MeowTube updated</b>\n\nOpen Study & practice to review excerpts, search captions, practice with flashcards and take a quiz. Download bilingual captions when both tracks are available, or export transcripts and saved analyses as PDFs.\n\nLook for folders and saved analyses in Library. These tools use no AI quota.\n\nTap /start to begin.",
      ),
      [home],
    );
  if (a && state) db.state(u.id);
  if (a.startsWith("adm") && admin) return manage(c, a);
  const personal = library(c, a, text, state, resultRows, modeName);
  if (personal) return personal;
  if (!a && state.startsWith("admText:") && admin && text)
    return manage(c, state, text);
  if (type === "read" && /^read:\d{1,15}:\d{1,5}:\d{1,7}:\d{1,2}$/.test(a)) {
    if (!settings.subtitles) return tg.page(u.id, failure("OFF", u.lang));
    return readMore(c, +id, +opt, +arg, +a.split(":")[4]);
  }
  if (a === "support") {
    db.state(u.id, "support");
    return page(
      t(
        "<b>پیام به پشتیبانی</b>\nمتن و مشخصات تلگرامت برای مدیر فرستاده می‌شود. اطلاعات محرمانه ننویس.",
        "<b>Contact support</b>\nYour next message and profile go to the admin. Do not include secrets.",
      ),
      [home],
    );
  }
  if (!a && state === "support" && text) {
    db.state(u.id);
    await tg.page(
      Number(env.ADMIN_ID),
      "<b>" +
        esc(u.name) +
        "</b>  ·  <code>" +
        u.id +
        "</code>\n\n" +
        esc(text.slice(0, 3000)),
      [[b("پاسخ", "admInput:reply:" + u.id, "primary")]],
    );
    return page(t("پیامت ارسال شد.", "Message sent."), [home]);
  }
  if (a === "help")
    return page(
      t(
        "<b>راهنمای استودیو</b>\n\n<b>۱. ویدیو را انتخاب کن</b>\nلینک ویدیوی عمومی، ویدیوی کوتاه یا فهرست پخش یوتیوب را بفرست. اگر لینک زمان شروع دارد، باز هم کل ویدیو بررسی می‌شود.\n\n<b>۲. زیرنویس بگیر</b>\nابتدا قالب فایل و سپس زبان را انتخاب کن.\n\nبرای پخش‌کنندهٔ ویدیو  ·  <code>\u2066SRT\u2069</code>\nبرای وب  ·  <code>\u2066VTT\u2069</code>\nبرای خواندن متن  ·  <code>\u2066TXT\u2069</code>\n\nمتن کوتاه زیر فایل می‌آید. متن بلند را خودکار در چند پیام شماره‌دار می‌فرستم. برای رفتن به هر بخش، زمان آن را لمس کن.\n\n<b>۳. ویدیو را بررسی کن</b>\nخلاصه، تحلیل کامل یا زمان‌بندی را انتخاب کن. برای پرسیدن سؤال، «پرسش از ویدیو» را بزن.\n\nتحلیل و ترجمهٔ هوش مصنوعی ممکن است خطا داشته باشند.",
        "<b>Studio guide</b>\n\n<b>1. Choose a video</b>\nSend a public YouTube video, Short or playlist. A timestamp in a link still selects the whole video.\n\n<b>2. Download subtitles</b>\nChoose a format, then a language.\n\n<b>SRT</b> for video players\n<b>VTT</b> for the web\n<b>TXT</b> for reading\n\nShort transcripts appear below the file. Longer transcripts arrive automatically in numbered messages. Tap a timestamp to jump to that moment.\n\n<b>3. Explore the video</b>\nChoose a summary, full analysis or chapters. To ask a question, tap Ask about the video.\n\nAI analysis and translations may contain errors.",
      ),
      [
        [b(t("امکانات جدید", "What’s new"), "updates")],
        [b(t("پیام به پشتیبانی", "Contact support"), "support")],
        home,
      ],
    );
  if (type === "format" && ["txt", "srt", "vtt"].includes(id)) {
    db.q("UPDATE users SET format=? WHERE id=?", id, u.id);
    u.format = id;
    a = "settings";
  }
  if (a === "settings")
    return page(
      t(
        "<b>تنظیمات من</b>\n\nزبان منو و تحلیل را انتخاب کن. زبان زیرنویس برای هر ویدیو جداست.\n\nقالب پیش‌فرض فایل  ·  ",
        "<b>Preferences</b>\n\nChoose your menu and analysis language. Subtitle language is independent.\n\nDefault file format  ·  ",
      ) + u.format.toUpperCase(),
      [
        locale,
        ["srt", "txt", "vtt"].map((f) =>
          b(
            f.toUpperCase(),
            "format:" + f,
            u.format === f ? "primary" : undefined,
          ),
        ),
        home,
      ],
    );
  if (["saved", "recent"].includes(type)) {
    const saved = type === "saved",
      off = Math.min(10000, Math.max(0, parseInt(id) || 0));
    const list = db.q(
      "SELECT * FROM shelf WHERE uid=? AND saved>=? ORDER BY updated DESC LIMIT 8 OFFSET ?",
      u.id,
      Number(saved),
      off,
    );
    const nav = [];
    if (off) nav.push(b(t("قبلی", "Previous"), type + ":" + (off - 7)));
    if (list.length > 7) nav.push(b(t("بعدی", "Next"), type + ":" + (off + 7)));
    return page(
      (saved
        ? t("<b>★  ذخیره‌شده‌ها</b>", "<b>★  Saved</b>")
        : t("<b>آخرین ویدیوها</b>", "<b>Recent videos</b>")) +
        (list.length
          ? ""
          : t(
              "\nلینک ویدیو را بفرست تا اینجا به آن برگردی.",
              "\nSend a video link to start your collection.",
            )),
      [
        ...list
          .slice(0, 7)
          .map((row) => [b(row.title.slice(0, 49), "v:" + row.video)]),
        nav,
        [
          b(t("📁 پوشه‌ها", "📁 Folders"), "folders"),
          b(t("تحلیل‌های من", "My analyses"), "history"),
        ],
        [
          b(
            saved ? t("اخیر", "Recent") : t("ذخیره‌شده‌ها", "Saved"),
            saved ? "recent" : "saved",
          ),
          ...home,
        ],
      ],
    );
  }
  if (type === "cancel" && /^\d+$/.test(id)) {
    db.q(
      "UPDATE jobs SET status='cancelled',finished=?,question='' WHERE uid=? AND id=? AND status IN ('queued','running')",
      Date.now(),
      u.id,
      Number(id),
    );
    a = "jobs";
  }
  if (a === "jobs") {
    const active = db.active(u.id);
    const history = db.q(
      "SELECT * FROM jobs WHERE uid=? AND finished>0 AND video!='' ORDER BY finished DESC LIMIT 5",
      u.id,
    );
    return page(
      t(
        "<b>درخواست‌های من</b>\n\nمصرف امروز  ",
        "<b>My requests</b>\n\nToday  ",
      ) +
        count(db.day(u.id), u.lang) +
        " / " +
        (admin ? "∞" : count(settings.daily, u.lang)) +
        (active.length
          ? t("\nبرای لغو روی درخواست بزن.", "\nChoose a task to cancel it.")
          : t("\nصف تو خالی است.", "\nYour queue is empty.")) +
        (history.length ? t("\n\n<b>اخیر</b>", "\n\n<b>Recent</b>") : ""),
      [
        ...active.map((j) => [
          b(
            "×  " +
              (j.result === "SUB_LIMIT"
                ? t("منتظر سهمیه", "Quota wait")
                : modeName(j.mode, u.lang)) +
              " · " +
              j.title.slice(0, 26),
            "cancel:" + j.id,
            "danger",
          ),
        ]),
        ...history.map((j) => [
          b(
            (j.status === "done" ? "✓ " : "– ") + j.title.slice(0, 32),
            "v:" + j.video,
          ),
        ]),
        [b(t("تازه‌سازی", "Refresh"), "jobs"), ...home],
      ],
    );
  }
  async function queue(video, mode, lang, format, question = "") {
    if (!valid(video) || !permitted(settings, mode))
      return page(failure("OFF", u.lang), [home]);
    const title =
      db.one("SELECT title FROM shelf WHERE uid=? AND video=?", u.id, video)
        ?.title || video;
    let job;
    try {
      job = db.enqueue(
        u,
        { video, title, mode, lang, format, question },
        admin,
      );
    } catch (e) {
      return page(failure(e.message, u.lang), [
        [b(t("درخواست‌ها", "My requests"), "jobs")],
        home,
      ]);
    }
    await c.wake();
    const estimate = db.estimate(mode);
    const m = await tg.page(
      u.id,
      "◷  <b>" +
        modeName(mode, u.lang) +
        "</b>   ·   #" +
        job.id +
        "\n" +
        esc(title) +
        "\n\n" +
        t(
          "در صف است. نتیجه همین‌جا می‌رسد.",
          "Queued. The result will arrive here.",
        ) +
        (estimate
          ? "\n" +
            t(
              "زمان معمول پردازش پس از شروع  ·  ",
              "Typical processing after start  ·  ",
            ) +
            count(estimate, u.lang) +
            t(" ثانیه", " seconds")
          : ""),
      [
        [
          b(t("لغو درخواست", "Cancel"), "cancel:" + job.id, "danger"),
          b(t("وضعیت", "Progress"), "jobs"),
        ],
      ],
    );
    if (m?.message_id)
      db.q("UPDATE jobs SET progress=? WHERE id=?", m.message_id, job.id);
  }
  if (!a && state.startsWith("ask:") && text) {
    db.state(u.id);
    return queue(state.slice(4), "ask", u.lang, u.format, text.slice(0, 750));
  }
  if (!a && state.startsWith("find:") && text) {
    db.state(u.id);
    return study(c, +state.slice(5), "find", 0, text.slice(0, 100));
  }
  if (
    /^learn:\d{1,15}:(menu|search|card|answer|quiz|pdf|review|terms)(:\d{1,2})?$/.test(
      a,
    )
  )
    return study(c, +id, opt, Number(arg || 0));
  if (type === "study" && valid(id) && settings.subtitles) {
    if (["fa", "en"].includes(opt)) return queue(id, "study", opt, "txt");
    return page(
      t(
        "<b>مطالعه با زیرنویس</b>\nمرور گزیده‌ها، جست‌وجو، فلش‌کارت، آزمون جای‌خالی و فایل پی‌دی‌اف، بدون مصرف سهمیهٔ هوش مصنوعی.\n\nاگر دریافت مستقیم از یوتیوب ممکن نباشه، فقط لینک عمومی و زبان به سرویس‌های دریافت زیرنویس فرستاده می‌شه.\n\nزبان متن موجود در ویدیو رو انتخاب کن.",
        "<b>Study with captions</b>\nExcerpts, search, flashcards, quizzes and PDF without using your AI allowance.\n\nIf YouTube is unavailable, only the public link and language go to caption providers.\n\nChoose an available caption language.",
      ),
      [
        [
          b("فارسی", "study:" + id + ":fa"),
          b("English", "study:" + id + ":en"),
        ],
        [b(t("بازگشت", "Back"), "v:" + id)],
      ],
    );
  }
  if (type === "an" && valid(id) && Object.hasOwn(tasks, opt)) {
    if (opt === "ask") {
      db.state(u.id, "ask:" + id);
      return page(
        t(
          "<b>از ویدیو بپرس</b>\nسؤالت را در یک پیام بفرست. مثلاً «کجا روش دوم را توضیح می‌دهد؟»",
          "<b>Ask about the video</b>\nSend one question, e.g. “Where does the second method start?”",
        ),
        [[b(t("بازگشت", "Back"), "v:" + id)]],
      );
    }
    return queue(id, opt, u.lang, u.format);
  }
  if (type === "sub" && !settings.subtitles)
    return page(failure("OFF", u.lang), [home]);
  if (type === "sub" && valid(id) && settings.subtitles) {
    const f = ["srt", "vtt", "txt"].includes(opt) ? opt : u.format;
    const row = (code, name) => [
      b(
        name + "  ·  " + f.toUpperCase(),
        "file:" + id + ":" + code + ":" + f,
        "primary",
      ),
    ];
    return page(
      t(
        "<b>زیرنویس یوتیوب</b>\n\nزیرنویس دستی یا خودکار را بگیر. متن کوتاه در کپشن فایل می‌آید. متن بلند را در پیام‌های شماره‌دار می‌فرستم. با لمس زمان‌ها به همان بخش ویدیو برو. اگر زبان انتخابی موجود نباشد، قبل از ترجمه از تو می‌پرسم.\n\n<blockquote>اول یوتیوب را بررسی می‌کنم. در صورت نیاز، فقط لینک عمومی و زبان به TranscribeYouTube یا FreeTranscriptAPI می‌رسد.</blockquote>\n\nقالب فایل را انتخاب کن.",
        "<b>YouTube subtitles</b>\n\nDownload manual or automatic captions. Short transcripts fit in the file caption. Longer ones arrive automatically in numbered messages with tappable timestamps. If unavailable, you can choose translation separately.\n\n<blockquote>YouTube first. If needed, only the public link and language go to TranscribeYouTube or FreeTranscriptAPI.</blockquote>\n\nChoose a file type.",
      ),
      [
        ["srt", "vtt", "txt"].map((x) =>
          b(
            x.toUpperCase(),
            "sub:" + id + ":" + x,
            x === f ? "success" : undefined,
          ),
        ),
        row("fa", "فارسی"),
        row("en", "English"),
        row(
          "dual",
          t("دوزبانه · بدون ترجمهٔ جدید", "Bilingual · no new translation"),
        ),
        [b(t("‹ ویدیو", "‹ Video"), "v:" + id), ...home],
      ],
    );
  }
  if (
    ["offer", "generate"].includes(type) &&
    valid(id) &&
    ["fa", "en"].includes(opt) &&
    ["srt", "vtt", "txt"].includes(arg)
  ) {
    if (!permitted(settings, "generate"))
      return page(failure("OFF", u.lang), [home]);
    if (type === "generate") return queue(id, "generate", opt, arg);
    return page(
      t(
        "<b>ساخت زیرنویس با Gemini</b>\n\nمدل از صدای ویدیو فایل تازه‌ای می‌سازد. متن و زمان‌بندی ممکن است خطا داشته باشند. این کار یک درخواست هوش مصنوعی مصرف می‌کند و درخواست قبلی را لغو نمی‌کند.",
        "<b>Generate with Gemini</b>\n\nThis creates a new file from audio. Words and timing can be inaccurate. It uses one AI request and does not cancel earlier jobs.",
      ),
      [
        [
          b(
            t("ساخت فایل", "Generate") +
              " · " +
              opt.toUpperCase() +
              " · " +
              arg.toUpperCase(),
            "generate:" + id + ":" + opt + ":" + arg,
            "primary",
          ),
        ],
        [b(t("برگشت", "Back"), "sub:" + id + ":" + arg), ...home],
      ],
    );
  }
  if (
    ["file", "translate"].includes(type) &&
    valid(id) &&
    (["fa", "en"].includes(opt) || (type === "file" && opt === "dual")) &&
    ["srt", "vtt", "txt"].includes(arg)
  )
    return queue(id, type === "file" ? "sub" : "translate", opt, arg);
  if (["save", "unsave", "v"].includes(type) && valid(id)) {
    if (type !== "v")
      db.q(
        "UPDATE shelf SET saved=? WHERE uid=? AND video=?",
        Number(type === "save"),
        u.id,
        id,
      );
    return video(id);
  }
  async function video(videoId, original = false) {
    const info = await metadata(env, videoId);
    db.visit(u.id, videoId, info.title);
    const saved = db.one(
      "SELECT saved FROM shelf WHERE uid=? AND video=?",
      u.id,
      videoId,
    ).saved;
    const rows = [];
    if (settings.subtitles)
      rows.push([
        b(
          t("↓  زیرنویس فارسی و انگلیسی", "↓  English & Persian subtitles"),
          "sub:" + videoId,
          "primary",
        ),
      ]);
    rows.push([
      ...(settings.subtitles
        ? [b(t("📚 مطالعه و تمرین", "📚 Study & practice"), "study:" + videoId)]
        : []),
      b(t("📁 پوشه", "📁 Folder"), "organize:" + videoId),
    ]);
    if (settings.analysis) {
      const action = (label, mode) => b(label, "an:" + videoId + ":" + mode);
      rows.push(
        [
          action(t("خلاصه سریع", "Quick summary"), "quick"),
          action(t("تحلیل کامل", "Deep dive"), "deep"),
        ],
        [
          action(t("زمان‌بندی", "Chapters"), "timeline"),
          action(t("پرسش از ویدیو", "Ask a question"), "ask"),
        ],
      );
    }
    rows.push([
      b(
        saved ? t("★ ذخیره شد", "★ Saved") : t("☆ ذخیره", "☆ Save"),
        (saved ? "unsave:" : "save:") + videoId,
      ),
      { text: t("کپی لینک", "Copy link"), copy_text: { text: watch(videoId) } },
      ...home,
    ]);
    return page(
      "<b>" +
        esc(info.title) +
        "</b>" +
        (info.author ? "\n" + esc(info.author) : "") +
        "\n\n" +
        (original ? t("ویدیوی کامل مبناست. ", "Using the full video. ") : "") +
        '<a href="' +
        watch(videoId) +
        '">' +
        t("تماشا در یوتیوب ↗", "Watch on YouTube ↗") +
        "</a>",
      rows,
      watch(videoId),
    );
  }
  const items = parseLinks(msg);
  if (items.length) {
    if (items.length === 1 && items[0].id) return video(items[0].id);
    let ids = items.filter((x) => x.id).map((x) => x.id);
    if (!ids.length) ids = await collection(items[0]).catch(() => []);
    if (ids.length === 1) return video(ids[0], true);
    if (!ids.length)
      return page(
        t(
          "فهرست پیدا نشد. لینک مستقیم ویدیو را بفرست.",
          "No public list found. Send a direct video link.",
        ),
        [home],
      );
    const titles = [];
    for (let i = 0; i < ids.length; i += 4)
      titles.push(
        ...(await Promise.all(
          ids.slice(i, i + 4).map((v) => metadata(env, v)),
        )),
      );
    return page(
      t(
        "<b>انتخاب ویدیو</b>  ·  تا ۱۲ مورد",
        "<b>Choose a video</b>  ·  up to 12",
      ),
      [
        ...ids.map((v, i) => [
          link("↗ " + (i + 1), watch(v)),
          b(titles[i].title.slice(0, 45), "v:" + v),
        ]),
        home,
      ],
    );
  }
  if (text && !a)
    return page(
      t(
        "<b>لینک ویدیو پیدا نشد</b>\nاز دکمه اشتراک‌گذاری یوتیوب، لینک را کپی کن و اینجا بفرست.",
        "<b>No video link found</b>\nUse Share in YouTube and paste the copied link here.",
      ),
      [[b(t("راهنما", "Help"), "help"), ...home]],
    );
  const rows = [
    [
      b(t("★  کتابخانه", "★  Library"), "saved", "primary"),
      b(t("درخواست‌ها", "My requests"), "jobs"),
    ],
    [
      b(t("زبان و تنظیمات", "Language"), "settings"),
      b(t("راهنما", "Help"), "help"),
    ],
  ];
  if (settings.donation)
    rows.push([link(t("حمایت از ربات", "Support the bot"), settings.donation)]);
  if (admin) rows.push([b("⚙  مدیریت", "adm")]);
  return page(
    t(
      "<b>استودیوی یوتیوب</b>\n\nلینک ویدیو را بفرست.\n\n<blockquote>زیرنویس فارسی و انگلیسی\nخلاصه و فصل‌های قابل پخش\nپاسخ به پرسش‌های ویدیویی</blockquote>",
      "<b>YouTube Studio</b>\n\nSend a video link.\n\n<blockquote>English and Persian subtitles\nSummaries and linked chapters\nQuestions about your video</blockquote>",
    ),
    rows,
  );
}
