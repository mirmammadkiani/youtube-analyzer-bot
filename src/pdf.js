// Self-contained A4 output. Embedded DejaVu Sans subset, no external renderer.
import font from "./vendor/font.js";
import bidiFactory from "./vendor/bidi.mjs";
const bidi = bidiFactory();
const hex = (n) => n.toString(16).padStart(4, "0");
const glyph = (c) => font.glyphs[c] || font.glyphs["?"];
function shape(s) {
  const chars = Array.from(s);
  const joined = chars
    .map((c, i) => {
      const f = font.forms[c];
      if (!f) return c;
      const prev = font.forms[chars[i - 1]]?.initial && f.final;
      const next = font.forms[chars[i + 1]]?.final && f.initial;
      return (
        (prev && next && f.medial) ||
        (prev && f.final) ||
        (next && f.initial) ||
        f.isolated ||
        c
      );
    })
    .join("");
  return bidi
    .getReorderedString(joined, bidi.getEmbeddingLevels(joined))
    .replace(/[\u200c-\u200f]/g, "");
}
const width = (s, size) =>
  (Array.from(s).reduce((n, c) => n + glyph(c)[1], 0) * size) / 1000;
const rtl = (s) => /[\u0600-\u06ff]/.test(s);
function* wrap(text, size) {
  let line = "",
    w = 0;
  for (const word of text.split(/\s+/)) {
    if (!word) continue;
    const value = width(word, size);
    if (w + value + size > 455 && line) {
      yield line;
      line = "";
      w = 0;
    }
    if (line) {
      line += " ";
      w += size * 0.32;
    }
    for (const c of word) {
      const advance = width(c, size);
      if (w + advance > 455) {
        yield line;
        line = "";
        w = 0;
      }
      line += c;
      w += advance;
    }
  }
  if (line) yield line;
}
export function makePdf(title, blocks) {
  const objs = ["", ""];
  const add = (body) => objs.push(body);
  const stream = (s, extra = "") =>
    "<< /Length " +
    s.length +
    " " +
    extra +
    " >>\nstream\n" +
    s +
    "\nendstream";
  const bytes = atob(font.bytes);
  const file = add(stream(bytes, "/Length1 " + bytes.length));
  const descriptor = add(
    "<< /Type /FontDescriptor /FontName /DejaVuSans /Flags 4 /FontBBox [-1100 -500 1900 1300] /ItalicAngle 0 /Ascent 930 /Descent -236 /CapHeight 730 /StemV 80 /FontFile2 " +
      file +
      " 0 R >>",
  );
  const widths = [],
    map = new Map();
  for (const [c, [gid, w]] of Object.entries(font.glyphs)) {
    widths[gid] = w;
    map.set(
      gid,
      "<" + hex(gid) + "> <" + hex(c.normalize("NFKC").charCodeAt(0)) + ">",
    );
  }
  const cid = add(
    "<< /Type /Font /Subtype /CIDFontType2 /BaseFont /DejaVuSans /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor " +
      descriptor +
      " 0 R /CIDToGIDMap /Identity /W [0 [" +
      Array.from(widths, (w) => w ?? 0).join(" ") +
      "]] >>",
  );
  let cmap =
    "/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def /CMapName /Adobe-Identity-UCS def /CMapType 2 def 1 begincodespacerange <0000> <FFFF> endcodespacerange\n";
  const pairs = [...map.values()];
  for (let i = 0; i < pairs.length; i += 90) {
    const part = pairs.slice(i, i + 90);
    cmap += part.length + " beginbfchar\n" + part.join("\n") + "\nendbfchar\n";
  }
  const unicode = add(
    stream(
      cmap + "endcmap CMapName currentdict /CMap defineresource pop end end",
    ),
  );
  const face = add(
    "<< /Type /Font /Subtype /Type0 /BaseFont /DejaVuSans /Encoding /Identity-H /DescendantFonts [" +
      cid +
      " 0 R] /ToUnicode " +
      unicode +
      " 0 R >>",
  );
  const pages = [];
  let y = 0,
    content = "";
  function draw(s, size, top, color) {
    const visual = shape(s);
    const scale = Math.min(1, 495 / Math.max(1, width(visual, size)));
    const x = rtl(s) ? 545 - width(visual, size) * scale : 50;
    const encoded = Array.from(visual, (c) => hex(glyph(c)[0])).join("");
    content +=
      "BT " +
      color +
      " rg /F " +
      size +
      " Tf " +
      (100 * scale).toFixed(2) +
      " Tz " +
      x.toFixed(2) +
      " " +
      top +
      " Td <" +
      encoded +
      "> Tj ET\n";
  }
  function finish() {
    if (!content) return;
    const contents = add(stream(content));
    pages.push(
      add(
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F " +
          face +
          " 0 R >> >> /Contents " +
          contents +
          " 0 R >>",
      ),
    );
    content = "";
  }
  const accent = "0.02 0.41 0.44";
  function line(s, size, color) {
    if (y < 60) {
      finish();
      content = accent + " rg 50 789 495 2 re f\n";
      draw("MEOWTUBE     /     " + (pages.length + 1), 10, 802, accent);
      y = 755;
    }
    draw(s, size, y, color);
    y -= size + 8;
  }
  for (const s of wrap(title, 17)) line(s, 17, "0.07 0.15 0.26");
  for (const block of blocks) {
    if (block.tag) {
      if (y < 90) y = 0;
      line(block.tag, 10, accent);
    }
    for (const s of wrap(block.text, 12)) line(s, 12, "0.12 0.17 0.24");
    y -= 5;
  }
  finish();
  objs[0] = "<< /Type /Catalog /Pages 2 0 R >>";
  objs[1] =
    "<< /Type /Pages /Count " +
    pages.length +
    " /Kids [" +
    pages.map((n) => n + " 0 R").join(" ") +
    "] >>";
  let data = "%PDF-1.7\n",
    index = "xref\n0 " + (objs.length + 1) + "\n0000000000 65535 f \n";
  objs.forEach((s, i) => {
    index += String(data.length).padStart(10, "0") + " 00000 n \n";
    data += i + 1 + " 0 obj\n" + s + "\nendobj\n";
  });
  data +=
    index +
    "trailer\n<< /Size " +
    (objs.length + 1) +
    " /Root 1 0 R >>\nstartxref\n" +
    data.length +
    "\n%%EOF\n";
  const result = new Uint8Array(data.length);
  for (let i = 0; i < data.length; i++) result[i] = data.charCodeAt(i);
  return result;
}
