import { watch } from "./youtube.js";
import { labels } from "./ai.js";
export const esc = (s) =>
  String(s ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
export const b = (text, callback_data, style) => ({
  text,
  callback_data,
  style,
});
export const link = (text, url) => ({ text, url });
export const keyboard = (rows) => ({
  inline_keyboard: rows.filter((row) => row.length),
});
export const local = (lang) => (fa, en) => (lang === "en" ? en : fa);
export const count = (n, lang = "fa") =>
  Number(n).toLocaleString(lang === "fa" ? "fa-IR" : "en-US");
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
export function commands(lang = "fa", admin = false) {
  const t = local(lang);
  return [
    { command: "start", description: t("خانه", "Home") },
    {
      command: "library",
      description: t("ویدیوهای ذخیره‌شده", "Saved videos"),
    },
    {
      command: "jobs",
      description: t("پیگیری و لغو درخواست‌ها", "Track or cancel requests"),
    },
    {
      command: "settings",
      description: t("زبان و تنظیمات", "Language and settings"),
    },
    {
      command: "help",
      description: t("راهنما و پشتیبانی", "Help and support"),
    },
    { command: "cancel", description: t("بازگشت به خانه", "Return home") },
    ...(admin
      ? [
          {
            command: "admin",
            description: t("مدیریت استودیو", "Studio administration"),
          },
          {
            command: "members",
            description: t("اعضا و آمار فعالیت", "Members and activity"),
          },
        ]
      : []),
  ];
}

export function renderArticle(job, result) {
  const lang = job.lang,
    t = local(lang);
  const tag = {
    quick: t("خلاصه", "Brief"),
    deep: t("تحلیل", "Analysis"),
    timeline: t("فصل‌های ویدیو", "Chapters"),
    ask: t("پاسخ به پرسش", "Answer"),
  }[job.mode];
  const stamp = (raw, hh, mm, ss) => {
    const sec = Number(hh || 0) * 3600 + Number(mm) * 60 + Number(ss);
    if (+ss > 59 || (hh && +mm > 59)) return raw;
    return (
      '<a href="' + watch(job.video) + "&amp;t=" + sec + 's">' + raw + "</a>"
    );
  };
  const header = esc(job.title);
  const blocks = result.text
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      const title = /^#{1,4}\s+/.test(s);
      const normalized = s.replace(
        /[۰-۹٠-٩]+(?=:[۰-۹٠-٩]+)|(?<=:)[۰-۹٠-٩]+/g,
        (n) => n.replace(/./g, (v) => String(v.charCodeAt(0) & 15)),
      );
      const html = esc(
        normalized.replace(/^#{1,4}\s+/, "").replace(/^[-*] /, "• "),
      )
        .replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>")
        .replace(/\b(?:(\d{1,2}):)?(\d{1,3}):(\d{2})\b/g, stamp);
      return title ? "<h3>" + html + "</h3>" : "<p>" + html + "</p>";
    });
  const by =
    tag +
    "  ·  " +
    labels[result.model] +
    (result.cached ? "  ·  " + t("ذخیره‌شده", "Cached") : "");
  const rich =
    "<h2>" +
    header +
    "</h2><p><i>" +
    by +
    "</i></p>" +
    (job.question ? "<blockquote>" + esc(job.question) + "</blockquote>" : "") +
    blocks.join("");
  const simple =
    "<b>" +
    header +
    "</b>\n<i>" +
    by +
    "</i>\n\n" +
    blocks
      .join("\n\n")
      .replace(/<\/?p>/g, "")
      .replace(/<(\/?)h3>/g, "<$1b>");
  return { rich, simple, by };
}

export class Telegram {
  constructor(token) {
    this.root = "https://api.telegram.org/bot" + token + "/";
  }
  async call(method, body, again = true) {
    const multipart = body instanceof FormData;
    let res;
    try {
      res = await fetch(this.root + method, {
        method: "POST",
        redirect: "manual",
        headers: multipart ? {} : { "Content-Type": "application/json" },
        body: multipart ? body : JSON.stringify(body),
        signal: AbortSignal.timeout(multipart ? 35000 : 10000),
      });
    } catch {
      throw Error("TG_NETWORK");
    }
    const data = await res.json().catch(() => ({}));
    if (data.ok) return data.result;
    if (data.description?.includes("message is not modified")) return true;
    if (data.error_code === 429 && again && data.parameters?.retry_after <= 8) {
      await pause(data.parameters.retry_after * 1000 + 200);
      return this.call(method, body, false);
    }
    const error = Error("TG_" + (data.error_code || res.status));
    if (
      data.error_code === 429 &&
      Number.isFinite(data.parameters?.retry_after)
    )
      error.retryMs = data.parameters.retry_after * 1000 + 300;
    throw error;
  }
  async page(chat, text, rows = [], messageId, preview) {
    const payload = {
      chat_id: chat,
      text,
      parse_mode: "HTML",
      reply_markup: keyboard(rows),
      link_preview_options: preview
        ? { url: preview, prefer_large_media: true, show_above_text: true }
        : { is_disabled: true },
    };
    if (messageId) {
      try {
        return await this.call("editMessageText", {
          ...payload,
          message_id: messageId,
        });
      } catch (e) {
        if (e.message !== "TG_400") throw e;
      }
    }
    return this.call("sendMessage", payload);
  }
  async resend(chat, id, caption, rows = []) {
    return this.call("sendDocument", {
      chat_id: chat,
      document: id,
      caption,
      reply_markup: keyboard(rows),
    });
  }
  async file(chat, name, content, caption, rows = []) {
    const form = new FormData();
    form.set("chat_id", String(chat));
    form.set(
      "document",
      new Blob([content], {
        type: name.endsWith(".pdf")
          ? "application/pdf"
          : "text/plain;charset=UTF-8",
      }),
      name,
    );
    form.set("caption", caption);
    if (rows.length) form.set("reply_markup", JSON.stringify(keyboard(rows)));
    return this.call("sendDocument", form);
  }
  async article(chat, job, result, rows) {
    const { rich, simple, by } = renderArticle(job, result);
    try {
      return await this.call("sendRichMessage", {
        chat_id: chat,
        rich_message: {
          html: rich,
          is_rtl: job.lang === "fa",
          skip_entity_detection: true,
        },
        reply_markup: keyboard(rows),
      });
    } catch (e) {
      if (!["TG_400", "TG_404"].includes(e.message)) throw e;
    }
    if (simple.length <= 3950) return this.page(chat, simple, rows);
    return this.file(
      chat,
      job.video + "." + job.mode + ".txt",
      job.title + "\n" + watch(job.video) + "\n\n" + result.text,
      by,
      rows,
    );
  }
}
