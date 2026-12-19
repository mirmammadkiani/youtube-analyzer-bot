import { b, esc, local, count } from "./telegram.js";
import { valid } from "./youtube.js";
import { transcriptPdf } from "./study.js";

export function library(c, data, text, state, resultRows, modeName) {
  const { db, user: u, tg, page } = c,
    t = local(u.lang);
  const [type, id, option] = data.split(":");
  const back = [
    b(t("کتابخانه", "Library"), "saved"),
    b(t("خانه", "Home"), "home"),
  ];
  const unavailable = () =>
    tg.page(u.id, t("این مورد در دسترس نیست.", "Item unavailable."), [back]);
  const nav = (key, offset, more) => [
    ...(offset
      ? [b(t("قبلی", "Previous"), key + ":" + Math.max(0, offset - 7))]
      : []),
    ...(more ? [b(t("بعدی", "Next"), key + ":" + (offset + 7))] : []),
  ];
  const offset = (n) => Math.min(10000, Math.max(0, parseInt(n) || 0));
  const folder = (n) =>
    db.one("SELECT * FROM folders WHERE uid=? AND id=?", u.id, n);
  const folderList = () =>
    db.q(
      "SELECT f.*,count(m.video) n FROM folders f LEFT JOIN filing m ON f.id=m.folder AND f.uid=m.uid WHERE f.uid=? GROUP BY f.id ORDER BY f.id DESC",
      u.id,
    );
  if (!data && state.startsWith("folder:") && text) {
    const video = state.slice(7);
    const name = text.replace(/\s+/g, " ").trim();
    if (!name || name.length > 32)
      return page(
        t("نام پوشه باید بین ۱ تا ۳۲ حرف باشه.", "Use 1–32 characters."),
      );
    db.state(u.id);
    if (folderList().length >= 12)
      return page(t("حداکثر ۱۲ پوشه داری.", "Folder limit reached (12)."), [
        back,
      ]);
    db.q("INSERT OR IGNORE INTO folders(uid,name) VALUES(?,?)", u.id, name);
    const f = db.one(
      "SELECT id FROM folders WHERE uid=? AND name=?",
      u.id,
      name,
    );
    return library(
      c,
      valid(video) ? "fileIn:" + video + ":" + f.id : "folder:" + f.id,
      "",
      "",
      resultRows,
      modeName,
    );
  }
  if (type === "newFolder" && (!id || valid(id))) {
    db.state(u.id, "folder:" + (id || ""));
    return page(t("نام پوشهٔ جدید رو بفرست.", "Send a folder name."), [back]);
  }
  if (type === "folders" || (type === "organize" && valid(id))) {
    const moving = type === "organize";
    const list = folderList();
    const current =
      moving &&
      db.one("SELECT folder FROM filing WHERE uid=? AND video=?", u.id, id)
        ?.folder;
    return page(
      moving
        ? t("<b>ذخیره در پوشه</b>", "<b>Save to folder</b>")
        : t("<b>پوشه‌های من</b>", "<b>My folders</b>"),
      [
        ...list.map((f) => [
          b(
            (current === f.id ? "✓ " : "📁 ") +
              f.name +
              "  ·  " +
              count(f.n, u.lang),
            moving ? "fileIn:" + id + ":" + f.id : "folder:" + f.id,
          ),
        ]),
        ...(list.length < 12
          ? [
              [
                b(
                  t("＋ پوشهٔ جدید", "＋ New folder"),
                  moving ? "newFolder:" + id : "newFolder",
                  "primary",
                ),
              ],
            ]
          : []),
        ...(current
          ? [
              [
                b(
                  t("برداشتن از پوشه", "Remove from folder"),
                  "fileIn:" + id + ":0",
                ),
              ],
            ]
          : []),
        back,
      ],
    );
  }
  if (type === "fileIn" && valid(id) && /^\d{1,15}$/.test(option)) {
    if (+option && !folder(+option)) return unavailable();
    const saved = db.q(
      "UPDATE shelf SET saved=1,updated=? WHERE uid=? AND video=? RETURNING video",
      Date.now(),
      u.id,
      id,
    );
    if (!saved.length) return unavailable();
    if (+option)
      db.q("INSERT OR REPLACE INTO filing VALUES(?,?,?)", u.id, id, +option);
    else db.q("DELETE FROM filing WHERE uid=? AND video=?", u.id, id);
    return page(t("✓ کتابخانه به‌روز شد.", "✓ Library updated."), [
      ...(Number(option)
        ? [[b("📁 " + folder(+option).name, "folder:" + option)]]
        : []),
      [b(t("ویدیو", "Video"), "v:" + id)],
      back,
    ]);
  }
  if (type === "folder" && /^\d{1,15}$/.test(id)) {
    const f = folder(+id);
    if (!f) return unavailable();
    const off = offset(option);
    const items = db.q(
      "SELECT s.* FROM shelf s JOIN filing m ON s.uid=m.uid AND s.video=m.video WHERE m.uid=? AND m.folder=? AND s.saved=1 ORDER BY s.updated DESC LIMIT 8 OFFSET ?",
      u.id,
      f.id,
      off,
    );
    return page(
      "<b>📁 " +
        esc(f.name) +
        "</b>" +
        (items.length
          ? ""
          : t(
              "\nاز منوی ویدیو، «پوشه» رو بزن.",
              "\nUse Folder on a video to add it.",
            )),
      [
        ...items
          .slice(0, 7)
          .map((s) => [b(s.title.slice(0, 48), "v:" + s.video)]),
        nav("folder:" + id, off, items.length > 7),
        ...(!items.length && !off
          ? [
              [
                b(
                  t("حذف پوشهٔ خالی", "Delete empty folder"),
                  "emptyFolder:" + id,
                  "danger",
                ),
              ],
            ]
          : []),
        [b(t("همهٔ پوشه‌ها", "All folders"), "folders")],
        back,
      ],
    );
  }
  if (type === "emptyFolder" && /^\d{1,15}$/.test(id)) {
    db.q(
      "DELETE FROM folders WHERE uid=? AND id=? AND NOT EXISTS(SELECT 1 FROM filing WHERE folder=folders.id)",
      u.id,
      +id,
    );
    return library(c, "folders", "", "", resultRows, modeName);
  }
  if (type === "history") {
    const off = offset(id);
    const items = db.q(
      "SELECT j.id,j.mode,j.title FROM jobs j JOIN articles a ON a.job=j.id WHERE j.uid=? AND j.status='done' ORDER BY j.finished DESC LIMIT 8 OFFSET ?",
      u.id,
      off,
    );
    return page(
      t(
        "<b>تحلیل‌های من</b>\nخلاصه، تحلیل و فصل‌بندی جدید تا ۳۰ روز اینجا می‌مونن. پرسش‌های خصوصی ذخیره نمی‌شن.",
        "<b>My analyses</b>\nNew summaries, analyses and chapters stay here for 30 days. Private Q&A is excluded.",
      ),
      [
        ...items
          .slice(0, 7)
          .map((j) => [
            b(
              modeName(j.mode, u.lang) + " · " + j.title.slice(0, 38),
              "reopen:" + j.id,
            ),
          ]),
        nav("history", off, items.length > 7),
        back,
      ],
    );
  }
  if (["reopen", "paper", "vote"].includes(type) && /^\d{1,15}$/.test(id)) {
    const j = db.one(
      "SELECT * FROM jobs WHERE uid=? AND id=? AND status='done'",
      u.id,
      +id,
    );
    if (!j) return unavailable();
    if (type === "vote" && ["1", "0"].includes(option)) {
      db.q(
        "INSERT OR REPLACE INTO ratings(job,positive) VALUES(?,?)",
        j.id,
        +option,
      );
      return tg.page(
        u.id,
        t("ممنون، نظرت ثبت شد.", "Thanks, your rating was saved."),
      );
    }
    const a = db.one("SELECT * FROM articles WHERE job=?", j.id);
    if (!a) return unavailable();
    if (type === "paper")
      return transcriptPdf(
        tg,
        u.id,
        j,
        a.body
          .split("\n")
          .filter(Boolean)
          .map((s) => ({ text: s.replace(/^#+\s*/, ""), separate: true })),
      );
    return tg.article(
      u.id,
      j,
      { model: a.model, text: a.body, cached: true },
      resultRows(j),
    );
  }
  return null;
}
