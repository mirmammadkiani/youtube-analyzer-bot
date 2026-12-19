import { b, esc, local, count, link } from "./telegram.js";
import { clock, watch } from "./youtube.js";
import { makePdf } from "./pdf.js";

const ignored = new Set(
  "that this from your they have will with what were when know into about these their like just there some them then which where very going really would could more only than want should also does here been because don't music applause برای اینکه هستیم کنید کردن خیلی وقتی اینجا داریم باید اینها بودیم میشه داریم نیست یعنی باشه اونها".split(
    " ",
  ),
);
const words = (s) =>
  (
    s
      .toLowerCase()
      .match(
        /[a-z]+(?:'[a-z]+)?|[\u0621-\u063a\u0641-\u064a\u067e\u0686\u0698\u06a9\u06af\u06cc\u200c]+/gu,
      ) || []
  ).filter((w) => w.length >= 4 && w.length <= 30 && !ignored.has(w));
const seek = (id, c) => watch(id) + "&t=" + Math.floor(c.start / 1000) + "s";
const stamp = (id, c) =>
  '<a href="' + esc(seek(id, c)) + '">' + clock(c.start) + "</a>";
const plain = (s) => s.replace(/[\r\n]+/g, " ").trim();

export function lesson(lines) {
  const freq = new Map(),
    examples = new Map();
  for (const cue of lines) {
    for (const word of words(cue.text)) {
      freq.set(word, (freq.get(word) || 0) + 1);
      if (
        cue.text.length <= 230 &&
        cue.text.length > word.length + 6 &&
        (!examples.has(word) ||
          examples.get(word).text.length < cue.text.length)
      )
        examples.set(word, cue);
    }
  }
  const terms = [...examples.keys()]
    .sort((a, b) => freq.get(b) - freq.get(a))
    .slice(0, 40);
  const cards = terms
    .map((term) => {
      const cue = examples.get(term);
      const re = new RegExp(
        "(?<![a-z\\u0600-\\u06ff])" + term + "(?![a-z\\u0600-\\u06ff])",
        "giu",
      );
      return {
        term,
        cue,
        n: freq.get(term),
        question: plain(cue.text).replace(re, "____"),
      };
    })
    .filter((c) => c.question.includes("____"));
  const picks = [];
  const step = Math.max(1, Math.ceil(lines.length / 8));
  for (let i = 0; i < lines.length; i += step) {
    let best = -1,
      pick;
    for (const cue of lines.slice(i, i + step)) {
      const score = [...new Set(words(cue.text))].reduce(
        (s, w) => s + Math.log(1 + freq.get(w)),
        0,
      );
      if (score > best) {
        best = score;
        pick = cue;
      }
    }
    picks.push(pick);
  }
  return { cards, picks };
}

export async function transcriptPdf(tg, uid, job, lines) {
  let blocks = [],
    length = 0,
    part = 1;
  async function send() {
    const pdf = makePdf(job.title, blocks);
    await tg.file(
      uid,
      job.video + "." + job.lang + "." + part + ".pdf",
      pdf,
      job.title + " · " + part,
    );
    part++;
    length = 0;
    blocks = [];
  }
  for (const cue of lines) {
    if (length >= 30000 || blocks.length >= 500) await send();
    const last = blocks.at(-1);
    if (last && last.text.length < 320 && !cue.separate)
      last.text += " " + cue.text;
    else
      blocks.push({
        tag: cue.start == null ? "" : clock(cue.start),
        text: cue.text,
      });
    length += cue.text.length;
  }
  if (blocks.length) await send();
}

export function studyMenu(job, lang) {
  const t = local(lang),
    key = "learn:" + job.id + ":";
  return [
    [
      b(t("مرور سریع", "Review"), key + "review"),
      b(t("جست‌وجوی متن", "Search"), key + "search"),
    ],
    [
      b(
        t("واژه‌ها و عبارت‌های پرتکرار", "Words & recurring phrases"),
        key + "terms",
      ),
    ],
    [
      b(t("فلش‌کارت", "Flashcards"), key + "card:0"),
      b(t("آزمون جای‌خالی", "Fill the gap"), key + "quiz:0"),
    ],
    [
      b(t("متن زمان‌دار · PDF", "Transcript PDF"), key + "pdf"),
      b(t("ویدیو", "Video"), "v:" + job.video),
    ],
  ];
}
export async function study(c, id, op, index = 0, query = "") {
  const { db, user: u, tg, env, page } = c,
    t = local(u.lang);
  const job = db.one(
    "SELECT * FROM jobs WHERE id=? AND uid=? AND status='done' AND mode IN ('study','sub') AND lang IN ('fa','en')",
    id,
    u.id,
  );
  if (!job || !db.prefs().subtitles)
    return page(t("این متن در دسترس نیست.", "Transcript unavailable."));
  const key = "learn:" + id + ":";
  const menu = studyMenu(job, u.lang);
  const track = await env.BOT_KV.get(
    "v3:track:" + job.video + ":" + job.lang,
    "json",
  );
  if (!track?.lines?.length)
    return page(t("متن ذخیره‌شده پیدا نشد.", "Saved transcript unavailable."), [
      [
        b(
          t("دریافت متن", "Load transcript"),
          "study:" + job.video + ":" + job.lang,
        ),
      ],
    ]);
  const lines = track.lines;
  if (op === "pdf") return transcriptPdf(tg, u.id, job, lines);
  if (op === "search") {
    db.state(u.id, "find:" + id);
    return page(
      t("کلمه یا عبارت موردنظرت رو بفرست.", "Send a word or phrase."),
      [[b(t("بازگشت", "Back"), key + "menu")]],
    );
  }
  if (op === "find") {
    const normalize = (s) =>
      s
        .toLowerCase()
        .replace(/ي/g, "ی")
        .replace(/ك/g, "ک")
        .replace(/[\s\u200c]+/g, " ");
    const matches = lines.filter((x) =>
      normalize(x.text).includes(normalize(query)),
    );
    return page(
      t("نتیجه‌ها  ·  ", "Matches  ·  ") +
        count(matches.length, u.lang) +
        "\n\n" +
        matches
          .slice(0, 10)
          .map((x) => stamp(job.video, x) + "  " + esc(x.text.slice(0, 230)))
          .join("\n\n") +
        (matches.length > 10
          ? t("\n۱۰ نتیجهٔ اول", " \nFirst 10 results")
          : ""),
      menu,
    );
  }
  if (op === "menu") return page("<b>" + esc(job.title) + "</b>", menu);
  const { cards, picks } = lesson(lines);
  if (op === "terms") {
    const phrases = new Map();
    for (const cue of lines) {
      const tokens =
        cue.text
          .toLowerCase()
          .match(
            /[a-z']+|[\u0621-\u064a\u067e\u0686\u0698\u06a9\u06af\u06cc\u200c]+/gu,
          ) || [];
      for (let i = 0; i + 1 < tokens.length; i++) {
        const pair = tokens.slice(i, i + 2);
        if (!pair.some((w) => w.length >= 4 && !ignored.has(w))) continue;
        const term = pair.join(" ");
        if (term.length > 55) continue;
        const entry = phrases.get(term) || { term, cue, n: 0 };
        entry.n++;
        phrases.set(term, entry);
      }
    }
    const common = [...phrases.values()]
      .filter((x) => x.n > 1)
      .sort((a, b) => b.n - a.n)
      .slice(0, 8);
    const list = (items) =>
      items
        .map(
          (x) =>
            stamp(job.video, x.cue) +
            "  " +
            esc(x.term) +
            "  × " +
            count(x.n, u.lang),
        )
        .join("\n");
    return page(
      t("<b>واژه‌های متن</b>", "<b>Caption vocabulary</b>") +
        "\n" +
        (list(cards.slice(0, 12)) || "—") +
        "\n\n" +
        t("<b>عبارت‌های تکرارشده</b>", "<b>Recurring phrases</b>") +
        "\n" +
        (list(common) || "—"),
      menu,
    );
  }
  if (op === "review")
    return page(
      t(
        "<b>مرور ویدیو</b>\nگزیده‌ای از خود زیرنویس",
        "<b>Review</b>\nExcerpts from the captions",
      ) +
        "\n\n" +
        picks
          .map(
            (x) =>
              stamp(job.video, x) +
              "  " +
              esc(x.text.slice(0, 300)) +
              (x.text.length > 300 ? "…" : ""),
          )
          .join("\n\n"),
      menu,
    );
  const card = cards[index];
  if (!card || (op === "quiz" && cards.length < 4))
    return page(
      t(
        "برای این تمرین واژهٔ کافی پیدا نشد.",
        "Not enough words for this exercise.",
      ),
      menu,
    );
  const next = (index + 1) % cards.length;
  const back = [b(t("ابزار مطالعه", "Study tools"), key + "menu")];
  if (op === "quiz") {
    const choices = cards
      .filter(
        (x) => x !== card && !card.question.toLowerCase().includes(x.term),
      )
      .slice(0, 3)
      .map((x) => x.term);
    if (choices.length < 3)
      return page(t("گزینه‌های کافی پیدا نشد.", "Not enough options."), menu);
    const correct = Math.floor(Math.random() * 4);
    choices.splice(correct, 0, card.term);
    const buttons = [
      [b(t("سؤال بعدی", "Next question"), key + "quiz:" + next), ...back],
    ];
    return tg
      .call("sendPoll", {
        chat_id: u.id,
        type: "quiz",
        is_anonymous: true,
        question: card.question,
        options: choices.map((text) => ({ text })),
        correct_option_ids: [correct],
        explanation:
          clock(card.cue.start) + " · " + plain(card.cue.text).slice(0, 174),
        reply_markup: { inline_keyboard: buttons },
      })
      .catch((e) => {
        if (e.message !== "TG_400") throw e;
        return tg.page(
          u.id,
          esc(card.question) + "\n\n" + choices.map(esc).join("  ·  "),
          [[b(t("نمایش پاسخ", "Reveal"), key + "answer:" + index)], ...buttons],
        );
      });
  }
  const show = op === "answer";
  return page(
    "<b>" +
      t("کارت ", "Card ") +
      count(index + 1, u.lang) +
      " / " +
      count(cards.length, u.lang) +
      "</b>\n\n" +
      (show
        ? "<b>" +
          esc(card.term) +
          "</b>  ·  " +
          count(card.n, u.lang) +
          t(" بار", "\u00a0occurrences") +
          "\n" +
          esc(card.cue.text)
        : esc(card.question)),
    [
      [
        show
          ? link(t("پخش همین بخش", "Play excerpt"), seek(job.video, card.cue))
          : b(t("نمایش پاسخ", "Reveal"), key + "answer:" + index),
        b(t("بعدی", "Next"), key + "card:" + next),
      ],
      back,
    ],
  );
}
