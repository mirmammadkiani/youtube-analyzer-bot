import { local, count, esc } from "./telegram.js";

// Edits only. A deleted status message must never start a stream of new messages.
export function trackJob({ job, lang, action, rows, tg, check, messageId }) {
  const t = local(lang);
  const controller = new AbortController();
  let stopped = false,
    timer,
    editing,
    retryAt = 0;
  const retrying = t("دارم دوباره تلاش می‌کنم", "I’m trying again");
  let stage = ["study", "sub", "translate", "generate"].includes(job.mode)
    ? t("در حال آماده‌سازی زیرنویس", "Preparing subtitles")
    : t("در حال آماده‌سازی درخواست", "Preparing your request");
  function schedule() {
    if (!stopped) timer = setTimeout(tick, 20000);
  }
  function tick() {
    if (stopped) return;
    try {
      check();
    } catch (error) {
      controller.abort(error);
      return;
    }
    const id = messageId();
    if (!id || Date.now() < retryAt) return schedule();
    const elapsed = Math.floor((Date.now() - job.started) / 1000);
    const time =
      Math.floor(elapsed / 60) + ":" + String(elapsed % 60).padStart(2, "0");
    const text =
      "⏳ <b>" +
      esc(action) +
      "</b>  ·  #" +
      job.id +
      "\n" +
      esc(job.title) +
      "\n\n" +
      stage +
      "…\n" +
      t("زمان سپری‌شده", "Elapsed") +
      "  <code>" +
      time.replace(/\d/g, (d) => count(Number(d), lang)) +
      "</code>\n" +
      t("نتیجه رو همین‌جا برات می‌فرستم.", "I’ll send the result here.");
    editing = tg
      .call(
        "editMessageText",
        {
          chat_id: job.uid,
          message_id: id,
          text,
          parse_mode: "HTML",
          reply_markup: { inline_keyboard: rows },
          link_preview_options: { is_disabled: true },
        },
        false,
      )
      .catch((e) => {
        if (e.retryMs) retryAt = Date.now() + e.retryMs;
      })
      .finally(() => {
        editing = undefined;
        schedule();
      });
  }
  schedule();
  return {
    signal: controller.signal,
    attempt(fallback) {
      const announce = fallback && stage !== retrying;
      stage = fallback
        ? retrying
        : t("منتظر پاسخ هوش مصنوعی", "Waiting for the AI response");
      if (announce && !stopped && !editing) {
        clearTimeout(timer);
        tick();
      }
    },
    sending() {
      stage = t("در حال ارسال نتیجه", "Sending your result");
    },
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await editing;
    },
  };
}
