import { captions } from "./captions.js";
import { videoPattern, links, publicVideos, canonical } from "./links.js";
import { analyzeVideo, checkKeys, models, settings } from "./gemini.js";
// متغیرهای پیکربندی و اعتبارسنجی (به صورت خودکار از Cloudflare Secrets یا .dev.vars بارگذاری می‌شوند)
let TELEGRAM_TOKEN = "";
let ADMIN_ID = 0;
let GEMINI_KEYS = [];

function setupConfig(env) {
  TELEGRAM_TOKEN = env.TELEGRAM_TOKEN || "";
  ADMIN_ID = Number(env.ADMIN_ID) || 0;
  GEMINI_KEYS = [];
  if (env.GEMINI_KEYS) {
    if (Array.isArray(env.GEMINI_KEYS)) {
      GEMINI_KEYS = env.GEMINI_KEYS;
    } else if (typeof env.GEMINI_KEYS === "string") {
      try {
        const parsed = JSON.parse(env.GEMINI_KEYS);
        GEMINI_KEYS = Array.isArray(parsed) ? parsed : [env.GEMINI_KEYS];
      } catch {
        GEMINI_KEYS = env.GEMINI_KEYS.split(",").map((k) => k.trim()).filter(Boolean);
      }
    }
  }
}

async function sendDocument(chatId, filename, text, caption) {
  const body = new FormData();
  body.set("chat_id", String(chatId));
  body.set("caption", caption);
  body.set("document", new Blob([text], { type: "text/plain;charset=utf-8" }), filename);
  const res = await fetch(TG("sendDocument"), { method: "POST", body });
  return res.json();
}

function parseUserId(text) {
  const normalized = text.replace(/[۰-۹٠-٩]/g, ch => String(ch.charCodeAt(0) & 15));
  return /^\d+$/.test(normalized) && Number.isSafeInteger(Number(normalized)) ? Number(normalized) : 0;
}

async function revoked(env, id) {
  return id !== ADMIN_ID && !!(await env.BOT_KV.get("revoked_" + id));
}

async function removeMember(env, id) {
  if (!id || id === ADMIN_ID) throw Error("شناسه غیرمجاز");
  await env.BOT_KV.put("revoked_" + id, "1");
  await setAllowedUsers(env, (await getAllowedUsers(env)).filter(uid => uid !== id));
}

// ─── Telegram API helpers ────────────────────────────────────
const TG = (method) => `https://api.telegram.org/bot${TELEGRAM_TOKEN}/${method}`;

async function tgCall(method, body) {
  const res = await fetch(TG(method), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return res.json();
}

async function sendMessage(chat_id, text, extra = {}) {
  return tgCall("sendMessage", {
    chat_id,
    text,
    parse_mode: "HTML",
    ...extra,
  });
}

async function editMessage(chat_id, message_id, text, extra = {}) {
  return tgCall("editMessageText", {
    chat_id,
    message_id,
    text,
    parse_mode: "HTML",
    ...extra,
  });
}

async function answerCallback(callback_query_id, text = "", show_alert = false) {
  return tgCall("answerCallbackQuery", { callback_query_id, text, show_alert });
}

async function sendTyping(chat_id) {
  return tgCall("sendChatAction", { chat_id, action: "typing" });
}

// ─── KV Data Helpers ─────────────────────────────────────────
async function getAllowedUsers(env) {
  const raw = await env.BOT_KV.get("users");
  if (!raw) return [ADMIN_ID];
  try {
    const list = JSON.parse(raw);
    if (!list.includes(ADMIN_ID)) list.push(ADMIN_ID);
    return list;
  } catch {
    return [ADMIN_ID];
  }
}

async function setAllowedUsers(env, users) {
  await env.BOT_KV.put("users", JSON.stringify([...new Set(users)]));
}

async function isAllowed(env, userId) {
  if (userId === ADMIN_ID) return true;
  if (await revoked(env, userId)) return false;
  const users = await getAllowedUsers(env);
  return users.includes(userId);
}

// ثبت آمار استفاده هر کاربر
async function recordUsage(env, userId, userName, userUsername, videoTitle) {
  const key = `stats_${userId}`;
  const raw = await env.BOT_KV.get(key);
  let data = {
    userId,
    name: userName || "نامشخص",
    username: userUsername || null,
    totalCount: 0,
    lastUsed: null,
    history: [],
  };

  if (raw) {
    try {
      data = { ...data, ...JSON.parse(raw) };
    } catch {}
  }

  data.totalCount += 1;
  data.lastUsed = new Date().toISOString();
  if (userName) data.name = userName;
  if (userUsername) data.username = userUsername;

  data.history = data.history || [];
  data.history.unshift({
    time: new Date().toISOString(), title: videoTitle,
  });
  if (data.history.length > 5) data.history = data.history.slice(0, 5);

  await env.BOT_KV.put(key, JSON.stringify(data));
}

async function getUserStats(env, userId) {
  const raw = await env.BOT_KV.get(`stats_${userId}`);
  if (!raw) {
    return {
      userId,
      name: "بدون سابقه",
      totalCount: 0,
      startCount: 0,
      lastUsed: "هنوز استفاده نکرده",
      history: [],
    };
  }
  try {
    return JSON.parse(raw);
  } catch {
    return { userId, name: "نامشخص", totalCount: 0, startCount: 0, lastUsed: null, history: [] };
  }
}

// ثبت یا به‌روزرسانی مشخصات کاربر (نام و یوزرنیم) در حافظه
async function ensureUserProfile(env, userId, userName, userUsername) {
  try {
    const key = `stats_${userId}`;
    const raw = await env.BOT_KV.get(key);
    let data = null;
    if (raw) {
      try { data = JSON.parse(raw); } catch {}
    }
    if (!data) {
      data = {
        userId,
        name: userName || "نامشخص",
        username: userUsername || null,
        totalCount: 0,
        startCount: 0,
        firstSeen: new Date().toISOString(),
        lastUsed: null,
        history: [],
      };
      await env.BOT_KV.put(key, JSON.stringify(data));
    } else {
      let changed = false;
      if (userName && data.name !== userName && (!data.name || data.name === "نامشخص" || data.name === "بدون سابقه" || data.name === "کاربر تلگرام")) {
        data.name = userName;
        changed = true;
      }
      if (userUsername && data.username !== userUsername) {
        data.username = userUsername;
        changed = true;
      }
      if (!data.firstSeen) {
        data.firstSeen = new Date().toISOString();
        changed = true;
      }
      if (changed) {
        await env.BOT_KV.put(key, JSON.stringify(data));
      }
    }
  } catch {}
}

// دریافت تعداد کل استارت‌های ربات
async function getTotalStarts(env) {
  try {
    const val = await env.BOT_KV.get("total_starts");
    return parseInt(val || "0", 10);
  } catch {
    return 0;
  }
}

// دریافت استارت‌های امروز
async function getTodayStarts(env) {
  try {
    const today = new Date().toISOString().slice(0, 10);
    const val = await env.BOT_KV.get(`starts_${today}`);
    return parseInt(val || "0", 10);
  } catch {
    return 0;
  }
}

// ثبت استارت ربات توسط کاربر
async function recordBotStart(env, userId, userName, userUsername) {
  try {
    const total = await getTotalStarts(env);
    await env.BOT_KV.put("total_starts", String(total + 1));

    const today = new Date().toISOString().slice(0, 10);
    const todayStarts = await getTodayStarts(env);
    await env.BOT_KV.put(`starts_${today}`, String(todayStarts + 1), { expirationTtl: 604800 });

    const key = `stats_${userId}`;
    const raw = await env.BOT_KV.get(key);
    let data = null;
    if (raw) {
      try { data = JSON.parse(raw); } catch {}
    }
    if (!data) {
      data = {
        userId,
        name: userName || "نامشخص",
        username: userUsername || null,
        totalCount: 0,
        startCount: 1,
        firstSeen: new Date().toISOString(),
        lastUsed: null,
        history: [],
      };
    } else {
      data.startCount = (data.startCount || 0) + 1;
      if (!data.firstSeen) data.firstSeen = new Date().toISOString();
      if (userName && (!data.name || data.name === "نامشخص" || data.name === "بدون سابقه" || data.name === "کاربر تلگرام")) {
        data.name = userName;
      }
      if (userUsername && !data.username) {
        data.username = userUsername;
      }
    }
    await env.BOT_KV.put(key, JSON.stringify(data));
  } catch {}
}

// دریافت و مدیریت کاربران مسدودکننده (بلاک)
async function getBlockedUsers(env) {
  try {
    const raw = await env.BOT_KV.get("blocked_users");
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
}

async function markUserBlocked(env, userId, isBlocked = true) {
  try {
    const raw = await env.BOT_KV.get("blocked_users");
    let blocked = [];
    if (raw) {
      try { blocked = JSON.parse(raw); } catch {}
    }
    if (isBlocked) {
      if (!blocked.includes(userId)) {
        blocked.push(userId);
        await env.BOT_KV.put("blocked_users", JSON.stringify(blocked));
      }
    } else {
      if (blocked.includes(userId)) {
        blocked = blocked.filter((id) => id !== userId);
        await env.BOT_KV.put("blocked_users", JSON.stringify(blocked));
      }
    }
  } catch {}
}

// دریافت مشخصات کاربر با استعلام زنده از API تلگرام در صورت ناقص بودن
async function getOrFetchUserInfo(env, userId) {
  let stats = await getUserStats(env, userId);
  if (!stats.name || stats.name === "بدون سابقه" || stats.name === "نامشخص" || stats.name === "کاربر تلگرام" || !stats.username) {
    try {
      const chatRes = await tgCall("getChat", { chat_id: userId });
      if (chatRes && chatRes.ok && chatRes.result) {
        const c = chatRes.result;
        const realName = [c.first_name, c.last_name].filter(Boolean).join(" ");
        if (realName) stats.name = realName;
        if (c.username) stats.username = c.username;
        if (c.bio) stats.bio = c.bio;
        await env.BOT_KV.put(`stats_${userId}`, JSON.stringify(stats));
      }
    } catch {}
  }
  return stats;
}

// مدیریت لینک دونیت (حمایت مالی)
async function getDonateLink(env) {
  return await env.BOT_KV.get("donate_link");
}

async function setDonateLink(env, url) {
  if (!url || url.trim() === "" || url.trim() === "0" || url.trim() === "delete") {
    await env.BOT_KV.delete("donate_link");
  } else {
    await env.BOT_KV.put("donate_link", url.trim());
  }
}

// ─── مدیریت لاگ‌ها و سیستم مانیتورینگ ادمین ───────────────────
async function addSystemLog(env, type, message, details = {}) {
  const logEntry = {
    time: new Date().toISOString(),
    type, // 'ERROR' | 'INFO' | 'SUCCESS'
    message: String(message || ""),
    details,
  };

  try {
    const raw = await env.BOT_KV.get("system_logs");
    let logs = [];
    if (raw) {
      try { logs = JSON.parse(raw); } catch {}
    }
    logs.unshift(logEntry);
    if (logs.length > 30) logs = logs.slice(0, 30);
    await env.BOT_KV.put("system_logs", JSON.stringify(logs));
  } catch {}

  // ارسال فوری خطا به ادمین در تلگرام
  if (type === "ERROR") {
    try {
      const timeStr = new Date().toLocaleTimeString("fa-IR");
      let errAlert = details.isGoogleAi
        ? `🚨 <b>هشدار خطای بحرانی Google Gemini API:</b>\n\n`
        : `🚨 <b>گزارش خطای سیستم (لاگ اختصاصی ادمین):</b>\n\n`;

      errAlert += `⏱ زمان: <code>${timeStr}</code>\n` +
        `📌 رخداد: <b>${escapeHtml(logEntry.message)}</b>\n`;

      if (details.userId) {
        errAlert += `👤 شناسه کاربر: <code>${details.userId}</code>\n`;
      }
      if (details.videoId) {
        errAlert += `🎬 شناسه ویدیو: <code>${details.videoId}</code>\n`;
      }
      if (details.mode) {
        errAlert += `⚙️ حالت پردازش: <code>${details.mode}</code>\n`;
      }
      if (details.model) {
        errAlert += `🤖 مدل هوش مصنوعی: <code>${details.model}</code>\n`;
      }
      if (details.error) {
        errAlert += `❌ متن خطا:\n<pre>${escapeHtml(String(details.error).substring(0, 600))}</pre>`;
      }

      await sendMessage(ADMIN_ID, errAlert);
    } catch {}
  }
}

async function getSystemLogs(env) {
  try {
    const raw = await env.BOT_KV.get("system_logs");
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
}

// ─── تنظیمات حالت تایید عضویت (Whitelist) و عضوگیری (Registration) ──
async function isWhitelistEnabled(env) {
  const val = await env.BOT_KV.get("setting_whitelist_mode");
  return val !== "off"; // پیش‌فرض: روشن (نیاز به تایید دستی ادمین)
}

async function setWhitelistEnabled(env, enabled) {
  await env.BOT_KV.put("setting_whitelist_mode", enabled ? "on" : "off");
}

async function isRegistrationOpen(env) {
  const val = await env.BOT_KV.get("setting_registration_mode");
  return val !== "closed"; // پیش‌فرض: باز (پذیرش کاربران جدید فعال است)
}

async function setRegistrationOpen(env, open) {
  await env.BOT_KV.put("setting_registration_mode", open ? "open" : "closed");
}

// ─── همگام‌سازی بیوگرافی و منوی دستورات ربات در تلگرام ──────────
async function syncBotProfile() {
  try {
    const result406 = await tgCall("setMyDescription", {
      description:
        "🎬 به ربات تحلیلگر هوشمند ویدیوهای یوتیوب خوش آمدید!\n\n" +
        "با این ربات بدون نیاز به دانلود یا تماشای کامل ویدیوهای طولانی، در چند ثانیه به محتوا، چکیده، شرح صحنه‌به‌صحنه با تایم‌استمپ دقیق کلیک‌پذیر و نکات کلیدی هر ویدیو به زبان فارسی دسترسی پیدا کنید.\n\n" +
        "برای شروع، کافیست دکمه Start را لمس کنید.",
    });

    const result413 = await tgCall("setMyShortDescription", {
      short_description:
        "🎬 تحلیل، خلاصه‌سازی و شرح صحنه‌به‌صحنه ویدیوهای یوتیوب به زبان فارسی با هوش مصنوعی Google Gemini",
    });

    const result418 = await tgCall("setMyCommands", {
      commands: [
        { command: "start", description: "شروع به کار و منوی اصلی" },
        { command: "help", description: "راهنمای استفاده و معرفی حالات تحلیل" },
        { command: "status", description: "مشاهده وضعیت حساب و تعداد تحلیل‌ها" },
        { command: "support", description: "ارتباط با پشتیبانی و ارسال پیام به ادمین" },
        { command: "admin", description: "ورود به پنل مدیریت (مخصوص ادمین)" },
      ],
    });
    return result406.ok && result413.ok && result418.ok;
  } catch {
    return false;
  }
}

// ─── مانیتورینگ سهمیه و مصرف روزانه کلیدها ───────────────────
function usageDay() {
  return new Date().toLocaleDateString("sv-SE", { timeZone: "America/Los_Angeles" });
}

async function recordKeyUsage(env, result) {
  const key = "usage_v2_" + usageDay() + "_" + result.keyIndex;
  try {
    const counts = JSON.parse(await env.BOT_KV.get(key) || "{}");
    const row = counts[result.model] ||= { successes: 0, tokens: 0 };
    row.successes++;
    row.tokens += result.usage?.totalTokenCount || 0;
    await env.BOT_KV.put(key, JSON.stringify(counts), { expirationTtl: 604800 });
  } catch { /* Analytics must not prevent delivery. */ }
}

async function getQuotaReport(env) {
  const day = usageDay();
  const prefs = await settings(env);
  const rows = ["📊 <b>مصرف ثبت‌شده ربات</b> · " + day + " (وقت اقیانوس آرام)",
    "مدل اصلی: " + models[prefs.primary], "تعداد کلیدها: " + GEMINI_KEYS.length];
  for (let i = 1; i <= Math.min(20, GEMINI_KEYS.length); i++) {
    const counts = JSON.parse(await env.BOT_KV.get("usage_v2_" + day + "_" + i) || "{}");
    rows.push("کلید " + i);
    for (const model of Object.values(models)) {
      if (counts[model]) rows.push(model + " · " + counts[model].successes + " پاسخ · " + counts[model].tokens + " توکن");
    }
    if (!Object.keys(counts).length) rows.push("بدون پردازش ثبت‌شده");
  }
  rows.push("آمار تقریبی تا ۲۰ کلید، فقط پاسخ‌های موفق بدون کش. سهمیه هر پروژه را در " +
    '<a href="https://aistudio.google.com/rate-limit">Google AI Studio</a> ببینید.');
  return rows.join("\n");
}

// ─── کش کردن تحلیل‌ها در KV برای صفر کردن مصرف توکن ─────────
async function getCachedAnalysis(env, videoId, mode) {
  if (!env || !env.BOT_KV) return null;
  try {
    const raw = await env.BOT_KV.get(`cache_${mode}_${videoId}`);
    if (raw) {
      const data = JSON.parse(raw);
      if (data && data.result) {
        // در صورتی که این پیام قبلاً ذخیره شده و شامل فرمول‌های لاتکس خام باشد،
        // آن را در لحظه اصلاح کرده و نسخه تمیز را به طور خودکار در KV ذخیره می‌کنیم
        if (hasLatexMath(data.result)) {
          data.result = cleanLatexMathInHtml(data.result);
          try {
            await env.BOT_KV.put(`cache_${mode}_${videoId}`, JSON.stringify(data), {
              expirationTtl: 2592000,
            });
          } catch {}
        }
      }
      return data;
    }
  } catch {}
  return null;
}

async function setCachedAnalysis(env, videoId, mode, data) {
  if (!env || !env.BOT_KV) return;
  try {
    // کش کردن نتایج به مدت ۳۰ روز (۲,۵۹۲,۰۰۰ ثانیه)
    await env.BOT_KV.put(`cache_${mode}_${videoId}`, JSON.stringify(data), {
      expirationTtl: 2592000,
    });
  } catch {}
}

// ─── Keyboards ───────────────────────────────────────────────
function mainUserKeyboard(isAdmin, donateLink = null) {
  const rows = [
    [
      { text: "📖 راهنمای استفاده", callback_data: "user_help" },
      { text: "📊 وضعیت حساب من", callback_data: "my_status" },
    ],
    [
      { text: "💬 پشتیبانی و ارتباط با ادمین", callback_data: "user_support" },
    ],
  ];

  if (donateLink) {
    rows.push([{ text: "☕️ حمایت مالی / دونیت", url: donateLink }]);
  }

  if (isAdmin) {
    rows.push([{ text: "⚙️ ورود به پنل مدیریت", callback_data: "admin_panel" }]);
  }
  return { inline_keyboard: rows };
}

async function adminPanel(env, chatId, msgId, flags = {}) {
  const [users, donate, blocked, total, today, prefs] = await Promise.all([
    getAllowedUsers(env), getDonateLink(env), getBlockedUsers(env),
    getTotalStarts(env), getTodayStarts(env), settings(env),
  ]);
  const text = [
    "⚙️ <b>مدیریت ربات</b>",
    "اعضا " + users.length + " · ربات را مسدود کرده‌اند " + blocked.length,
    "شروع امروز " + today + " · مجموع " + total,
    "مدل اصلی " + models[prefs.primary],
    "تحلیل " + (prefs.enabled ? "روشن" : "خاموش") + " · زیرنویس " + (prefs.subtitles ? "روشن" : "خاموش"),
    "دریافت پشتیبان زیرنویس " + (env.SUPADATA_API_KEY ? "فعال" : "تنظیم نشده"),
    "کلیدهای Gemini " + GEMINI_KEYS.length,
  ].join("\n");
  const extra = { reply_markup: await adminKeyboard(env, donate, { ...flags, users }) };
  return msgId ? editMessage(chatId, msgId, text, extra) : sendMessage(chatId, text, extra);
}

async function adminKeyboard(env, donateLink = null, flags = {}) {
  const wlOn = flags.wlOn ?? await isWhitelistEnabled(env);
  const regOpen = flags.regOpen ?? await isRegistrationOpen(env);
  const users = flags.users ?? await getAllowedUsers(env);

  const rows = [
    [{ text: "🎛 تنظیمات هوش مصنوعی و زیرنویس", callback_data: "admin_ai" }],
    [
      {
        text: wlOn ? "🛡 تایید عضویت: [روشن ✅]" : "🛡 تایید عضویت: [خاموش ❌]",
        callback_data: "admin_toggle_whitelist",
      },
      {
        text: regOpen ? "🚪 عضوگیری: [باز 🟢]" : "🚪 عضوگیری: [بسته 🔴]",
        callback_data: "admin_toggle_reg",
      },
    ],
    [
      { text: `👥 اعضا (${users.length} نفر)`, callback_data: "admin_list" },
      { text: "➕ افزودن", callback_data: "admin_add" },
      { text: "➖ حذف", callback_data: "admin_remove" },
    ],
    [
      { text: "📈 آمار مصرف کاربران", callback_data: "admin_stats" },
      { text: "📊 وضعیت کلیدهای جمنای", callback_data: "admin_quota" },
    ],
    [
      { text: "📢 ارسال پیام همگانی", callback_data: "admin_broadcast" },
      { text: "📋 لاگ‌های سیستم", callback_data: "admin_logs" },
    ],
    [
      {
        text: donateLink ? "☕️ لینک دونیت (فعال)" : "☕️ افزودن دونیت",
        callback_data: "admin_donate",
      },
      { text: "🔄 به‌روزرسانی بیو تلگرام", callback_data: "admin_sync_bot_profile" },
    ],
    [
      { text: "🧹 تبدیل فرمول‌های کش‌شده", callback_data: "admin_clean_cache" },
      { text: "🗑 حذف کل حافظه کش", callback_data: "admin_clear_cache" },
    ],
    [{ text: "🔙 بستن / منوی اصلی", callback_data: "main_menu" }],
  ];
  return { inline_keyboard: rows };
}

// ─── YouTube Helpers ─────────────────────────────────────────
async function videoCard(env, chatId, ytInfo) {
    await sendTyping(chatId);
    const prefs = await settings(env);
    if (!prefs.enabled && !prefs.subtitles) return sendMessage(chatId, "امکانات ویدیو موقتاً غیرفعال است.");
    const meta = await getYouTubeMeta(ytInfo.videoId) || { title: ytInfo.videoId };

    let card = `🎬 <b>ویدیو یوتیوب دریافت شد!</b>\n\n` +
      `<blockquote expandable>📌 <b>${escapeHtml(meta.title)}</b>\n`;
    if (meta.author) card += `👤 <i>${escapeHtml(meta.author)}</i>\n`;
    if (meta.duration > 0) card += `⏳ مدت زمان: <b>${formatDuration(meta.duration)}</b>\n`;
    card += `🔗 <a href="${ytInfo.url}">مشاهده مستقیم در یوتیوب</a></blockquote>\n\n`;

    card += "گزینه مورد نظر را انتخاب کن.";
    const rows = [];
    if (prefs.enabled) {
      rows.push(...[["quick","⚡ خلاصه سریع"],["full","🔍 تحلیل کامل"],["desc","⏱ شرح صحنه‌ها"]]
        .map(([mode,label]) => [{ text: label, callback_data: "act_" + mode + "_" + ytInfo.videoId }]));
    }
    if (prefs.subtitles) rows.push(subtitleRow(ytInfo.videoId));
    await sendMessage(chatId, card, {
      reply_markup: { inline_keyboard: rows },
    });
    return;
}

async function chooseVideo(env, chatId, items) {
  const first = items[0];
  if (items.length === 1 && first.videoId) return videoCard(env, chatId, first);
  const ids = items.filter(x => x.videoId).map(x => x.videoId);
  if (!ids.length) {
    const resolved = await publicVideos(first).catch(() => []);
    if (!resolved.length) return sendMessage(chatId, "از این صفحه ویدیوی عمومی قابل انتخاب پیدا نشد. لینک مستقیم ویدیو را بفرست.");
    if (first.clip || first.live) {
      if (first.clip) await sendMessage(chatId, "لینک کلیپ به ویدیوی اصلی باز شد. تحلیل مربوط به کل ویدیو است.");
      return videoCard(env, chatId, { videoId: resolved[0], url: canonical(resolved[0]) });
    }
    ids.push(...resolved);
  }
  const rows = ids.slice(0, 12).map((id,i) => [
    { text: "مشاهده " + (i+1), url: canonical(id) },
    { text: "انتخاب " + id, callback_data: "pick:" + id },
  ]);
  return sendMessage(chatId, "ویدیو را انتخاب کن (تا ۱۲ مورد از فهرست عمومی).", { reply_markup: { inline_keyboard: rows } });
}

async function getYouTubeMeta(videoId) {
  let title = "";
  let author = "";
  let thumbnail = "";
  let description = "";
  let duration = 0; // seconds

  // ۱. مرحله اول: دریافت متادیتا از طریق oEmbed رسمی یوتیوب
  try {
    const url = `https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=${videoId}&format=json`;
    const res = await fetch(url, { signal: AbortSignal.timeout(2500) });
    if (res.ok) {
      const data = await res.json();
      if (data && data.title) {
        title = (data.title || "").trim();
        author = (data.author_name || "").trim();
        thumbnail = (data.thumbnail_url || "").trim();
      }
    }
  } catch {}

  // ۲. مرحله دوم: دریافت مدت زمان، توضیحات و مشخصات تکمیلی از صفحه یوتیوب
  try {
    const pageUrl = `https://www.youtube.com/watch?v=${videoId}`;
    const res = await fetch(pageUrl, {
      headers: {
        "User-Agent": "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)",
        "Accept-Language": "en-US,en;q=0.9",
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      },
      signal: AbortSignal.timeout(3500),
    });

    if (res.ok) {
      const html = await res.text();

      const mLength = html.match(/"lengthSeconds":"(\d+)"/) || html.match(/itemprop="duration"\s+content="PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?"/i);
      if (mLength) {
        if (mLength[1] && !mLength[0].includes("itemprop")) {
          duration = parseInt(mLength[1], 10);
        } else {
          const h = parseInt(mLength[1] || "0", 10);
          const m = parseInt(mLength[2] || "0", 10);
          const s = parseInt(mLength[3] || "0", 10);
          duration = h * 3600 + m * 60 + s;
        }
      }

      if (!title) {
        const mTitle =
          html.match(/<meta\s+property=["']og:title["']\s+content=["']([^"']+)["']/i) ||
          html.match(/<meta\s+name=["']title["']\s+content=["']([^"']+)["']/i) ||
          html.match(/<title>([^<]+)<\/title>/i);
        if (mTitle) title = mTitle[1].replace(/ - YouTube$/i, "").trim();
      }

      const mDesc =
        html.match(/<meta\s+property=["']og:description["']\s+content=["']([^"']+)["']/i) ||
        html.match(/<meta\s+name=["']description["']\s+content=["']([^"']+)["']/i);
      if (mDesc) description = mDesc[1].trim();

      if (!author) {
        const mAuthor =
          html.match(/"ownerChannelName":"([^"]+)"/i) ||
          html.match(/"author":"([^"]+)"/i) ||
          html.match(/<link\s+itemprop=["']name["']\s+content=["']([^"']+)["']/i);
        if (mAuthor) author = mAuthor[1].trim();
      }

      if (!thumbnail) {
        const mThumb = html.match(/<meta\s+property=["']og:image["']\s+content=["']([^"']+)["']/i);
        if (mThumb) thumbnail = mThumb[1].trim();
      }
    }
  } catch {}

  const decodeEntities = (str) =>
    (str || "")
      .replace(/&amp;/g, "&")
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">");

  title = decodeEntities(title);
  author = decodeEntities(author);
  description = decodeEntities(description);

  if (title && title !== "YouTube" && !title.includes("404 Not Found")) {
    return {
      title,
      author,
      thumbnail,
      description,
      duration,
    };
  }

  return null;
}

// تبدیل ثانیه‌ها به فرمت خوانا (مثلاً 17:24 یا 1:05:30)
function formatDuration(sec) {
  if (!sec || isNaN(sec) || sec <= 0) return "";
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  }
  return `${m}:${String(s).padStart(2, "0")}`;
}


// تبدیل ثانیه‌ها و دقیقه‌ها به عدد ثانیه جهت ساخت لینک
function parseTimestampSeconds(str) {
  const parts = str.split(":").map(Number);
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return 0;
}

// لینک‌دار کردن هوشمند تمام تایم‌استمپ‌های ویدیو به ثانیه دقیق در یوتیوب
function linkTimestamps(text, videoId) {
  if (!videoId) return text;
  return text.replace(
    /\[(\d{1,2}:\d{2}(?::\d{2})?)(?:\s*\([^)]+\)|\s*[-–—]\s*(\d{1,2}:\d{2}(?::\d{2})?))?\]/g,
    (match, start, end) => {
      const s = parseTimestampSeconds(start);
      if (end) {
        return `<a href="https://youtu.be/${videoId}?t=${s}">[${start} - ${end}]</a>`;
      }
      return `<a href="https://youtu.be/${videoId}?t=${s}">[${start}]</a>`;
    }
  );
}

// ─── تبدیل و تمیزسازی فرمول‌های ریاضی و کدهای LaTeX به نمادهای یونیکد تلگرام ──
function extractBalancedBrace(str, startIndex) {
  if (str[startIndex] !== '{') return null;
  let depth = 0;
  for (let i = startIndex; i < str.length; i++) {
    if (str[i] === '{') depth++;
    else if (str[i] === '}') {
      depth--;
      if (depth === 0) return { content: str.substring(startIndex + 1, i), endIndex: i };
    }
  }
  return null;
}

function replaceFractions(s) {
  let idx = s.indexOf('\\frac');
  let safety = 0;
  while (idx !== -1 && safety++ < 40) {
    let cursor = idx + 5;
    while (cursor < s.length && /\s/.test(s[cursor])) cursor++;
    const num = extractBalancedBrace(s, cursor);
    if (!num) break;
    cursor = num.endIndex + 1;
    while (cursor < s.length && /\s/.test(s[cursor])) cursor++;
    const den = extractBalancedBrace(s, cursor);
    if (!den) break;
    let numStr = replaceFractions(num.content).trim();
    let denStr = replaceFractions(den.content).trim();
    const wrapPart = p => (/^[a-zA-Z0-9α-ωΑ-Ω]+$/.test(p) ? p : `(${p})`);
    const replacement = `${wrapPart(numStr)} / ${wrapPart(denStr)}`;
    s = s.substring(0, idx) + replacement + s.substring(den.endIndex + 1);
    idx = s.indexOf('\\frac');
  }
  return s;
}

function convertSuperscript(str) {
  const superMap = {
    "0": "⁰", "1": "¹", "2": "²", "3": "³", "4": "⁴", "5": "⁵",
    "6": "⁶", "7": "⁷", "8": "⁸", "9": "⁹", "+": "⁺", "-": "⁻",
    "=": "⁼", "(": "⁽", ")": "⁾", "n": "ⁿ", "i": "ⁱ", "x": "ˣ",
    "y": "ʸ", "a": "ᵃ", "b": "ᵇ", "c": "ᶜ", "d": "ᵈ", "e": "ᵉ",
    "f": "ᶠ", "g": "ᵍ", "h": "ʰ", "j": "ʲ", "k": "ᵏ", "l": "ˡ",
    "m": "ᵐ", "o": "ᵒ", "p": "ᵖ", "r": "ʳ", "s": "ˢ", "t": "ᵗ",
    "u": "ᵘ", "v": "ᵛ", "w": "ʷ", "z": "ᶻ"
  };
  return str.split("").map(c => superMap[c] || c).join("");
}

function convertSubscript(str) {
  const subMap = {
    "0": "₀", "1": "₁", "2": "₂", "3": "₃", "4": "₄", "5": "₅",
    "6": "₆", "7": "₇", "8": "₈", "9": "₉", "+": "₊", "-": "₋",
    "=": "₌", "(": "₍", ")": "₎", "a": "ₐ", "e": "ₑ", "h": "ₕ",
    "i": "ᵢ", "j": "ⱼ", "k": "ₖ", "l": "ₗ", "m": "ₘ", "n": "ₙ",
    "o": "ₒ", "p": "ₚ", "r": "ᵣ", "s": "ₛ", "t": "ₜ", "u": "ᵤ",
    "v": "ᵥ", "x": "ₓ"
  };
  return str.split("").map(c => subMap[c] || c).join("");
}

function latexToUnicode(tex) {
  if (!tex) return "";
  let s = tex;
  s = s.replace(/^\$\$|\$\$$|^\\\[|\\\]$|^\\\(|\\\)$|^\$|\$$/g, "").trim();

  // تبدیل کسرها با در نظر گرفتن براکت‌های تودرتو
  s = replaceFractions(s);

  // پاکسازی دستورات متنی
  s = s.replace(/\\(?:text|mathrm|mathbf|mathit|textbf|textit)\{([^}]+)\}/g, "$1");

  // حروف یونانی
  const greek = {
    alpha: "α", beta: "β", gamma: "γ", delta: "δ", epsilon: "ε",
    zeta: "ζ", eta: "η", theta: "θ", iota: "ι", kappa: "κ",
    lambda: "λ", mu: "μ", nu: "ν", xi: "ξ", pi: "π",
    rho: "ρ", sigma: "σ", tau: "τ", upsilon: "υ", phi: "φ",
    chi: "χ", psi: "ψ", omega: "ω",
    Gamma: "Γ", Delta: "Δ", Theta: "Θ", Lambda: "Λ",
    Xi: "Ξ", Pi: "Π", Sigma: "Σ", Upsilon: "Υ",
    Phi: "Φ", Psi: "Ψ", Omega: "Ω"
  };
  for (const [k, v] of Object.entries(greek)) {
    s = s.replace(new RegExp("\\\\" + k + "(?![a-zA-Z])", "g"), v);
  }

  // نمادهای ریاضی
  const syms = {
    times: "×", cdot: "·", div: "÷", pm: "±", mp: "∓",
    leq: "≤", le: "≤", geq: "≥", ge: "≥", neq: "≠", ne: "≠",
    approx: "≈", equiv: "≡", infty: "∞", propto: "∝",
    forall: "∀", exists: "∃", in: "∈", notin: "∉",
    subset: "⊂", subseteq: "⊆", cup: "∪", cap: "∩",
    rightarrow: "→", to: "→", leftarrow: "←",
    Rightarrow: "⇒", Leftarrow: "⇐", Leftrightarrow: "⇔", iff: "⇔",
    partial: "∂", nabla: "∇", sum: "∑", prod: "∏", int: "∫",
    oint: "∮", degree: "°", circ: "°"
  };
  for (const [k, v] of Object.entries(syms)) {
    s = s.replace(new RegExp("\\\\" + k + "(?![a-zA-Z])", "g"), v);
  }

  // رادیکال‌ها
  s = s.replace(/\\sqrt\[([^\]]+)\]\{([^}]+)\}/g, "($1)√($2)");
  s = s.replace(/\\sqrt\{([^}]+)\}/g, "√($1)");

  // توان‌ها
  s = s.replace(/\^\{([^{}]+)\}/g, (_, p) => {
    p = p.replace(/\^([0-9a-zA-Z+-])/g, (__, c) => convertSuperscript(c));
    return convertSuperscript(p);
  });
  s = s.replace(/\^([0-9a-zA-Z+-])/g, (_, c) => convertSuperscript(c));

  // اندیس‌ها
  s = s.replace(/_\{([^{}]+)\}/g, (_, p) => convertSubscript(p));
  s = s.replace(/_([0-9a-zA-Z+-])/g, (_, c) => convertSubscript(c));

  // پاکسازی براکت‌ها و بک‌اسلش‌های باقی‌مانده
  s = s.replace(/[{}\\]/g, " ");
  s = s.replace(/\s{2,}/g, " ").trim();
  return s;
}

// کاراکتر کنترلی جهت‌بندی چپ به راست (Left-to-Right Mark) برای حفظ ساختار فرمول‌ها در متن فارسی
const LRM = "‎";

function cleanLatexMath(text) {
  if (!text) return "";
  let res = text;

  // 1. بلوک‌های ریاضی دیسپلی داخل کوت مارک‌داون با جهت‌بندی چپ‌چین LTR
  res = res.replace(/\\begin\{(?:equation|align|gather)\*?\}([\s\S]+?)\\end\{(?:equation|align|gather)\*?\}/g, (_, math) => {
    return `\n> \`${LRM}${latexToUnicode(math)}${LRM}\`\n`;
  });
  res = res.replace(/\$\$([\s\S]+?)\$\$/g, (_, math) => {
    return `\n> \`${LRM}${latexToUnicode(math)}${LRM}\`\n`;
  });
  res = res.replace(/\\\[([\s\S]+?)\\\]/g, (_, math) => {
    return `\n> \`${LRM}${latexToUnicode(math)}${LRM}\`\n`;
  });

  // 2. فرمول‌های درون‌خطی با ایزولاسیون جهت‌بندی LRM برای جلوگیری از برعکس شدن پرانتزها در متن فارسی
  res = res.replace(/\\\(([\s\S]+?)\\\)/g, (_, math) => {
    return `${LRM}\`${LRM}${latexToUnicode(math)}${LRM}\`${LRM}`;
  });
  res = res.replace(/\$([^\$\n]+?)\$/g, (match, math) => {
    if (/[؀-ۿ]/.test(math)) {
      return match;
    }
    return `${LRM}\`${LRM}${latexToUnicode(math)}${LRM}\`${LRM}`;
  });

  // 3. در صورت وجود دستورات لاتکس رهاشده بدون دالر
  if (/\\(?:frac|sqrt|alpha|beta|gamma|delta|theta|lambda|pi|sigma|omega|times|pm|approx|int|sum)\b/.test(res)) {
    res = res.replace(/\\(?:frac|sqrt|alpha|beta|gamma|delta|theta|lambda|pi|sigma|omega|times|pm|approx|int|sum)[^$\n]*/g, m => {
      return `${LRM}\`${LRM}${latexToUnicode(m)}${LRM}\`${LRM}`;
    });
  }

  return res;
}

// بررسی وجود کدهای لاتکس در متن
function hasLatexMath(text) {
  if (!text) return false;
  return /\$\$|\\\[|\\\(|\$[^\$\n]+?\$|\\begin\{(?:equation|align|gather)\}|\\(?:frac|sqrt|alpha|beta|gamma|delta|theta|lambda|pi|sigma|omega|times|pm|approx|int|sum)\b/.test(text);
}

// پاکسازی و تبدیل کدهای لاتکس در متونی که از قبل در دیتابیس یا کش به فرمت HTML ذخیره شده‌اند
function cleanLatexMathInHtml(html) {
  if (!html) return "";
  let res = html;

  // اگر فرمول از قبل داخل تگ <code> یا `...` بوده، محتوای درون آن را به یونیکد تبدیل می‌کنیم
  res = res.replace(/<code>([^<]*?(?:\\|\$)[^<]*?)<\/code>/g, (_, inner) => {
    return `${LRM}<code>${LRM}` + escapeHtml(latexToUnicode(inner)) + `${LRM}</code>${LRM}`;
  });
  res = res.replace(/`([^`]*?(?:\\|\$)[^`]*?)`/g, (_, inner) => {
    return `${LRM}<code>${LRM}` + escapeHtml(latexToUnicode(inner)) + `${LRM}</code>${LRM}`;
  });

  // 1. بلوک‌های ریاضی دیسپلی داخل کوت تلگرام با چپ‌چین LTR
  res = res.replace(/\\begin\{(?:equation|align|gather)\*?\}([\s\S]+?)\\end\{(?:equation|align|gather)\*?\}/g, (_, math) => {
    return `\n<blockquote>${LRM}<code>${LRM}` + escapeHtml(latexToUnicode(math)) + `${LRM}</code></blockquote>\n`;
  });
  res = res.replace(/\$\$([\s\S]+?)\$\$/g, (_, math) => {
    return `\n<blockquote>${LRM}<code>${LRM}` + escapeHtml(latexToUnicode(math)) + `${LRM}</code></blockquote>\n`;
  });
  res = res.replace(/\\\[([\s\S]+?)\\\]/g, (_, math) => {
    return `\n<blockquote>${LRM}<code>${LRM}` + escapeHtml(latexToUnicode(math)) + `${LRM}</code></blockquote>\n`;
  });

  // 2. فرمول‌های درون‌خطی با ایزولاسیون LRM
  res = res.replace(/\\\(([\s\S]+?)\\\)/g, (_, math) => {
    return `${LRM}<code>${LRM}` + escapeHtml(latexToUnicode(math)) + `${LRM}</code>${LRM}`;
  });
  res = res.replace(/\$([^\$\n]+?)\$/g, (match, math) => {
    if (/[؀-ۿ]/.test(math)) {
      return match;
    }
    return `${LRM}<code>${LRM}` + escapeHtml(latexToUnicode(math)) + `${LRM}</code>${LRM}`;
  });

  // 3. در صورت وجود دستورات لاتکس رهاشده بدون دالر
  if (/\\(?:frac|sqrt|alpha|beta|gamma|delta|theta|lambda|pi|sigma|omega|times|pm|approx|int|sum)\b/.test(res)) {
    res = res.replace(/\\(?:frac|sqrt|alpha|beta|gamma|delta|theta|lambda|pi|sigma|omega|times|pm|approx|int|sum)[^$\n<]*/g, m => {
      return `${LRM}<code>${LRM}` + escapeHtml(latexToUnicode(m)) + `${LRM}</code>${LRM}`;
    });
  }

  // حذف تگ‌های تودرتو احتمالی <code><code>
  res = res.replace(/<code>\s*<code>/g, "<code>").replace(/<\/code>\s*<\/code>/g, "</code>");

  return res;
}

// ─── فرمت‌بندی پیشرفته و تمیز به سبک تلگرام پریمیوم ──────────
function formatTelegramHtml(rawText, videoId = null) {
  if (!rawText) return "";

  // تبدیل کدهای خام لاتکس (LaTeX) به ساختار تمیز یونیکد سازگار با تلگرام
  rawText = cleanLatexMath(rawText);

  let lines = rawText.split("\n");
  let formattedLines = [];

  for (let rawLine of lines) {
    let line = rawLine.trim();

    // حذف خط‌های جداکننده افقی مارک‌داون (مثل --- یا *** یا ___ )
    if (/^[-*_]{2,}$/.test(line)) {
      continue;
    }

    // تبدیل هدرهای مارک‌داون (### یا ## یا #)
    if (/^#{1,6}\s*(.+)$/.test(line)) {
      const match = line.match(/^#{1,6}\s*(.+)$/);
      let heading = match[1].replace(/\*\*/g, "").replace(/\*/g, "").trim();
      formattedLines.push(`\n<b>${escapeHtml(heading)}</b>`);
      continue;
    }

    // تبدیل بالت‌پوینت‌های مارک‌داون (مانند: * یا - یا + با هر تعداد فاصله)
    if (/^[*•\-+]\s*(.+)$/.test(line)) {
      const match = line.match(/^[*•\-+]\s*(.+)$/);
      let content = match[1].trim();
      content = convertInlineMarkdown(content);
      formattedLines.push(`▫️ ${content}`);
      continue;
    }

    // شماره‌گذاری‌ها (مثلاً 1. یا ۱.)
    if (/^(\d+|[۰-۹]+)[.\-)]\s*(.+)$/.test(line)) {
      const match = line.match(/^(\d+|[۰-۹]+)[.\-)]\s*(.+)$/);
      let num = match[1];
      let content = convertInlineMarkdown(match[2].trim());
      formattedLines.push(`<b>${num}.</b> ${content}`);
      continue;
    }

    // خط خالی
    if (!line) {
      formattedLines.push("");
      continue;
    }

    // خط معمولی
    formattedLines.push(convertInlineMarkdown(line));
  }

  let text = formattedLines.join("\n").replace(/\n{3,}/g, "\n\n").trim();

  // قرار دادن بخش استدلال (Chain of Thought) در کادر شیک و تاشو blockquote expandable تلگرام
  text = text.replace(
    /(🧠[^\n]+Chain of Thought[^\n]*\n)([\s\S]*?)(?=\n\n[🎯📝🔍👥💡]|\n\n<b>|$)/i,
    (match, header, body) => `<blockquote expandable>${header.trim()}\n${body.trim()}</blockquote>\n\n`
  );

  // تبدیل نقل‌قول‌های مارک‌داون (> متن) به تگ مدرن <blockquote> تلگرام (با تنظیم خودکار جهت‌چینی چپ به راست برای فرمول‌ها)
  text = text.replace(/(?:^|\n)&gt;\s*(.+)/g, (_, body) => {
    const isFormulaOrLtr = /<code>|[‎a-zA-Z=±×÷√∑∫]/.test(body);
    return `\n<blockquote>${isFormulaOrLtr ? LRM : ""}${body}</blockquote>`;
  });

  // کلیک‌پذیر کردن تایم‌استمپ‌ها به ثانیه مورد نظر در یوتیوب
  if (videoId) {
    text = linkTimestamps(text, videoId);
  }

  return text.replace(/\n{3,}/g, "\n\n").trim();
}

// فرار دادن کاراکترهای خاص HTML برای جلوگیری از خطای تلگرام
function escapeHtml(text) {
  if (!text) return "";
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

// تبدیل کلمات بولد، ایتالیک و کد
function convertInlineMarkdown(text) {
  let safe = escapeHtml(text);

  // تبدیل **متن** به <b>متن</b>
  safe = safe.replace(/\*\*(.+?)\*\*/g, "<b>$1</b>");

  // تبدیل __متن__ به <u>متن</u> (زیرخط دار)
  safe = safe.replace(/__(.+?)__/g, "<u>$1</u>");

  // تبدیل *متن* یا _متن_ به <i>متن</i>
  safe = safe.replace(/(?<!\*)\*([^*]+?)\*(?!\*)/g, "<i>$1</i>");
  safe = safe.replace(/(?<!_)_([^_]+?)_(?!_)/g, "<i>$1</i>");

  // تبدیل `کد` به <code>کد</code>
  safe = safe.replace(/`([^`]+)`/g, "<code>$1</code>");

  // پاک کردن ستاره‌های جا مانده و سرگردان
  safe = safe.replace(/\*/g, "");

  return safe;
}

// تقسیم هوشمند متن‌های طولانی تلگرام بدون تکه‌تکه شدن کلمات یا پاراگراف‌ها
function splitTextChunks(text, maxLen = 3900) {
  if (!text || text.length <= maxLen) return [text || ""];
  const chunks = [];
  let remaining = text;
  while (remaining.length > maxLen) {
    let splitIdx = remaining.lastIndexOf("\n\n", maxLen);
    if (splitIdx === -1 || splitIdx < maxLen * 0.4) {
      splitIdx = remaining.lastIndexOf("\n", maxLen);
    }
    if (splitIdx === -1 || splitIdx < maxLen * 0.4) {
      splitIdx = remaining.lastIndexOf(". ", maxLen);
      if (splitIdx !== -1) splitIdx += 1;
    }
    if (splitIdx === -1 || splitIdx < maxLen * 0.4) {
      splitIdx = maxLen;
    }
    chunks.push(remaining.substring(0, splitIdx).trim());
    remaining = remaining.substring(splitIdx).trim();
  }
  if (remaining.length > 0) {
    chunks.push(remaining);
  }
  return chunks;
}

// ─── تحلیل ویدیو یوتیوب (سه حالت: خلاصه سریع، تحلیل جامع، شرح ویدیو) ──
async function analyzeYouTube(videoId, ytUrl, mode, env, deadline) {
  const prefs = await settings(env);
  if (!prefs.enabled) throw Error("تحلیل غیرفعال است");
  const cacheMode = ["v3", prefs.primary, Number(prefs.fallback), mode].join("_");
  const cached = await getCachedAnalysis(env, videoId, cacheMode);
  if (cached?.result) return { ...cached, fromCache: true };

  const meta = await getYouTubeMeta(videoId) || { title: videoId };
  const response = await analyzeVideo(GEMINI_KEYS, prefs, ytUrl, mode, deadline);
  const data = {
    result: formatTelegramHtml(response.text, videoId),
    meta, modelName: response.model,
  };
  await recordKeyUsage(env, response);
  if (response.model === models[prefs.primary]) await setCachedAnalysis(env, videoId, cacheMode, data);
  return { ...data, fromCache: false };
}

// ─── Help Text ───────────────────────────────────────────────
function getHelpText(isAdmin) {
  let text =
    `📖 <b>راهنمای جامع استفاده از ربات تحلیلگر یوتیوب</b>\n\n` +
    `این ربات با بهره‌گیری از هوش مصنوعی چندوجهی Google Gemini ویدیوهای یوتیوب را به طور هوشمند تحلیل و پردازش می‌کند.\n\n` +
    `⚡️ <b>معرفی حالات سه‌گانه تحلیل:</b>\n\n` +
    `۱️⃣ <b>خلاصه کوتاه و سریع (Quick):</b>\n` +
    `در عرض چند ثانیه به شما می‌گوید این محتوا کلاً چیه، توش چیا میگه و لب کلامش چیه (ایده‌آل برای تصمیم‌گیری سریع جهت تماشا یا عدم تماشا).\n\n` +
    `۲️⃣ <b>تحلیل کامل و جامع (Full):</b>\n` +
    "مرور موضوعات مهم، شواهد و جمع‌بندی بر اساس صدا و تصویر ویدیو.\n\n" +
    `۳️⃣ <b>شرح صحنه‌به‌صحنه (Description):</b>\n` +
    `روایت داستانی و اتفاقات ویدیو در طول کل تایم‌لاین با تایم‌استمپ‌های دقیق کلیک‌پذیر [MM:SS] که با لمس هر کدام، مستقیماً به همان ثانیه ویدیو در یوتیوب منتقل می‌شوید.\n\n` +
    "📥 برای دریافت زیرنویس خود یوتیوب، زبان و قالب SRT یا TXT را انتخاب کنید. دسترسی به زیرنویس به یوتیوب بستگی دارد.\n\n" +
    `🔹 <b>نمونه لینک‌های مجاز:</b>\n` +
    `• <code>https://youtube.com/watch?v=...</code>\n` +
    `• <code>https://youtu.be/...</code>\n` +
    `• <code>https://youtube.com/shorts/...</code>\n\n` +
    `💬 در صورت وجود هرگونه سوال، پیشنهاد یا گزارش مشکل، می‌توانید از دکمه «پشتیبانی و ارتباط با ادمین» استفاده کنید.`;

  if (isAdmin) {
    text += `\n\n👑 <b>دستورات اختصاصی مدیریت:</b>\n` +
      `• <code>/admin</code> - ورود به پنل مدیریت\n` +
      `• <code>/status</code> - آمار لحظه‌ای اعضا و کلیدها\n` +
      `• <code>/logs</code> - لاگ‌های خطایابی و سیستمی\n` +
      `• <code>/broadcast</code> - ارسال پیام همگانی\n` +
      `• <code>/cleancache</code> - پاکسازی و تبدیل فرمول‌های ذخیره‌شده قبلی\n` +
      `• <code>/clearcache</code> - پاکسازی کامل حافظه کش تحلیل‌ها`;
  }
  return text;
}

// ─── نمایش کارت اطلاعات و مدیریت کاربر (اختصاصی ادمین) ───────────
async function sendUserCard(chatId, targetId, env, editMsgId = null, fromPage = 1) {
  const stats = await getOrFetchUserInfo(env, targetId);
  const users = await getAllowedUsers(env);
  const isMem = users.includes(targetId);
  const blockedUsers = await getBlockedUsers(env);
  const isBlocked = blockedUsers.includes(targetId);

  const nameDisplay = escapeHtml(stats.name && stats.name !== "بدون سابقه" && stats.name !== "نامشخص" ? stats.name : "کاربر تلگرام");
  const usernameStr = stats.username ? `@${escapeHtml(stats.username)}` : "ندارد (حساب شخصی بدون یوزرنیم)";
  let statusStr = targetId === ADMIN_ID ? "👑 ادمین اصلی" : isMem ? "✅ عضو مجاز" : "❌ نامجاز / لغو دسترسی";
  if (isBlocked) {
    statusStr += " | 🚫 ربات را مسدود (بلاک) کرده";
  }
  const lastUsedStr = stats.lastUsed ? new Date(stats.lastUsed).toLocaleString("fa-IR") : "هنوز ثبت نشده";
  const firstSeenStr = stats.firstSeen ? new Date(stats.firstSeen).toLocaleDateString("fa-IR") : "نامشخص";

  let bioStr = "";
  if (stats.bio) {
    bioStr = `▫️ بیوگرافی تلگرام: <i>${escapeHtml(stats.bio)}</i>\n`;
  }

  const cardText =
    `👤 <b>کارت اطلاعات و مدیریت کاربر:</b>\n\n` +
    `▫️ نام تلگرام: <a href="tg://user?id=${targetId}"><b>${nameDisplay}</b></a>\n` +
    `▫️ یوزرنیم: <b>${usernameStr}</b>\n` +
    `▫️ شناسه عددی (ID): <code>${targetId}</code>\n` +
    `▫️ وضعیت دسترسی: <b>${statusStr}</b>\n` +
    `▫️ دفعات استارت ربات: <b>${stats.startCount || 0}</b> بار\n` +
    `▫️ تعداد کل تحلیل‌ها: <b>${stats.totalCount || 0}</b> بار\n` +
    `▫️ تاریخ اولین عضویت: <b>${firstSeenStr}</b>\n` +
    `▫️ آخرین فعالیت: <b>${lastUsedStr}</b>\n` +
    bioStr +
    `\n<i>💡 حتی اگر این کاربر یوزرنیم نداشته باشد یا پی‌وی او بسته باشد، با زدن دکمه «ارسال پیام مستقیم» ربات فوراً پیام شما را در چت ربات به او تحویل می‌دهد.</i>`;

  const buttons = [
    [{ text: "💬 ارسال پیام مستقیم به این کاربر", callback_data: `admin_reply_${targetId}` }],
  ];

  if (targetId !== ADMIN_ID) {
    if (isMem) {
      buttons.push([{ text: "➖ قطع دسترسی و حذف از ربات", callback_data: `rem_${targetId}` }]);
    } else {
      buttons.push([{ text: "➕ تایید و دادن مجدد دسترسی", callback_data: `approve_${targetId}` }]);
    }
  }

  buttons.push([
    { text: `👥 بازگشت به لیست اعضا (صفحه ${fromPage})`, callback_data: `admin_list_page_${fromPage}` },
    { text: "⚙️ پنل ادمین", callback_data: "admin_panel" },
  ]);

  if (editMsgId) {
    await editMessage(chatId, editMsgId, cardText, { reply_markup: { inline_keyboard: buttons } });
  } else {
    await sendMessage(chatId, cardText, { reply_markup: { inline_keyboard: buttons } });
  }
}

// ─── Broadcast Job Engine (Batched & Throttled) ───────────────
// اندازه هر دسته برای جلوگیری از خطای سقف ۵۰ زیردرخواست (Subrequests) در پلن رایگان کلودفلر
const BCAST_BATCH_SIZE = 25;

// پردازشگر دسته‌ای پیام همگانی با زمان‌بندی و حفظ ۵۰٪ پهنای باند برای کاربران فعال
async function processBroadcastJob(env, fromCron = false) {
  setupConfig(env);
  const rawJob = await env.BOT_KV.get("broadcast_job");
  if (!rawJob) return;

  let job;
  try {
    job = JSON.parse(rawJob);
  } catch {
    await env.BOT_KV.delete("broadcast_job");
    return;
  }

  if (job.status !== "running" || job.retryAt > Date.now()) return;
  delete job.retryAt;

  const now = Date.now();
  // جلوگیری از اجرای موازی/تکراری در صورتی که پردازشی کمتر از ۴۵ ثانیه پیش شروع شده باشد
  if (job.processingSince && now - job.processingSince < 45000) {
    return;
  }

  job.processingSince = now;
  await env.BOT_KV.put("broadcast_job", JSON.stringify(job), { expirationTtl: 3600 });

  const batch = job.recipients.slice(job.currentIndex, job.currentIndex + BCAST_BATCH_SIZE);
  if (batch.length === 0) {
    job.currentIndex = job.totalRecipients;
  }

  for (const targetId of batch) {
    if (Date.now() - now > 19000) break;
    let sent = false;
    let attempts = 0;

    while (!sent && attempts < 2) {
      attempts++;
      try {
        const res = await sendMessage(
          targetId,
          `📢 <b>پیام از طرف مدیریت:</b>\n\n${job.text}`
        );

        if (res && res.ok) {
          job.successCount++;
          sent = true;
        } else if (res && res.error_code === 429) {
          const retryAfter = (res.parameters?.retry_after || 2) * 1000 + 500;
          if (attempts < 2 && Date.now() + retryAfter - now < 19000) {
            await new Promise((r) => setTimeout(r, retryAfter));
          } else {
            job.retryAt = Date.now() + retryAfter;
            break;
          }
        } else if (
          res &&
          (res.error_code === 403 ||
            (res.description &&
              (res.description.includes("blocked") ||
                res.description.includes("deactivated") ||
                res.description.includes("chat not found"))))
        ) {
          job.blockedCount++;
          await markUserBlocked(env, targetId, true);
          sent = true;
        } else {
          job.otherFailCount++;
          sent = true;
        }
      } catch {
        job.otherFailCount++;
        sent = true;
      }
    }

    if (job.retryAt) break;
    if (!sent) job.otherFailCount++;
    job.currentIndex++;

    await new Promise((r) => setTimeout(r, 67));
  }
  if (Date.now() - now < 1100) await new Promise(resolve => setTimeout(resolve, 1100 - (Date.now() - now)));
  const latest = await env.BOT_KV.get("broadcast_job");
  if (!latest || JSON.parse(latest).startTime !== job.startTime) return;
  delete job.processingSince;


  if (job.currentIndex >= job.totalRecipients) {
    // اتمام ارسال پیام همگانی
    await env.BOT_KV.delete("broadcast_job");
    const durationSec = ((Date.now() - job.startTime) / 1000).toFixed(1);
    const successPercent = job.totalRecipients > 0 ? Math.round((job.successCount / job.totalRecipients) * 100) : 0;

    await addSystemLog(
      env,
      "INFO",
      `ارسال پیام همگانی به پایان رسید (${job.successCount} موفق، ${job.blockedCount} بلاک، ${job.otherFailCount} ناموفق در ${durationSec} ثانیه)`,
      {
        successCount: job.successCount,
        blockedCount: job.blockedCount,
        otherFailCount: job.otherFailCount,
        totalRecipients: job.totalRecipients,
        durationSec,
      }
    );

    const donateLink = await getDonateLink(env);
    const finalReport =
      `📢 <b>گزارش نهایی ارسال پیام همگانی:</b>\n\n` +
      `• 👥 کل مخاطبان هدف: <b>${job.totalRecipients}</b> نفر\n` +
      `• ✅ تحویل موفق: <b>${job.successCount}</b> نفر (<b>${successPercent}٪</b>)\n` +
      `• 🚫 ربات را مسدود کرده‌اند (بلاک): <b>${job.blockedCount}</b> نفر\n` +
      `• ❌ ناموفق / سایر خطاها: <b>${job.otherFailCount}</b> نفر\n` +
      `• ⏱ زمان کل ارسال: <b>${durationSec}</b> ثانیه\n\n` +
      `ارسال دسته‌ای پایان یافت.`;

    try {
      await editMessage(job.adminChatId, job.progressMsgId, finalReport, {
        reply_markup: await adminKeyboard(env, donateLink),
      });
    } catch {
      await sendMessage(job.adminChatId, finalReport, {
        reply_markup: await adminKeyboard(env, donateLink),
      });
    }
  } else {
    // بروزرسانی پیشرفت و ذخیره کار در KV برای پردازش دسته بعد توسط کران یا کلیک ادمین
    await env.BOT_KV.put("broadcast_job", JSON.stringify(job), { expirationTtl: 3600 });

    const percent = Math.round((job.currentIndex / job.totalRecipients) * 100);
    const filled = Math.min(10, Math.floor(percent / 10));
    const progressBar = "█".repeat(filled) + "░".repeat(10 - filled);
    const remaining = job.totalRecipients - job.currentIndex;
    const nextBatchSize = Math.min(BCAST_BATCH_SIZE, remaining);

    const progressText =
      `⏳ <b>در حال ارسال پیام همگانی (دسته‌ای)...</b>\n\n` +
      `📊 <b>پیشرفت ارسال:</b>\n` +
      `[${progressBar}] <b>${percent}٪</b> (${job.currentIndex} از ${job.totalRecipients})\n\n` +
      `• ✅ دریافت موفق: <b>${job.successCount}</b> نفر\n` +
      `• 🚫 مسدود کرده (بلاک): <b>${job.blockedCount}</b> نفر\n` +
      `• ❌ سایر خطاها: <b>${job.otherFailCount}</b> نفر\n` +
      `• 📦 باقیمانده در صف: <b>${remaining}</b> نفر\n\n` +
      `⚡️ <i>پیام‌ها به صورت دسته‌ای ارسال می‌شوند.</i>\n\n` +
      `⏱ <i>دسته بعدی خودکار ظرف ۱ دقیقه دیگر ارسال خواهد شد، یا می‌توانید همین حالا روی دکمه زیر برای ارسال فوری کلیک کنید:</i>`;

    const buttons = [
      [{ text: `⚡️ ارسال فوری دسته بعد (${nextBatchSize} نفر دیگر)`, callback_data: "bcast_next_batch" }],
      [{ text: "❌ لغو ادامه ارسال همگانی", callback_data: "bcast_cancel_job" }],
    ];

    try {
      await editMessage(job.adminChatId, job.progressMsgId, progressText, {
        reply_markup: { inline_keyboard: buttons },
      });
    } catch {}
  }
}


const subtitleRow = id => [{ text: "📥 دانلود زیرنویس یوتیوب", callback_data: "subs:" + id }];

async function showAI(env, chat, msg, prefs) {
  const buttons = Object.entries(models).map(([name, id]) => [{
    text: (prefs.primary === name ? "✅ " : "") + id, callback_data: "ai:primary:" + name,
  }]);
  for (const [key, label] of Object.entries({
    enabled: "تحلیل ویدیو", fallback: "مدل پشتیبان", subtitles: "دانلود زیرنویس",
  })) buttons.push([{
    text: label + (prefs[key] ? " · روشن 🟢" : " · خاموش 🔴"),
    callback_data: "ai:" + key + (prefs[key] ? ":off" : ":on"),
  }]);
  buttons.push([{ text: "🎬 تست مستقیم ویدیو با مدل اصلی", callback_data: "admin_video_test" }],
    [{ text: "📊 مصرف و آزمایش کلیدها", callback_data: "admin_quota" }],
    [{ text: "بازگشت", callback_data: "admin_panel" }]);
  return editMessage(chat, msg, "🎛 <b>مدل اصلی و امکانات</b>\n\n" +
    "خلاصه با پردازش کم، تحلیل کامل با پردازش متوسط و شرح صحنه‌ها با پردازش زیاد انجام می‌شود. " +
    "مدل پشتیبان هم ویدیو را دریافت می‌کند و ممکن است هزینه متفاوتی داشته باشد.",
    { reply_markup: { inline_keyboard: buttons } });
}

function confirmAction(action) {
  return { reply_markup: { inline_keyboard: [[
    { text: "بله، حذف کن", callback_data: "confirm_" + action },
    { text: "انصراف", callback_data: "admin_panel" },
  ]] } };
}

async function cacheBatch(env, chat, msg, action, cursor) {
  const list = await env.BOT_KV.list({ prefix: "cache_", limit: 15, cursor });
  let changed = 0;
  for (const {name} of list.keys) {
    if (action === "clear") {
      await env.BOT_KV.delete(name);
      changed++;
    } else {
      const raw = await env.BOT_KV.get(name);
      if (!raw) continue;
      let item;
      try { item = JSON.parse(raw); } catch { continue; }
      if (item.result && hasLatexMath(item.result)) {
        item.result = cleanLatexMathInHtml(item.result);
        await env.BOT_KV.put(name, JSON.stringify(item), { expirationTtl: 2592000 });
        changed++;
      }
    }
  }
  const rows = [[{ text: "بازگشت", callback_data: "admin_panel" }]];
  if (list.cursor && !list.list_complete) {
    const token = crypto.randomUUID();
    await env.BOT_KV.put("cursor_" + token, list.cursor, { expirationTtl: 600 });
    rows.unshift([{ text: "ادامه عملیات", callback_data: "cache:" + action + ":" + token }]);
  }
  return editMessage(chat, msg, (action === "clear" ? "حذف کش" : "تبدیل فرمول") +
    " · بررسی " + list.keys.length + " مورد · تغییر " + changed + " مورد" +
    (rows.length === 1 ? "\nپایان عملیات" : "\nبرای پردازش بخش بعدی ادامه را بزنید."),
    { reply_markup: { inline_keyboard: rows } });
}

async function handleUpdate(update, env) {
  setupConfig(env);
  const deadline = Date.now() + 23000;
  if (update.callback_query) {
    const cb = update.callback_query;
    const userId = cb.from.id;
    if (!cb.message?.chat || !cb.from) return;
    const chatId = cb.message.chat.id;
    const msgId = cb.message.message_id;
    const data = cb.data;
    if (typeof data !== "string") return;
    if (userId === ADMIN_ID && chatId !== ADMIN_ID)
      return answerCallback(cb.id, "از گفت‌وگوی خصوصی ربات استفاده کنید.", true);
    if (await revoked(env, userId)) return answerCallback(cb.id, "دسترسی شما لغو شده است.", true);
    if (["admin_panel", "main_menu", "admin_list", "admin_donate"].includes(data)) {
      const state = await env.BOT_KV.get("state_" + userId);
      if (state) await env.BOT_KV.delete("state_" + userId);
    }
    if (/^(subs|subfile):/.test(data)) {
      if (!(await isAllowed(env, userId))) return answerCallback(cb.id, "اجازه دسترسی ندارید.", true);
      if (!(await settings(env)).subtitles) return answerCallback(cb.id, "دریافت زیرنویس غیرفعال است.", true);
      await answerCallback(cb.id, "در حال بررسی زیرنویس یوتیوب…");
      try { await captions(data, chatId, sendMessage, sendDocument, env.SUPADATA_API_KEY); }
      catch (err) {
        const message = /^[\u0600-\u06ff]/.test(err.message) ? err.message : "دریافت زیرنویس از یوتیوب ممکن نشد.";
        await sendMessage(chatId, escapeHtml(message), { reply_markup: { inline_keyboard: [subtitleRow(data.split(":")[1])] } });
      }
      return;
    }
    // ثبت کاربر به عنوان فعال و رفع انسداد در صورت فعالیت مجدد
    await markUserBlocked(env, userId, false);

    // دکمه خنثی / بدون عمل
    if (data === "noop") {
      await answerCallback(cb.id);
      return;
    }
    if (data.startsWith("pick:")) {
      const videoId = data.slice(5);
      if (!videoPattern.test(videoId) || !(await isAllowed(env, userId))) return answerCallback(cb.id, "دسترسی مجاز نیست.", true);
      await answerCallback(cb.id);
      return videoCard(env, chatId, { videoId, url: canonical(videoId) });
    }
    // پردازش انتخاب حالت تحلیل ویدیو (خلاصه کوتاه، تحلیل کامل، یا شرح ویدیو)
    if (data.startsWith("act_quick_") || data.startsWith("act_full_") || data.startsWith("act_desc_")) {
      let mode = "full";
      if (data.startsWith("act_quick_")) mode = "quick";
      else if (data.startsWith("act_desc_")) mode = "desc";

      const videoId = data.replace(
        mode === "quick" ? "act_quick_" : mode === "desc" ? "act_desc_" : "act_full_",
        ""
      );
      const ytUrl = `https://www.youtube.com/watch?v=${videoId}`;
      if (!videoPattern.test(videoId)) return answerCallback(cb.id, "شناسه نامعتبر است.", true);
      const prefs = await settings(env);
      if (!prefs.enabled) return answerCallback(cb.id, "تحلیل موقتاً غیرفعال است.", true);
      const allowed = await isAllowed(env, userId);
      if (!allowed) {
        await answerCallback(cb.id, "⛔️ شما به این ربات دسترسی ندارید.", true);
        return;
      }

      await answerCallback(cb.id);
      await sendTyping(chatId);

      let modeTitle = "🔍 تحلیل جامع و کامل";
      if (mode === "quick") modeTitle = "⚡️ خلاصه کوتاه و سریع";
      else if (mode === "desc") modeTitle = "⏱ شرح صحنه‌به‌صحنه ویدیو";

      const currentMsgText = cb.message?.text || "";
      const isExistingAnalysis =
        currentMsgText.includes("تحلیل کامل") ||
        currentMsgText.includes("خلاصه سریع") ||
        currentMsgText.includes("شرح صحنه‌به‌صحنه") ||
        currentMsgText.includes("مدل هوش مصنوعی");

      let targetMsgId = msgId;

      if (isExistingAnalysis) {
        // ارسال پیام جدید به منظور حفظ تحلیل قبلی در تاریخچه چت کاربر
        const newMsg = await sendMessage(
          chatId,
          `🎬 <b>در حال پردازش و استخراج (${modeTitle})...</b>\n\n⏳ لطفاً چند لحظه شکیبا باشید...`
        );
        if (newMsg && newMsg.result && newMsg.result.message_id) {
          targetMsgId = newMsg.result.message_id;
        }
      } else {
        await editMessage(
          chatId,
          msgId,
          `🎬 <b>در حال پردازش ویدیو (${modeTitle})...</b>\n\n⏳ هوش مصنوعی در حال پردازش و استخراج اطلاعات ویدیو است، لطفاً چند لحظه شکیبا باشید...`
        );
      }

      try {
        const { result, meta, modelName, fromCache } = await analyzeYouTube(videoId, ytUrl, mode, env, deadline);

        const userName = [cb.from.first_name, cb.from.last_name].filter(Boolean).join(" ");
        const userUsername = cb.from.username || null;
        await recordUsage(env, userId, userName, userUsername, meta.title).catch(() => {});
        await addSystemLog(env, "SUCCESS", `پردازش موفق (${mode}${fromCache ? " - Cache" : ""}) برای کاربر ${userId}`, {
          userId,
          mode,
          model: modelName,
          fromCache: !!fromCache,
        });

        let header = `🎬 <b>تحلیل کامل و جامع ویدیو</b>\n\n`;
        if (mode === "quick") {
          header = `⚡️ <b>خلاصه سریع و کوتاه ویدیو</b>\n\n`;
        } else if (mode === "desc") {
          header = `⏱ <b>شرح صحنه‌به‌صحنه و وقایع ویدیو</b>\n\n`;
        }

        if (meta?.title || meta?.author) {
          header += `<blockquote expandable>📌 <b>${escapeHtml(meta.title || "ویدیو یوتیوب")}</b>\n`;
          if (meta.author) header += `👤 <i>${escapeHtml(meta.author)}</i>\n`;
          if (meta.duration > 0) header += `⏳ مدت زمان: <b>${formatDuration(meta.duration)}</b>\n`;
          header += `🔗 <a href="${ytUrl}">لینک مستقیم ویدیو در یوتیوب</a></blockquote>\n\n`;
        } else {
          header += `<blockquote>🔗 <a href="${ytUrl}">${ytUrl}</a></blockquote>\n\n`;
        }



        let footer = `\n\n🤖 <i>مدل هوش مصنوعی: <b>${escapeHtml(modelName || "Google Gemini")}</b></i>`;
        if (fromCache) {
          footer += ` ⚡️ <i>(تحویل آنی از حافظه کش)</i>`;
        }
        const fullText = header + result + footer;

        const donateLink = await getDonateLink(env);
        let switchRow;
        if (mode === "quick") {
          switchRow = [
            { text: "🔍 تحلیل کامل و جامع", callback_data: `act_full_${videoId}` },
            { text: "⏱ شرح ویدیو", callback_data: `act_desc_${videoId}` },
          ];
        } else if (mode === "full") {
          switchRow = [
            { text: "⚡️ خلاصه سریع", callback_data: `act_quick_${videoId}` },
            { text: "⏱ شرح ویدیو", callback_data: `act_desc_${videoId}` },
          ];
        } else {
          switchRow = [
            { text: "⚡️ خلاصه سریع", callback_data: `act_quick_${videoId}` },
            { text: "🔍 تحلیل کامل و جامع", callback_data: `act_full_${videoId}` },
          ];
        }

        const navRow = [
          { text: "📊 وضعیت مصرف من", callback_data: "my_status" },
          { text: "📖 راهنما", callback_data: "user_help" },
        ];

        const rows = [switchRow, ...(prefs.subtitles ? [subtitleRow(videoId)] : []), navRow];
        if (donateLink) {
          rows.push([{ text: "☕️ حمایت مالی / دونیت", url: donateLink }]);
        }

        const finishButtons = { inline_keyboard: rows };

        const chunks = splitTextChunks(fullText, 3900);
        for (const [i, chunk] of chunks.entries()) {
          const plain = chunk.replace(/<[^>]+>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
          const payload = { chat_id: chatId, text: chunk, parse_mode: "HTML",
            disable_web_page_preview: true, reply_markup: i === chunks.length - 1 ? finishButtons : undefined };
          const method = i ? "sendMessage" : "editMessageText";
          if (!i) payload.message_id = targetMsgId;
          let sent = await tgCall(method, payload);
          if (!sent.ok) sent = await tgCall(method, { ...payload, parse_mode: undefined, text: plain });
          if (!sent.ok) {
            const file = await sendDocument(chatId, videoId + ".txt", fullText.replace(/<[^>]+>/g, ""), "متن کامل تحلیل");
            if (!file.ok) throw Error("ارسال نتیجه به تلگرام ناموفق بود");
            break;
          }
        }
      } catch (err) {
        const isGoogleAi = err.message.startsWith("Gemini:");
        await addSystemLog(
          env,
          "ERROR",
          isGoogleAi
            ? `خطای سرویس Google Gemini API در پردازش ویدیو برای کاربر ${userId}`
            : `خطا در پردازش ویدیو برای کاربر ${userId}`,
          {
            userId,
            videoId,
            mode,
            isGoogleAi,
            error: err.message,
          }
        );
        const errText = isGoogleAi
          ? "پردازش مستقیم ویدیو کامل نشد. عمومی بودن ویدیو را بررسی کنید یا بعداً دوباره تلاش کنید."
          : "ارسال تحلیل ناموفق بود. دوباره امتحان کنید.";

        const errMarkup = {
          reply_markup: {
            inline_keyboard: [
              [{ text: "🔄 تلاش مجدد", callback_data: `act_${mode}_${videoId}` }],
              [
                { text: "💬 تماس با پشتیبانی", callback_data: "user_support" },
                { text: "🔙 منوی اصلی", callback_data: "main_menu" },
              ],
            ],
          },
        };

        const res = await editMessage(chatId, targetMsgId, errText, errMarkup);
        if (!res || !res.ok) {
          await sendMessage(chatId, errText, errMarkup);
        }
      }
      return;
    }

    // راهنمای عمومی
    if (data === "user_help") {
      const currentMsgText = cb.message?.text || "";
      const isAnalysisMsg =
        currentMsgText.includes("تحلیل کامل") ||
        currentMsgText.includes("خلاصه سریع") ||
        currentMsgText.includes("شرح صحنه‌به‌صحنه") ||
        currentMsgText.includes("مدل هوش مصنوعی");

      if (isAnalysisMsg) {
        // ارسال راهنما در پیامی مجزا تا تحلیل قبلی از بین نرود و نپرد
        await answerCallback(cb.id);
        await sendMessage(chatId, getHelpText(userId === ADMIN_ID));
        return;
      }

      await answerCallback(cb.id);
      await editMessage(chatId, msgId, getHelpText(userId === ADMIN_ID), {
        reply_markup: {
          inline_keyboard: [[{ text: "🔙 بازگشت به منوی اصلی", callback_data: "main_menu" }]],
        },
      });
      return;
    }

    // وضعیت حساب کاربر
    if (data === "my_status") {
      const stats = await getUserStats(env, userId);
      const isAdm = userId === ADMIN_ID;

      const currentMsgText = cb.message?.text || "";
      const isAnalysisMsg =
        currentMsgText.includes("تحلیل کامل") ||
        currentMsgText.includes("خلاصه سریع") ||
        currentMsgText.includes("شرح صحنه‌به‌صحنه") ||
        currentMsgText.includes("مدل هوش مصنوعی");

      if (isAnalysisMsg) {
        // نمایش به صورت پنجره پاپ‌آپ (Alert) اختصاصی تلگرام تا تحلیل ویدیو به هیچ وجه پاک نشود
        const alertText =
          `📊 وضعیت حساب شما:\n\n` +
          `👤 شناسه کاربری: ${userId}\n` +
          `🎖 سطح دسترسی: ${isAdm ? "👑 ادمین اصلی" : "✅ کاربر مجاز"}\n` +
          `🚀 دفعات استارت ربات: ${stats.startCount || 0} بار\n` +
          `📈 تعداد کل آنالیزها: ${stats.totalCount || 0} بار\n` +
          `⏱ آخرین استفاده: ${stats.lastUsed ? new Date(stats.lastUsed).toLocaleString("fa-IR") : "هنوز ثبت نشده"}`;
        await answerCallback(cb.id, alertText, true);
        return;
      }

      await answerCallback(cb.id);
      const firstSeenStr = stats.firstSeen ? new Date(stats.firstSeen).toLocaleDateString("fa-IR") : "نامشخص";
      const statusText = `📊 <b>وضعیت حساب شما:</b>\n\n` +
        `👤 شناسه کاربری: <code>${userId}</code>\n` +
        `🎖 سطح دسترسی: ${isAdm ? "👑 ادمین اصلی" : "✅ کاربر مجاز"}\n` +
        `🚀 دفعات استارت ربات: <b>${stats.startCount || 0}</b> بار\n` +
        `📈 تعداد کل آنالیزها: <b>${stats.totalCount || 0}</b> بار\n` +
        `📅 تاریخ اولین عضویت: <b>${firstSeenStr}</b>\n` +
        `⏱ آخرین فعالیت: <b>${stats.lastUsed ? new Date(stats.lastUsed).toLocaleString("fa-IR") : "هنوز ثبت نشده"}</b>`;
      await editMessage(chatId, msgId, statusText, {
        reply_markup: {
          inline_keyboard: [[{ text: "🔙 بازگشت", callback_data: "main_menu" }]],
        },
      });
      return;
    }

    // پشتیبانی و ارسال پیام به ادمین
    if (data === "user_support") {
      await answerCallback(cb.id);
      await env.BOT_KV.put(`state_${userId}`, "waiting_support", { expirationTtl: 600 });
      await sendMessage(
        chatId,
        `💬 <b>ارتباط با پشتیبانی و مدیریت ربات</b>\n\n` +
        `لطفاً پیام، نظر، سوال یا گزارش مشکل خود را در قالب یک پیام متنی بفرستید تا مستقیماً به دست ادمین برسد:\n\n` +
        `<i>(جهت انصراف، کلمه <b>لغو</b> را بفرستید یا دکمه زیر را لمس کنید)</i>`,
        {
          reply_markup: {
            inline_keyboard: [[{ text: "🔙 انصراف و بازگشت", callback_data: "main_menu" }]],
          },
        }
      );
      return;
    }

    // بازگشت به منوی اصلی
    if (data === "main_menu") {
      await answerCallback(cb.id);
      const isAdm = userId === ADMIN_ID;
      const donateLink = await getDonateLink(env);
      await editMessage(
        chatId,
        msgId,
        `سلام <b>${escapeHtml(cb.from.first_name || "کاربر")}</b> گرامی! 👋\n\n` +
        `🎬 <b>ربات تحلیلگر هوشمند ویدیوهای یوتیوب</b>\n\n` +
        `لینک ویدیوی مورد نظرت رو بفرست تا خلاصه و تحلیلش رو به فارسی تحویلت بدم.`,
        { reply_markup: mainUserKeyboard(isAdm, donateLink) }
      );
      return;
    }

    // تایید دسترسی کاربر توسط ادمین
    if (data.startsWith("approve_")) {
      if (userId !== ADMIN_ID) {
        await answerCallback(cb.id, "⛔ فقط ادمین اصلی اجازه تایید دارد.", true);
        return;
      }
      const targetId = parseUserId(data.slice(8));
      if (!targetId) return answerCallback(cb.id, "شناسه نامعتبر");
      if (await revoked(env, targetId)) await env.BOT_KV.delete("revoked_" + targetId);
      const users = await getAllowedUsers(env);
      if (!users.includes(targetId)) {
        users.push(targetId);
        await setAllowedUsers(env, users);
      }
      await answerCallback(cb.id, `✅ دسترسی کاربر ${targetId} تایید شد.`);

      const donateLink = await getDonateLink(env);
      // اطلاع‌رسانی به کاربر
      await sendMessage(
        targetId,
        `🎉 <b>تبریک! دسترسی شما به ربات توسط ادمین تایید شد.</b>\n\n` +
        `اکنون می‌توانید هر لینک ویدیوی یوتیوب را بفرستید تا تحلیل و خلاصه‌اش را دریافت کنید!`,
        { reply_markup: mainUserKeyboard(false, donateLink) }
      );

      // به‌روزرسانی پیام ادمین
      const originalText = cb.message.text || "";
      await editMessage(
        chatId,
        msgId,
        `${escapeHtml(originalText)}\n\n✅ <b>دسترسی این کاربر تایید و فعال گردید.</b>`,
        {
          reply_markup: {
            inline_keyboard: [
              [{ text: "💬 ارسال پیام به این کاربر", callback_data: `admin_reply_${targetId}` }],
            ],
          },
        }
      );
      return;
    }

    // رد دسترسی کاربر توسط ادمین
    if (data.startsWith("reject_")) {
      if (userId !== ADMIN_ID) {
        await answerCallback(cb.id, "⛔ فقط ادمین اصلی اجازه رد دارد.", true);
        return;
      }
      const targetId = parseInt(data.replace("reject_", ""));
      await answerCallback(cb.id, `❌ درخواست کاربر ${targetId} رد شد.`);

      // اطلاع‌رسانی به کاربر
      await sendMessage(
        targetId,
        `⛔️ <b>متأسفانه درخواست دسترسی شما به این ربات توسط ادمین رد شد.</b>`
      );

      // به‌روزرسانی پیام ادمین
      const originalText = cb.message.text || "";
      await editMessage(
        chatId,
        msgId,
        `${escapeHtml(originalText)}\n\n❌ <b>درخواست دسترسی این کاربر رد شد.</b>`,
        {
          reply_markup: {
            inline_keyboard: [
              [{ text: "💬 ارسال پیام به این کاربر", callback_data: `admin_reply_${targetId}` }],
            ],
          },
        }
      );
      return;
    }

    // پاسخ به کاربر توسط ادمین
    if (data.startsWith("admin_reply_")) {
      if (userId !== ADMIN_ID) {
        await answerCallback(cb.id, "⛔ فقط ادمین اصلی اجازه ارسال پیام دارد.", true);
        return;
      }
      const targetId = parseInt(data.replace("admin_reply_", ""));
      await answerCallback(cb.id);
      await env.BOT_KV.put(`state_${ADMIN_ID}`, `waiting_reply_${targetId}`, { expirationTtl: 600 });
      await sendMessage(
        chatId,
        `✍️ <b>ارسال پیام / پاسخ به کاربر:</b>\n\n` +
        `شما در حال ارسال پیام به <a href="tg://user?id=${targetId}">کاربر ${targetId}</a> هستید.\n` +
        `لطفاً متن پیام خود را بفرستید:\n\n` +
        `<i>(جهت انصراف، کلمه <b>لغو</b> یا دستور <code>/admin</code> را بفرستید)</i>`,
        {
          reply_markup: {
            inline_keyboard: [[{ text: "🔙 انصراف و بازگشت", callback_data: "admin_panel" }]],
          },
        }
      );
      return;
    }

    // بخش‌های ادمین
    if (userId !== ADMIN_ID) {
      await answerCallback(cb.id, "⛔ فقط ادمین اصلی به این بخش دسترسی دارد.", true);
      return;
    }

    if (data === "admin_video_test") {
      await answerCallback(cb.id);
      const prefs = await settings(env);
      return editMessage(chatId, msgId,
        "ویدیوی عمومی نمونه گوگل به مدل " + models[prefs.primary] +
        " فرستاده می‌شود. این آزمایش از سهمیه واقعی استفاده می‌کند و کش و مدل پشتیبان را کنار می‌گذارد.",
        { reply_markup: { inline_keyboard: [
          [{ text: "مشاهده نمونه", url: canonical("9hE5-98ZeCg") }],
          [{ text: "اجرای تست", callback_data: "admin_video_run:" + prefs.primary }, { text: "بازگشت", callback_data: "admin_ai" }],
        ] } });
    }
    if (data.startsWith("admin_video_run:")) {
      const prefs = await settings(env);
      if (data.split(":")[1] !== prefs.primary) return answerCallback(cb.id, "مدل تغییر کرده. دوباره تست را باز کنید.", true);
      await answerCallback(cb.id, "در حال آزمایش ویدیو…");
      const start = Date.now();
      let result;
      try {
        const output = await analyzeVideo(GEMINI_KEYS, { ...prefs, fallback: false }, canonical("9hE5-98ZeCg"), "quick", deadline);
        await recordKeyUsage(env, output);
        result = "پاسخ مدل " + output.model + " · کلید " + output.keyIndex +
          " · " + (Date.now() - start) + " ms · توکن " + (output.usage?.totalTokenCount ?? "نامشخص") +
          "\n\n" + escapeHtml(output.text.slice(0, 1500));
      } catch (err) {
        result = "تست ناموفق بود. " + (err.message.startsWith("Gemini:") ? escapeHtml(err.message) : "خطای اتصال");
      }
      return editMessage(chatId, msgId, result, { reply_markup: { inline_keyboard: [
        [{ text: "بازگشت", callback_data: "admin_ai" }],
      ] } });
    }
    if (data === "admin_ai" || data.startsWith("ai:")) {
      const prefs = await settings(env);
      if (data !== "admin_ai") {
        const [,key,value] = data.split(":");
        if (key === "primary" ? !Object.hasOwn(models, value) :
          !["enabled","fallback","subtitles"].includes(key) || !["on","off"].includes(value))
          return answerCallback(cb.id, "گزینه نامعتبر", true);
        await env.BOT_KV.put("ai_" + key, value);
        prefs[key] = key === "primary" ? value : value === "on";
      }
      await answerCallback(cb.id);
      return showAI(env, chatId, msgId, prefs);
    }
    if (["admin_clear_cache","clear_logs","donate_delete"].includes(data) || /^rem_\d+$/.test(data)) {
      await answerCallback(cb.id);
      const label = { admin_clear_cache: "کش تحلیل‌ها", clear_logs: "لاگ‌ها", donate_delete: "لینک حمایت" }[data]
        || "دسترسی کاربر " + data.slice(4);
      return editMessage(chatId, msgId, label + " حذف شود؟", confirmAction(data));
    }

    if (["admin_panel","admin_toggle_whitelist","admin_toggle_reg"].includes(data)) {
      const flags = { wlOn: await isWhitelistEnabled(env), regOpen: await isRegistrationOpen(env) };
      if (data === "admin_toggle_whitelist") {
        flags.wlOn = !flags.wlOn;
        await setWhitelistEnabled(env, flags.wlOn);
      }
      if (data === "admin_toggle_reg") {
        flags.regOpen = !flags.regOpen;
        await setRegistrationOpen(env, flags.regOpen);
      }
      await answerCallback(cb.id);
      return adminPanel(env, chatId, msgId, flags);
    }

    if (data === "admin_sync_bot_profile") {
      await answerCallback(cb.id, "در حال به‌روزرسانی بیوگرافی و منوی تلگرام...");
      const synced = await syncBotProfile();
      const donateLink = await getDonateLink(env);
      await editMessage(
        chatId,
        msgId,
        synced ? "✅ مشخصات و دستورات ربات به‌روز شدند." : "تلگرام همه تغییرات را نپذیرفت.",
        { reply_markup: await adminKeyboard(env, donateLink) }
      );
      return;
    }

    if (data === "admin_clean_cache" || data === "confirm_admin_clear_cache" || /^cache:(clear|clean):/.test(data)) {
      const [,kind,token] = data.split(":");
      const cursor = token ? await env.BOT_KV.get("cursor_" + token) : undefined;
      if (token && !cursor) return answerCallback(cb.id, "مهلت ادامه تمام شده است.", true);
      await answerCallback(cb.id);
      return cacheBatch(env, chatId, msgId, kind || (data === "admin_clean_cache" ? "clean" : "clear"), cursor);
    }
    // لیست اعضای ربات با قابلیت صفحه‌بندی هوشمند (۱۰ کاربر در هر صفحه)
    if (data === "admin_list" || data.startsWith("admin_list_page_")) {
      await answerCallback(cb.id);
      const users = await getAllowedUsers(env);
      const PAGE_SIZE = 10;
      const totalPages = Math.max(1, Math.ceil(users.length / PAGE_SIZE));
      let page = 1;
      if (data.startsWith("admin_list_page_")) {
        page = parseInt(data.replace("admin_list_page_", "")) || 1;
      }
      page = Math.max(1, Math.min(page, totalPages));

      const startIndex = (page - 1) * PAGE_SIZE;
      const pageUsers = users.slice(startIndex, startIndex + PAGE_SIZE);

      const items = [];
      for (let i = 0; i < pageUsers.length; i++) {
        const id = pageUsers[i];
        const stats = await getUserStats(env, id);
        const globalIndex = startIndex + i + 1;
        const tag = id === ADMIN_ID ? " 👑 <i>(شما)</i>" : "";
        const usernameStr = stats.username ? ` (@${escapeHtml(stats.username)})` : " <i>[بدون یوزرنیم]</i>";
        const nameDisplay = escapeHtml(stats.name && stats.name !== "بدون سابقه" && stats.name !== "نامشخص" ? stats.name : "کاربر تلگرام");
        const userLink = `<a href="tg://user?id=${id}">${nameDisplay}</a>`;
        items.push(
          `${globalIndex}. ${userLink}${usernameStr}${tag}\n` +
          `   └ شناسه: <code>${id}</code> | تحلیل: <b>${stats.totalCount || 0}</b> بار | مدیریت: /u_${id}`
        );
      }

      const listStr = items.length > 0 ? items.join("\n\n") : "<i>هیچ عضوی در سیستم ثبت نشده است.</i>";

      const navButtons = [];
      if (page > 1) {
        navButtons.push({ text: "◀️ قبلی", callback_data: `admin_list_page_${page - 1}` });
      }
      navButtons.push({ text: `📄 ${page} از ${totalPages}`, callback_data: "noop" });
      if (page < totalPages) {
        navButtons.push({ text: "بعدی ▶️", callback_data: `admin_list_page_${page + 1}` });
      }

      const keyboard = {
        inline_keyboard: [
          ...(navButtons.length > 0 ? [navButtons] : []),
          [
            { text: "🔍 جستجو / کارت کاربر با آیدی", callback_data: "admin_find_user" },
            { text: "➕ افزودن عضو", callback_data: "admin_add" },
          ],
          [{ text: "🔙 برگشت به پنل ادمین", callback_data: "admin_panel" }],
        ],
      };

      await editMessage(
        chatId,
        msgId,
        `👥 <b>لیست اعضای ربات (کل: ${users.length} نفر) - صفحه ${page} از ${totalPages}:</b>\n` +
        `<i>(💡 برای دیدن کارت کامل، ارسال پیام مستقیم یا حذف هر کاربر، دستور <code>/u_شناسه</code> را لمس نمایید)</i>\n\n${listStr}`,
        { reply_markup: keyboard }
      );
      return;
    }

    // جستجوی کاربر با شناسه عددی
    if (data === "admin_find_user") {
      await answerCallback(cb.id);
      await env.BOT_KV.put(`state_${ADMIN_ID}`, "waiting_find_user", { expirationTtl: 300 });
      await editMessage(
        chatId,
        msgId,
        `🔍 <b>جستجو و مدیریت کاربر</b>\n\n` +
        `لطفاً آیدی عددی تلگرام کاربر مورد نظر را بفرستید تا کارت مشخصات، امکان ارسال پیام مستقیم به پی‌وی و مدیریت دسترسی او نمایش داده شود:\n\n` +
        `<i>(جهت انصراف، کلمه <b>لغو</b> یا دستور <code>/admin</code> را بفرستید)</i>`,
        {
          reply_markup: {
            inline_keyboard: [[{ text: "🔙 برگشت به لیست اعضا", callback_data: "admin_list" }]],
          },
        }
      );
      return;
    }

    if (data === "admin_donate") {
      await answerCallback(cb.id);
      const donateLink = await getDonateLink(env);
      if (donateLink) {
        await editMessage(
          chatId,
          msgId,
          `☕️ <b>مدیریت لینک دونیت (حمایت مالی)</b>\n\n` +
          `🔗 لینک فعال فعلی:\n<code>${escapeHtml(donateLink)}</code>\n\n` +
          `می‌توانید لینک جدیدی ثبت کرده یا لینک قبلی را حذف کنید:`,
          {
            reply_markup: {
              inline_keyboard: [
                [{ text: "✏️ تغییر لینک دونیت", callback_data: "donate_set" }],
                [{ text: "🗑 حذف لینک دونیت", callback_data: "donate_delete" }],
                [{ text: "🔙 برگشت به پنل ادمین", callback_data: "admin_panel" }],
              ],
            },
          }
        );
      } else {
        await editMessage(
          chatId,
          msgId,
          `☕️ <b>تنظیم لینک دونیت (حمایت مالی)</b>\n\n` +
          `در حال حاضر هیچ لینک دونیتی در ربات تنظیم نشده است.\n\n` +
          `پس از ثبت، دکمه شیشه‌ای حمایت مالی در منوی اصلی و زیر تمام پیام‌های تحلیل ویدیو برای کاربران نمایش داده خواهد شد.`,
          {
            reply_markup: {
              inline_keyboard: [
                [{ text: "➕ ثبت لینک دونیت جدید", callback_data: "donate_set" }],
                [{ text: "🔙 برگشت به پنل ادمین", callback_data: "admin_panel" }],
              ],
            },
          }
        );
      }
      return;
    }

    if (data === "donate_set") {
      await answerCallback(cb.id);
      await env.BOT_KV.put(`state_${userId}`, "waiting_donate", { expirationTtl: 300 });
      await editMessage(
        chatId,
        msgId,
        `☕️ <b>ثبت لینک دونیت / حمایت مالی</b>\n\n` +
        `لطفاً آدرس کامل اینترنتی لینک حمایت مالی خود را ارسال کنید.\n` +
        `<i>(مثال: <code>https://reymit.ir/yourname</code> یا درگاه پرداخت دلخواه شما)</i>\n\n` +
        `جهت انصراف، کلمه <b>لغو</b> یا دستور <code>/admin</code> را بفرستید.`,
        {
          reply_markup: {
            inline_keyboard: [[{ text: "🔙 انصراف و بازگشت", callback_data: "admin_donate" }]],
          },
        }
      );
      return;
    }

    if (data === "confirm_donate_delete") {
      await setDonateLink(env, "");
      await answerCallback(cb.id, "✅ لینک دونیت حذف شد.", true);
      const donateLink = await getDonateLink(env);
      await editMessage(
        chatId,
        msgId,
        "✅ <b>لینک دونیت با موفقیت حذف شد.</b>\nاز این پس دکمه دونیت در پیام‌ها نمایش داده نخواهد شد.",
        { reply_markup: await adminKeyboard(env, donateLink) }
      );
      return;
    }

    if (data === "admin_add") {
      await answerCallback(cb.id);
      await editMessage(
        chatId,
        msgId,
        "➕ <b>افزودن کاربر جدید</b>\n\n" +
        "لطفاً آیدی عددی تلگرام کاربر را ارسال کنید.\n" +
        "<i>(مثال: <code>123456789</code>)</i>\n\n" +
        "جهت لغو، دستور <code>/admin</code> را بفرستید.",
        {
          reply_markup: {
            inline_keyboard: [[{ text: "🔙 انصراف و بازگشت", callback_data: "admin_panel" }]],
          },
        }
      );
      await env.BOT_KV.put(`state_${userId}`, "waiting_add", { expirationTtl: 300 });
      return;
    }

    if (data === "admin_remove") {
      await answerCallback(cb.id);
      await env.BOT_KV.put(`state_${userId}`, "waiting_remove_id", { expirationTtl: 300 });
      await editMessage(
        chatId,
        msgId,
        `➖ <b>حذف و قطع دسترسی کاربر:</b>\n\n` +
        `لطفاً آیدی عددی تلگرام کاربری که می‌خواهید حذف شود را ارسال کنید:\n\n` +
        `<i>(همچنین می‌توانید از بخش «👥 اعضا»، روی دستور <code>/u_شناسه</code> کاربر بزنید و دکمه حذف را لمس نمایید)</i>`,
        {
          reply_markup: {
            inline_keyboard: [
              [{ text: "👥 رفتن به لیست اعضا", callback_data: "admin_list" }],
              [{ text: "🔙 انصراف و بازگشت", callback_data: "admin_panel" }],
            ],
          },
        }
      );
      return;
    }

    if (data.startsWith("confirm_rem_")) {
      const targetId = parseUserId(data.slice(12));
      if (!targetId || targetId === ADMIN_ID) return answerCallback(cb.id, "امکان حذف وجود ندارد.", true);
      await removeMember(env, targetId);
      await answerCallback(cb.id, `✅ دسترسی کاربر ${targetId} قطع شد.`, true);
      await sendUserCard(chatId, targetId, env, msgId, 1);
      return;
    }

    // باز کردن کارت کاربر از طریق کال‌بک
    if (data.startsWith("u_card_")) {
      const parts = data.replace("u_card_", "").split("_");
      const targetId = parseInt(parts[0]);
      const fromPage = parseInt(parts[1]) || 1;
      await answerCallback(cb.id);
      await sendUserCard(chatId, targetId, env, msgId, fromPage);
      return;
    }

    // گزارش و آمار مصرف کاربران
    if (data === "admin_stats") {
      await answerCallback(cb.id);
      const users = await getAllowedUsers(env);
      const totalStarts = await getTotalStarts(env);
      const todayStarts = await getTodayStarts(env);
      const blockedUsers = await getBlockedUsers(env);

      // جمع‌آوری آمار و تفکیک وضعیت کاربران
      const userStatsList = [];
      let totalAnalysesAll = 0;
      let activeUsersCount = 0;
      let idleUsersCount = 0;

      const snapshots = new Map();
      for (let i = 0; i < users.length; i += 100) {
        const keys = users.slice(i, i+100).map(id => "stats_" + id);
        const page = await env.BOT_KV.get(keys);
        for (const [key, raw] of page) {
          if (!raw) continue;
          try { snapshots.set(key, JSON.parse(raw)); } catch { /* skip corrupt records */ }
        }
      }
      for (const uid of users) {
        const s = snapshots.get("stats_" + uid) || { name: "بدون سابقه", totalCount: 0 };
        const count = s.totalCount || 0;
        totalAnalysesAll += count;
        if (count > 0) {
          activeUsersCount++;
        } else {
          idleUsersCount++;
        }
        userStatsList.push({ id: uid, stats: s });
      }

      userStatsList.sort((a, b) => (b.stats.totalCount || 0) - (a.stats.totalCount || 0));
      const topUsers = userStatsList.slice(0, 15);

      let statsText = `📈 <b>گزارش جامع وضعیت کاربران و سیستم:</b>\n\n` +
        `👥 <b>وضعیت اعضا:</b>\n` +
        `• کل کاربران مجاز: <b>${users.length} نفر</b>\n` +
        `• 🟢 کاربران فعال (دارای آنالیز): <b>${activeUsersCount} نفر</b>\n` +
        `• 🟡 کاربران معلق (بدون آنالیز): <b>${idleUsersCount} نفر</b>\n` +
        `• 🚫 مسدودکنندگان ربات (بلاک): <b>${blockedUsers.length} نفر</b>\n\n` +
        `🚀 <b>آمار استارت‌های ربات:</b>\n` +
        `• 🔢 کل دفعات استارت: <b>${totalStarts}</b> بار\n` +
        `• 📅 استارت‌های امروز: <b>${todayStarts}</b> بار\n` +
        `• 🎬 کل آنالیزهای ویدیویی ثبت‌شده: <b>${totalAnalysesAll} بار</b>\n\n` +
        `🏆 <b>پرمصرف‌ترین کاربران (Top 15):</b>\n`;

      topUsers.forEach((u, idx) => {
        const s = u.stats;
        const nameDisplay = escapeHtml(s.name && s.name !== "بدون سابقه" && s.name !== "نامشخص" ? s.name : "کاربر تلگرام");
        const uTag = u.id === ADMIN_ID ? " 👑 (ادمین)" : "";
        statsText += `${idx + 1}. <a href="tg://user?id=${u.id}">${nameDisplay}</a>${uTag}\n   └ شناسه: <code>${u.id}</code> | استارت: <b>${s.startCount || 0}</b> | آنالیز: <b>${s.totalCount || 0}</b> | /u_${u.id}\n`;
      });

      const buttons = [
        [{ text: "👥 مشاهده لیست کامل اعضا (صفحه‌بندی)", callback_data: "admin_list" }],
        [{ text: "🔍 کارت و مشخصات کاربر با آیدی", callback_data: "admin_find_user" }],
        [{ text: "🔙 برگشت به پنل ادمین", callback_data: "admin_panel" }],
      ];

      await editMessage(chatId, msgId, statsText, { reply_markup: { inline_keyboard: buttons } });
      return;
    }

    if (data.startsWith("stat_")) {
      const targetId = parseInt(data.replace("stat_", ""));
      await answerCallback(cb.id);
      const stats = await getUserStats(env, targetId);
      const blockedUsers = await getBlockedUsers(env);
      const isBlocked = blockedUsers.includes(targetId);

      let historyText = "<i>هنوز تحلیلی ثبت نشده است.</i>";
      if (stats.history && stats.history.length > 0) {
        historyText = stats.history
          .map((h, i) => `${i + 1}. <b>${new Date(h.time).toLocaleDateString("fa-IR")} ساعت ${new Date(h.time).toLocaleTimeString("fa-IR")}</b> · ${escapeHtml(h.title || "۱ درخواست موفق")}`)
          .join("\n");
      }

      const isUserAdmin = targetId === ADMIN_ID;
      const nameDisplay = escapeHtml(stats.name || "کاربر");
      const firstSeenStr = stats.firstSeen ? new Date(stats.firstSeen).toLocaleDateString("fa-IR") : "نامشخص";
      const report = `📊 <b>شناسنامه کاربر:</b> <a href="tg://user?id=${targetId}">${nameDisplay}</a>\n\n` +
        `▫️ شناسه عددی: <code>${targetId}</code>\n` +
        (stats.username ? `▫️ یوزرنیم: @${escapeHtml(stats.username)}\n` : "") +
        (isBlocked ? `▫️ وضعیت در ربات: <b>🚫 ربات را مسدود (بلاک) کرده است</b>\n` : "") +
        `▫️ دفعات استارت ربات: <b>${stats.startCount || 0}</b> بار\n` +
        `▫️ مجموع تحلیل‌های موفق: <b>${stats.totalCount || 0}</b> بار\n` +
        `▫️ تاریخ اولین عضویت: <b>${firstSeenStr}</b>\n` +
        `▫️ آخرین استفاده: <b>${stats.lastUsed ? new Date(stats.lastUsed).toLocaleString("fa-IR") : "هنوز ثبت نشده"}</b>\n\n` +
        `📋 <b>تاریخچه فعالیت‌های اخیر:</b>\n${historyText}`;

      const statButtons = [
        [{ text: "💬 ارسال پیام مستقیم به این کاربر", callback_data: `admin_reply_${targetId}` }],
      ];

      if (!isUserAdmin) {
        statButtons.push([{ text: "🗑 قطع دسترسی و حذف", callback_data: `rem_${targetId}` }]);
      }

      statButtons.push([
        { text: "🔙 لیست آمار", callback_data: "admin_stats" },
        { text: "👥 لیست اعضا", callback_data: "admin_list" },
      ]);

      await editMessage(chatId, msgId, report, { reply_markup: { inline_keyboard: statButtons } });
      return;
    }

    // مشاهده لاگ‌های سیستم برای ادمین
    if (data === "admin_logs") {
      await answerCallback(cb.id);
      const logs = await getSystemLogs(env);
      let logsText = "📋 <b>لاگ‌های سیستم (۱۰ مورد اخیر):</b>\n\n";
      if (logs.length === 0) {
        logsText += "<i>هیچ لاگی در سیستم ثبت نشده است.</i>";
      } else {
        logsText += logs
          .slice(0, 10)
          .map((l) => {
            const emoji = l.type === "ERROR" ? "🔴" : l.type === "SUCCESS" ? "🟢" : "ℹ️";
            const time = new Date(l.time).toLocaleTimeString("fa-IR");
            let line = `${emoji} <b>[${time}]</b> ${escapeHtml(l.message)}`;
            if (l.details?.error) {
              line += `\n   ❌ <code>${escapeHtml(String(l.details.error).substring(0, 150))}</code>`;
            }
            return line;
          })
          .join("\n\n");
      }

      await editMessage(chatId, msgId, logsText, {
        reply_markup: {
          inline_keyboard: [
            [
              { text: "🔄 تازه‌سازی لاگ‌ها", callback_data: "admin_logs" },
              { text: "🗑 پاکسازی لاگ‌ها", callback_data: "clear_logs" },
            ],
            [{ text: "🔙 برگشت به پنل ادمین", callback_data: "admin_panel" }],
          ],
        },
      });
      return;
    }

    // پاکسازی لاگ‌ها
    if (data === "confirm_clear_logs") {
      await env.BOT_KV.delete("system_logs");
      await answerCallback(cb.id, "✅ تمامی لاگ‌ها پاک شدند.", true);
      const donateLink = await getDonateLink(env);
      await editMessage(chatId, msgId, "📋 <b>تمامی لاگ‌های سیستم با موفقیت پاک شدند.</b>", {
        reply_markup: await adminKeyboard(env, donateLink),
      });
      return;
    }

    // مشاهده سهمیه و وضعیت کلیدهای هوش مصنوعی
    if (data === "admin_quota") {
      await answerCallback(cb.id);
      const quotaText = await getQuotaReport(env);
      await editMessage(chatId, msgId, quotaText, {
        reply_markup: {
          inline_keyboard: [
            [{ text: "🔄 تست آنلاین اتصال و سلامت کلیدها", callback_data: "test_keys" }],
            [
              { text: "📊 بروزرسانی آمار", callback_data: "admin_quota" },
              { text: "🔙 برگشت به پنل ادمین", callback_data: "admin_panel" },
            ],
          ],
        },
      });
      return;
    }

    // تست سلامت و پینگ کلیدها
    if (data === "test_keys") {
      await answerCallback(cb.id, "در حال پینگ و تست کلیدها...");
      const quotaText = await getQuotaReport(env);
      const testResult = await checkKeys(GEMINI_KEYS, models[(await settings(env)).primary]);
      const combined = `${quotaText}\n\n🩺 <b>نتیجه پینگ و آزمایش زنده کلیدها:</b>\n${testResult}`;

      await editMessage(chatId, msgId, combined, {
        reply_markup: {
          inline_keyboard: [
            [{ text: "🔄 تست مجدد کلیدها", callback_data: "test_keys" }],
            [
              { text: "📊 گزارش سهمیه", callback_data: "admin_quota" },
              { text: "🔙 برگشت به پنل ادمین", callback_data: "admin_panel" },
            ],
          ],
        },
      });
      return;
    }

    // آغاز روند ارسال پیام همگانی
    if (data === "admin_broadcast") {
      await answerCallback(cb.id);
      await env.BOT_KV.put(`state_${userId}`, "waiting_broadcast", { expirationTtl: 600 });
      const users = await getAllowedUsers(env);
      const recipientCount = users.filter((id) => id !== ADMIN_ID).length;

      await editMessage(
        chatId,
        msgId,
        `📢 <b>ارسال پیام همگانی به تمام کاربران</b>\n\n` +
        `👥 تعداد دریافت‌کنندگان فعلی: <b>${recipientCount} کاربر</b>\n\n` +
        `لطفاً متنی که می‌خواهید برای همه ارسال شود را در پیام بعدی بنویسید یا فوروارد کنید.\n` +
        `<i>(پیام به صورت متن ساده ارسال می‌شود)</i>\n\n` +
        `جهت انصراف، کلمه <b>لغو</b> یا دستور <code>/admin</code> را بفرستید.`,
        {
          reply_markup: {
            inline_keyboard: [[{ text: "🔙 انصراف و برگشت به پنل", callback_data: "admin_panel" }]],
          },
        }
      );
      return;
    }

    // تایید و آغاز ارسال همگانی دسته‌ای با کنترل هوشمند پهنای باند و محدودیت زیردرخواست کلودفلر
    if (data === "bcast_confirm") {
      await answerCallback(cb.id, "در حال آغاز ارسال همگانی...");
      const rawBcast = await env.BOT_KV.get(`broadcast_${userId}`);
      if (!rawBcast) {
        await editMessage(chatId, msgId, "⚠️ زمان تایید پیام به پایان رسیده است. لطفاً مجدداً اقدام کنید.", {
          reply_markup: { inline_keyboard: [[{ text: "🔙 برگشت به پنل", callback_data: "admin_panel" }]] },
        });
        return;
      }

      // بررسی اینکه آیا قبلاً کاری در حال اجرا وجود دارد
      const activeJobRaw = await env.BOT_KV.get("broadcast_job");
      if (activeJobRaw) {
        try {
          const aj = JSON.parse(activeJobRaw);
          if (aj.status === "running") {
            await editMessage(chatId, msgId, "⚠️ یک فرآیند ارسال پیام همگانی در حال حاضر فعال است. لطفاً تا پایان آن صبر کنید یا آن را لغو کنید.", {
              reply_markup: {
                inline_keyboard: [
                  [{ text: "⚡️ ارسال فوری دسته بعد", callback_data: "bcast_next_batch" }],
                  [{ text: "❌ لغو ارسال پیام همگانی فعال", callback_data: "bcast_cancel_job" }],
                  [{ text: "🔙 برگشت به پنل", callback_data: "admin_panel" }],
                ],
              },
            });
            return;
          }
        } catch {}
      }

      const users = await getAllowedUsers(env);
      const recipients = users.filter((id) => id !== ADMIN_ID);
      const totalRecipients = recipients.length;

      if (totalRecipients === 0) {
        await editMessage(chatId, msgId, "⚠️ کاربری برای ارسال پیام همگانی در لیست اعضا یافت نشد.", {
          reply_markup: { inline_keyboard: [[{ text: "🔙 برگشت به پنل", callback_data: "admin_panel" }]] },
        });
        return;
      }

      await editMessage(
        chatId,
        msgId,
        `⏳ <b>در حال آغاز ارسال دسته‌ای پیام همگانی...</b>\n\n` +
        `👥 تعداد کل دریافت‌کنندگان: <b>${totalRecipients} نفر</b>\n` +
        `⚡️ <i>ارسال دسته‌ای با فاصله حداقل ۶۷ میلی‌ثانیه بین پیام‌ها</i>`
      );

      const job = {
        adminChatId: chatId,
        progressMsgId: msgId,
        text: rawBcast,
        recipients,
        currentIndex: 0,
        totalRecipients,
        successCount: 0,
        blockedCount: 0,
        otherFailCount: 0,
        startTime: Date.now(),
        status: "running",
      };

      await env.BOT_KV.put("broadcast_job", JSON.stringify(job), { expirationTtl: 3600 });
      await env.BOT_KV.delete(`broadcast_${userId}`);
      await env.BOT_KV.delete(`state_${userId}`);

      // Avoid writing broadcast_job twice within KV's per-key write window.
      await new Promise(resolve => setTimeout(resolve, 1100));
      await processBroadcastJob(env, false);
      return;
    }

    // ارسال فوری دسته بعدی توسط ادمین
    if (data === "bcast_next_batch") {
      await answerCallback(cb.id, "⚡️ در حال ارسال دسته بعدی...");
      await processBroadcastJob(env, false);
      return;
    }

    // لغو فرآیند فعال ارسال همگانی
    if (data === "bcast_cancel_job") {
      await answerCallback(cb.id, "فرآیند ارسال متوقف شد.");
      const rawJob = await env.BOT_KV.get("broadcast_job");
      await env.BOT_KV.delete("broadcast_job");
      let statsNote = "";
      if (rawJob) {
        try {
          const job = JSON.parse(rawJob);
          statsNote = `\n\n📊 <b>آمار تا لحظه توقف:</b>\n` +
            `• تحویل موفق: <b>${job.successCount}</b> نفر\n` +
            `• مسدود (بلاک): <b>${job.blockedCount}</b> نفر\n` +
            `• سایر خطاها: <b>${job.otherFailCount}</b> نفر\n` +
            `• ارسال شده: <b>${job.currentIndex}</b> از <b>${job.totalRecipients}</b> نفر`;
        } catch {}
      }
      const donateLink = await getDonateLink(env);
      await editMessage(chatId, msgId, `❌ <b>ارسال پیام همگانی متوقف شد.</b>${statsNote}`, {
        reply_markup: await adminKeyboard(env, donateLink),
      });
      return;
    }

    // انصراف از ارسال همگانی پیش از تایید
    if (data === "bcast_cancel") {
      await env.BOT_KV.delete(`broadcast_${userId}`);
      await env.BOT_KV.delete(`state_${userId}`);
      await answerCallback(cb.id, "ارسال لغو شد.");
      const donateLink = await getDonateLink(env);
      await editMessage(chatId, msgId, "❌ <b>ارسال پیام همگانی لغو شد.</b>", {
        reply_markup: await adminKeyboard(env, donateLink),
      });
      return;
    }

    await answerCallback(cb.id);
    return;
  }

  // پیام‌های متنی
  if (!update.message) return;

  const msg = update.message;
  if (!msg.from || !msg.chat) return;
  const userId = msg.from.id;
  const chatId = msg.chat.id;
  const userName = [msg.from.first_name, msg.from.last_name].filter(Boolean).join(" ");
  const userUsername = msg.from.username || null;
  const text = (msg.text || msg.caption || "").trim();
  const embedded = (msg.entities || msg.caption_entities || []).filter(e => e.type === "text_link").map(e => e.url);
  if (!text && !embedded.length) return;

  const isAdmin = userId === ADMIN_ID;
  if (isAdmin && chatId !== ADMIN_ID) return;
  if (await revoked(env, userId)) return sendMessage(chatId, "دسترسی شما توسط مدیر لغو شده است.");
  // ثبت کاربر به عنوان فعال و رفع انسداد در صورت فعالیت مجدد
  await markUserBlocked(env, userId, false);

  // ثبت یا به‌روزرسانی نام و مشخصات کاربر در حافظه برای دسترسی همیشگی ادمین
  if (text !== "/start") await ensureUserProfile(env, userId, userName, userUsername);

  // دستور مستقیم استعلام و مدیریت مشخصات هر کاربر: /u_شناسه یا /user_شناسه
  const uCmdMatch = text.match(/^\/(?:user|u)_([0-9]+)$/i);
  if (isAdmin && uCmdMatch) {
    if (await env.BOT_KV.get("state_" + userId)) await env.BOT_KV.delete("state_" + userId);
    const targetId = parseInt(uCmdMatch[1]);
    await sendUserCard(chatId, targetId, env, null, 1);
    return;
  }

  // بررسی وضعیت‌های در حال انتظار کاربر (ماشین وضعیت پشتیبانی و پاسخ)
  let currentState = await env.BOT_KV.get("state_" + userId);
  if (currentState && (text.startsWith("/") || ["لغو","انصراف"].includes(text))) {
    await env.BOT_KV.delete("state_" + userId);
    currentState = null;
    if (["لغو","انصراف","/cancel"].includes(text))
      return sendMessage(chatId, "عملیات لغو شد.", {
        reply_markup: isAdmin ? await adminKeyboard(env, await getDonateLink(env)) : mainUserKeyboard(false),
      });
  }

  // ۱. حالت انتظار برای دریافت پیام پشتیبانی از سمت کاربر
  if (currentState === "waiting_support") {
    await env.BOT_KV.delete(`state_${userId}`);
    const donateLink = await getDonateLink(env);

    if (text === "/start" || text === "لغو" || text === "انصراف") {
      await sendMessage(chatId, "❌ <b>ارسال پیام به پشتیبانی لغو شد.</b>", {
        reply_markup: mainUserKeyboard(isAdmin, donateLink),
      });
      return;
    }

    // ارسال تیکت/پیام به ادمین همراه با لینک مستقیم کلیک‌پذیر و دکمه پاسخ
    const nameDisplay = escapeHtml(userName || "کاربر تلگرام");
    const adminMsg =
      `📩 <b>پیام جدید از پشتیبانی ربات!</b>\n\n` +
      `👤 فرستنده: <a href="tg://user?id=${userId}">${nameDisplay}</a>\n` +
      (userUsername ? `🆔 یوزرنیم: @${escapeHtml(userUsername)}\n` : "") +
      `🔢 شناسه عددی: <code>${userId}</code>\n` +
      `⏰ زمان: <b>${new Date().toLocaleTimeString("fa-IR")}</b>\n\n` +
      `📝 <b>متن پیام کاربر:</b>\n${escapeHtml(text)}`;

    await sendMessage(ADMIN_ID, adminMsg, {
      reply_markup: {
        inline_keyboard: [
          [{ text: "✍️ پاسخ به این پیام", callback_data: `admin_reply_${userId}` }],
        ],
      },
    });

    await sendMessage(
      chatId,
      `✅ <b>پیام شما با موفقیت برای پشتیبانی و مدیریت ارسال شد!</b>\n\nبه زودی بررسی شده و پاسخ در همین چت برای شما ارسال خواهد شد.`,
      { reply_markup: mainUserKeyboard(isAdmin, donateLink) }
    );
    return;
  }

  // ۲. حالت انتظار برای ارسال پاسخ مستقیم ادمین به یک کاربر
  if (isAdmin && currentState && currentState.startsWith("waiting_reply_")) {
    const targetId = parseInt(currentState.replace("waiting_reply_", ""));
    await env.BOT_KV.delete(`state_${userId}`);
    const donateLink = await getDonateLink(env);

    if (text === "/admin" || text === "لغو" || text === "انصراف") {
      await sendMessage(chatId, "❌ <b>ارسال پاسخ لغو شد.</b>", {
        reply_markup: await adminKeyboard(env, donateLink),
      });
      return;
    }

    try {
      const reply = await sendMessage(
        targetId,
        `📩 <b>پاسخ پشتیبانی ربات:</b>\n\n` +
        `${escapeHtml(text)}\n\n` +
        `<i>(در صورت نیاز به ارتباط مجدد، می‌توانید از دکمه «پشتیبانی و ارتباط با ادمین» استفاده کنید)</i>`,
        { reply_markup: mainUserKeyboard(false, donateLink) }
      );
      if (!reply.ok) throw Error("Telegram delivery failed");
      await sendMessage(
        chatId,
        `✅ <b>پاسخ شما با موفقیت به <a href="tg://user?id=${targetId}">کاربر ${targetId}</a> ارسال شد!</b>`,
        { reply_markup: await adminKeyboard(env, donateLink) }
      );
      await addSystemLog(env, "INFO", `پاسخ پشتیبانی به کاربر ${targetId} ارسال شد.`);
    } catch (err) {
      await sendMessage(
        chatId,
        `❌ <b>خطا در ارسال پیام به کاربر:</b>\n<code>${escapeHtml(err.message)}</code>`,
        { reply_markup: await adminKeyboard(env, donateLink) }
      );
    }
    return;
  }

  // ثبت آمار استارت ربات
  if (text === "/start") {
    await recordBotStart(env, userId, userName, userUsername);
  }

  // بررسی عضویت، سیستم ثبت‌نام و سیستم تایید هویت (Whitelist)
  let allowed = await isAllowed(env, userId);

  if (!allowed) {
    // ۱. بررسی وضعیت کلی عضوگیری در ربات
    const regOpen = await isRegistrationOpen(env);
    if (!regOpen) {
      await sendMessage(
        chatId,
        `⛔️ <b>عضوگیری ربات موقتاً بسته است!</b>\n\n` +
        `در حال حاضر ثبت‌نام و پذیرش کاربران جدید در ربات متوقف شده است. لطفاً در زمان دیگری مراجعه فرمایید.`
      );
      return;
    }

    // ۲. بررسی فعال بودن تایید دستی ادمین (Whitelist)
    const wlOn = await isWhitelistEnabled(env);
    if (!wlOn) {
      // تایید خودکار و آزاد - اضافه کردن کاربر به لیست مجاز بدون معطلی
      const users = await getAllowedUsers(env);
      if (!users.includes(userId)) {
        users.push(userId);
        await setAllowedUsers(env, users);
      }

      allowed = true;

      // اطلاع‌رسانی عضویت جدید به ادمین همراه با لینک پی‌وی مستقیم کلیک‌پذیر
      const nameDisplay = escapeHtml(userName || "کاربر تلگرام");
      const adminAlert =
        `👤 <b>عضو جدید وارد ربات شد!</b>\n\n` +
        `▫️ نام کاربر: <a href="tg://user?id=${userId}">${nameDisplay}</a>\n` +
        (userUsername ? `▫️ یوزرنیم: @${escapeHtml(userUsername)}\n` : "") +
        `▫️ شناسه عددی: <code>${userId}</code>\n` +
        `▫️ وضعیت تایید: ✅ <b>تایید خودکار</b> (تایید دستی خاموش است)\n` +
        `▫️ زمان: <b>${new Date().toLocaleDateString("fa-IR")} ساعت ${new Date().toLocaleTimeString("fa-IR")}</b>`;

      await sendMessage(ADMIN_ID, adminAlert, {
        reply_markup: {
          inline_keyboard: [
            [{ text: "💬 ارسال پیام به این کاربر", callback_data: `admin_reply_${userId}` }],
          ],
        },
      });

      await addSystemLog(env, "INFO", `عضو جدید (تایید خودکار): ${userId}`);
    } else {
      // تایید دستی توسط ادمین الزامی است
      await sendMessage(
        chatId,
        `⏳ <b>درخواست دسترسی شما ثبت شد!</b>\n\n` +
        `شناسه تلگرام شما: <code>${userId}</code>\n\n` +
        `درخواست دسترسی شما به صورت خودکار برای مدیریت ارسال گردید. به محض تایید، ربات برای شما فعال خواهد شد.`
      );

      const nameDisplay = escapeHtml(userName || "کاربر تلگرام");
      const adminAlert =
        `🔔 <b>درخواست دسترسی کاربر جدید!</b>\n\n` +
        `👤 نام کاربر: <a href="tg://user?id=${userId}">${nameDisplay}</a>\n` +
        (userUsername ? `🆔 یوزرنیم: @${escapeHtml(userUsername)}\n` : "") +
        `🔢 شناسه عددی (ID): <code>${userId}</code>\n\n` +
        `آیا به این کاربر اجازه استفاده از ربات تحلیلگر یوتیوب را می‌دهید؟`;

      const approveButtons = {
        inline_keyboard: [
          [
            { text: "✅ تایید و دادن دسترسی", callback_data: `approve_${userId}` },
            { text: "❌ رد درخواست", callback_data: `reject_${userId}` },
          ],
          [
            { text: "💬 ارسال پیام به کاربر", callback_data: `admin_reply_${userId}` },
          ],
        ],
      };

      await sendMessage(ADMIN_ID, adminAlert, { reply_markup: approveButtons });
      return;
    }
  }

  // دستور /start
  if (text === "/start") {
    const donateLink = await getDonateLink(env);
    const welcomeText =
      `سلام <b>${escapeHtml(userName || "دوست عزیز")}</b>! 👋\n` +
      `به <b>ربات تحلیلگر هوشمند ویدیوهای یوتیوب</b> خوش آمدید. 🎬⚡️\n\n` +
      "لینک ویدیوی عمومی یوتیوب را بفرست و خلاصه، تحلیل کامل یا شرح صحنه‌ها را انتخاب کن.\n\n" +
      "برای دریافت زیرنویس موجود در یوتیوب، دکمه دانلود را بزن و زبان و قالب فایل را انتخاب کن.";

    await sendMessage(chatId, welcomeText, {
      reply_markup: mainUserKeyboard(isAdmin, donateLink),
    });
    return;
  }

  // دستور /help
  if (text === "/help" || text === "راهنما") {
    const donateLink = await getDonateLink(env);
    await sendMessage(chatId, getHelpText(isAdmin), {
      reply_markup: mainUserKeyboard(isAdmin, donateLink),
    });
    return;
  }

  // دستور /support
  if (text === "/support" || text === "پشتیبانی") {
    await env.BOT_KV.put(`state_${userId}`, "waiting_support", { expirationTtl: 600 });
    await sendMessage(
      chatId,
      `💬 <b>ارتباط با پشتیبانی و مدیریت ربات</b>\n\n` +
      `لطفاً پیام، نظر، سوال یا گزارش مشکل خود را در قالب یک پیام متنی بفرستید تا مستقیماً به دست ادمین برسد:\n\n` +
      `<i>(جهت انصراف، کلمه <b>لغو</b> را بفرستید)</i>`,
      {
        reply_markup: {
          inline_keyboard: [[{ text: "🔙 انصراف و بازگشت", callback_data: "main_menu" }]],
        },
      }
    );
    return;
  }

  // دستور /admin
  if (text === "/admin") {
    if (!isAdmin) return sendMessage(chatId, "این بخش فقط برای ادمین است.");
    return adminPanel(env, chatId);
  }

  // دستور /logs (اختصاصی ادمین)
  if (text === "/logs") {
    if (!isAdmin) {
      await sendMessage(chatId, "⛔ این بخش فقط برای ادمین ربات در دسترس است.");
      return;
    }
    const logs = await getSystemLogs(env);
    let logsText = "📋 <b>لاگ‌های سیستم (۱۰ مورد اخیر):</b>\n\n";
    if (logs.length === 0) {
      logsText += "<i>هیچ لاگی در سیستم ثبت نشده است.</i>";
    } else {
      logsText += logs
        .slice(0, 10)
        .map((l) => {
          const emoji = l.type === "ERROR" ? "🔴" : l.type === "SUCCESS" ? "🟢" : "ℹ️";
          const time = new Date(l.time).toLocaleTimeString("fa-IR");
          let line = `${emoji} <b>[${time}]</b> ${escapeHtml(l.message)}`;
          if (l.details?.error) {
            line += `\n   ❌ <code>${escapeHtml(String(l.details.error).substring(0, 150))}</code>`;
          }
          return line;
        })
        .join("\n\n");
    }

    await sendMessage(chatId, logsText, {
      reply_markup: {
        inline_keyboard: [
          [
            { text: "🔄 تازه‌سازی لاگ‌ها", callback_data: "admin_logs" },
            { text: "🗑 پاکسازی لاگ‌ها", callback_data: "clear_logs" },
          ],
          [{ text: "🔙 برگشت به منوی ادمین", callback_data: "admin_panel" }],
        ],
      },
    });
    return;
  }

  // دستور /status
  if (text === "/status") {
    const stats = await getUserStats(env, userId);
    const isAdm = userId === ADMIN_ID;
    const firstSeenStr = stats.firstSeen ? new Date(stats.firstSeen).toLocaleDateString("fa-IR") : "نامشخص";

    let statusText = "";
    if (isAdm) {
      const users = await getAllowedUsers(env);
      const totalStarts = await getTotalStarts(env);
      const todayStarts = await getTodayStarts(env);
      const blockedUsers = await getBlockedUsers(env);

      let totalAnalysesAll = 0;
      let activeCount = 0;
      let idleCount = 0;
      for (const uid of users) {
        const s = await getUserStats(env, uid);
        const count = s.totalCount || 0;
        totalAnalysesAll += count;
        if (count > 0) activeCount++;
        else idleCount++;
      }

      statusText = `📊 <b>داشبورد آماری ربات (گزارش جامع مدیریت):</b>\n\n` +
        `👥 <b>وضعیت کاربران:</b>\n` +
        `• کل کاربران مجاز: <b>${users.length} نفر</b>\n` +
        `• 🟢 کاربران فعال (دارای آنالیز): <b>${activeCount} نفر</b>\n` +
        `• 🟡 کاربران معلق (بدون آنالیز): <b>${idleCount} نفر</b>\n` +
        `• 🚫 مسدودکنندگان ربات (بلاک): <b>${blockedUsers.length} نفر</b>\n\n` +
        `🚀 <b>آمار استارت‌ها و تحلیل‌ها:</b>\n` +
        `• 🔢 کل استارت‌ها: <b>${totalStarts}</b> بار\n` +
        `• 📅 استارت‌های امروز: <b>${todayStarts}</b> بار\n` +
        `• 🎬 مجموع تحلیل‌های موفق: <b>${totalAnalysesAll} بار</b>\n\n` +
        `👤 <b>آمار مصرف شخصی شما:</b>\n` +
        `• دفعات استارت: <b>${stats.startCount || 0}</b> | آنالیزهای شخصی: <b>${stats.totalCount || 0}</b> بار`;
    } else {
      statusText = `📊 <b>وضعیت حساب شما:</b>\n\n` +
        `👤 شناسه کاربری: <code>${userId}</code>\n` +
        `🎖 سطح دسترسی: <b>✅ کاربر مجاز</b>\n` +
        `🚀 دفعات استارت ربات: <b>${stats.startCount || 0}</b> بار\n` +
        `📈 تعداد کل آنالیزها: <b>${stats.totalCount || 0}</b> بار\n` +
        `📅 تاریخ اولین عضویت: <b>${firstSeenStr}</b>\n` +
        `⏱ آخرین فعالیت: <b>${stats.lastUsed ? new Date(stats.lastUsed).toLocaleString("fa-IR") : "هنوز ثبت نشده"}</b>`;
    }

    const donateLink = await getDonateLink(env);
    await sendMessage(chatId, statusText, {
      reply_markup: mainUserKeyboard(isAdm, donateLink),
    });
    return;
  }

  // دستور /broadcast (اختصاصی ادمین)
  if (text === "/broadcast") {
    if (!isAdmin) {
      await sendMessage(chatId, "⛔ این بخش فقط برای ادمین ربات در دسترس است.");
      return;
    }
    await env.BOT_KV.put(`state_${userId}`, "waiting_broadcast", { expirationTtl: 600 });
    const users = await getAllowedUsers(env);
    const recipientCount = users.filter((id) => id !== ADMIN_ID).length;

    await sendMessage(
      chatId,
      `📢 <b>ارسال پیام همگانی به تمام کاربران</b>\n\n` +
      `👥 تعداد کاربران دریافت‌کننده: <b>${recipientCount} نفر</b>\n\n` +
      `لطفاً متنی که می‌خواهید ارسال شود را بنویسید.\n` +
      `<i>(امکان استفاده از ایموجی، متن بولد و لینک وجود دارد)</i>\n\n` +
      `جهت انصراف، کلمه <b>لغو</b> یا دستور <code>/admin</code> را بفرستید.`,
      {
        reply_markup: {
          inline_keyboard: [[{ text: "🔙 انصراف و برگشت", callback_data: "admin_panel" }]],
        },
      }
    );
    return;
  }

  // دستور /quota (داشبورد سهمیه و وضعیت کلیدها - اختصاصی ادمین)
  if (text === "/quota") {
    if (!isAdmin) {
      await sendMessage(chatId, "⛔ این بخش فقط برای ادمین ربات در دسترس است.");
      return;
    }
    const quotaText = await getQuotaReport(env);
    await sendMessage(chatId, quotaText, {
      reply_markup: {
        inline_keyboard: [
          [{ text: "🔄 تست آنلاین اتصال و سلامت کلیدها", callback_data: "test_keys" }],
          [{ text: "🔙 منوی پنل ادمین", callback_data: "admin_panel" }],
        ],
      },
    });
    return;
  }

  if (text === "/clearcache" || text === "/cleancache") {
    if (!isAdmin) return sendMessage(chatId, "این دستور ویژه ادمین است.");
    if (text === "/clearcache") return sendMessage(chatId, "کش تحلیل‌ها حذف شود؟", confirmAction("admin_clear_cache"));
    const msg = await sendMessage(chatId, "در حال بررسی فرمول‌ها…");
    if (msg.ok) await cacheBatch(env, chatId, msg.result.message_id, "clean");
    return;
  }

  // ماشین وضعیت‌های ادمین
  if (isAdmin) {
    const state = currentState;
    const donateLink = await getDonateLink(env);

    if (state === "waiting_add") {
      await env.BOT_KV.delete(`state_${userId}`);

      if (text === "/admin" || text === "لغو" || text === "انصراف") {
        await sendMessage(chatId, "⚙️ <b>پنل مدیریت ادمین:</b>", { reply_markup: await adminKeyboard(env, donateLink) });
        return;
      }

      const newId = parseUserId(text);
      if (isNaN(newId) || newId <= 0) {
        await sendMessage(chatId, "❌ آیدی نامعتبر بود. لطفاً فقط عدد آیدی عددی تلگرام را بفرستید.", {
          reply_markup: await adminKeyboard(env, donateLink),
        });
        return;
      }
      if (await revoked(env, newId)) await env.BOT_KV.delete("revoked_" + newId);
      const users = await getAllowedUsers(env);
      if (users.includes(newId)) {
        await sendMessage(chatId, `ℹ️ کاربر <code>${newId}</code> از قبل در لیست کاربران مجاز قرار دارد.`, {
          reply_markup: await adminKeyboard(env, donateLink),
        });
        return;
      }

      users.push(newId);
      await setAllowedUsers(env, users);
      await sendMessage(chatId, `✅ کاربر با شناسه <a href="tg://user?id=${newId}">${newId}</a> با موفقیت اضافه شد و اکنون دسترسی دارد!`, {
        reply_markup: await adminKeyboard(env, donateLink),
      });

      // ارسال پیام تبریک به کاربر افزوده شده
      try {
        await sendMessage(
          newId,
          `🎉 <b>تبریک! دسترسی شما به ربات تحلیلگر یوتیوب توسط ادمین فعال شد.</b>\n\nهم‌اکنون می‌توانید لینک ویدیوی یوتیوب را ارسال نمایید.`,
          { reply_markup: mainUserKeyboard(false, donateLink) }
        );
      } catch {}
      return;
    }

    if (state === "waiting_find_user") {
      await env.BOT_KV.delete(`state_${userId}`);

      if (text === "/admin" || text === "لغو" || text === "انصراف") {
        await sendMessage(chatId, "⚙️ <b>پنل مدیریت ادمین:</b>", { reply_markup: await adminKeyboard(env, donateLink) });
        return;
      }

      const targetId = parseUserId(text);
      if (isNaN(targetId) || targetId <= 0) {
        await sendMessage(chatId, "❌ شناسه نامعتبر بود. لطفاً فقط عدد آیدی عددی تلگرام را بفرستید.", {
          reply_markup: {
            inline_keyboard: [[{ text: "🔙 برگشت به لیست اعضا", callback_data: "admin_list" }]],
          },
        });
        return;
      }

      await sendUserCard(chatId, targetId, env, null, 1);
      return;
    }

    if (state === "waiting_remove_id") {
      await env.BOT_KV.delete(`state_${userId}`);

      if (text === "/admin" || text === "لغو" || text === "انصراف") {
        await sendMessage(chatId, "⚙️ <b>پنل مدیریت ادمین:</b>", { reply_markup: await adminKeyboard(env, donateLink) });
        return;
      }

      const targetId = parseUserId(text);
      if (isNaN(targetId) || targetId <= 0) {
        await sendMessage(chatId, "❌ شناسه نامعتبر بود. لطفاً فقط عدد آیدی عددی تلگرام را بفرستید.", {
          reply_markup: {
            inline_keyboard: [[{ text: "🔙 برگشت به پنل ادمین", callback_data: "admin_panel" }]],
          },
        });
        return;
      }

      const users = await getAllowedUsers(env);
      if (!users.includes(targetId)) {
        await sendMessage(chatId, `ℹ️ کاربر با شناسه <code>${targetId}</code> در لیست اعضای مجاز ربات وجود ندارد.`, {
          reply_markup: await adminKeyboard(env, donateLink),
        });
        return;
      }

      if (targetId === ADMIN_ID) return sendMessage(chatId, "امکان حذف ادمین وجود ندارد.");
      return sendMessage(chatId, "دسترسی کاربر " + targetId + " قطع شود؟", confirmAction("rem_" + targetId));

    }

    if (state === "waiting_donate") {
      await env.BOT_KV.delete(`state_${userId}`);

      if (text === "/admin" || text === "لغو" || text === "انصراف") {
        await sendMessage(chatId, "⚙️ <b>پنل مدیریت ادمین:</b>", { reply_markup: await adminKeyboard(env, donateLink) });
        return;
      }

      let link;
      try { link = new URL(text); } catch {}
      if (!link || !["https:", "http:"].includes(link.protocol) || link.username || link.password || text.length > 1024) {
        await sendMessage(
          chatId,
          "❌ آدرس نامعتبر است! لینک حمایت مالی حتماً باید با <code>https://</code> یا <code>http://</code> آغاز شود.\nعملیات ثبت لغو شد.",
          { reply_markup: await adminKeyboard(env, donateLink) }
        );
        return;
      }

      await setDonateLink(env, text.trim());
      await sendMessage(
        chatId,
        `✅ <b>لینک دونیت با موفقیت ذخیره و فعال شد!</b>\n\n` +
        `🔗 آدرس: <code>${escapeHtml(text.trim())}</code>\n\n` +
        `از این پس دکمه شیشه‌ای حمایت مالی در زیر تمام آنالیزها و منوی کاربران قرار خواهد گرفت.`,
        { reply_markup: await adminKeyboard(env, text.trim()) }
      );
      return;
    }

    if (state === "waiting_broadcast") {
      await env.BOT_KV.delete(`state_${userId}`);

      if (text === "/admin" || text === "لغو" || text === "انصراف") {
        await sendMessage(chatId, "⚙️ <b>پنل مدیریت ادمین:</b>", { reply_markup: await adminKeyboard(env, donateLink) });
        return;
      }

      if (text.length > 3800) return sendMessage(chatId, "پیام همگانی باید حداکثر ۳۸۰۰ نویسه باشد.");
      await env.BOT_KV.put(`broadcast_${userId}`, escapeHtml(text), { expirationTtl: 600 });
      const users = await getAllowedUsers(env);
      const recipientCount = users.filter((id) => id !== ADMIN_ID).length;

      const previewText = `📢 <b>پیش‌نمایش پیام همگانی:</b>\n\n` +
        `────────────\n` +
        `${escapeHtml(text)}\n` +
        `────────────\n\n` +
        `👥 این پیام برای <b>${recipientCount} کاربر</b> ارسال خواهد شد.\n\n` +
        `آیا برای ارسال به تمام کاربران مطمئن هستید؟`;

      await sendMessage(chatId, previewText, {
        reply_markup: {
          inline_keyboard: [
            [
              { text: "✅ تایید و ارسال نهایی", callback_data: "bcast_confirm" },
              { text: "❌ لغو ارسال", callback_data: "bcast_cancel" },
            ],
          ],
        },
      });
      return;
    }
  }

  // پردازش لینک یوتیوب
  const items = links([text, ...embedded].join("\n"));
  if (items.length) return chooseVideo(env, chatId, items);

  // اگر متن فرستاده شده لینک یوتیوب نبود
  const donateLink = await getDonateLink(env);
  await sendMessage(
    chatId,
    `❓ <b>لینک معتبر یوتیوب یافت نشد!</b>\n\n` +
    `لطفاً یک لینک معتبر بفرستید یا از دکمه‌های زیر استفاده کنید:`,
    { reply_markup: mainUserKeyboard(isAdmin, donateLink) }
  );
}

// ─── Worker Entry ─────────────────────────────────────────────
export default {
  async fetch(request, env, ctx) {
    setupConfig(env);
    if (request.method !== "POST") {
      return new Response("YouTube Analyzer Bot ✅ Active & Running", { status: 200 });
    }
    if (!env.WEBHOOK_SECRET || !TELEGRAM_TOKEN || !Number.isSafeInteger(ADMIN_ID) || ADMIN_ID <= 0)
      return new Response("Missing configuration", { status: 503 });
    if (request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.WEBHOOK_SECRET)
      return new Response("Forbidden", { status: 403 });
    const update = await request.json().catch(() => null);
    if (!update) return new Response("Invalid JSON", { status: 400 });
    ctx.waitUntil(handleUpdate(update, env).catch(async () => {
      const chat = update.callback_query?.message?.chat?.id || update.message?.chat?.id;
      if (chat) await sendMessage(chat, "عملیات کامل نشد. لطفاً کمی بعد دوباره امتحان کنید.");
    }));
    return new Response("OK", { status: 200 });
  },
  async scheduled(event, env, ctx) {
    setupConfig(env);
    ctx.waitUntil(processBroadcastJob(env, true));
  },
};
