"""Build the bundled DejaVu Sans subset. Run with fonttools and a local DejaVuSans.ttf."""
import sys, json, base64, io, unicodedata as ud
from pathlib import Path
from fontTools import subset
from fontTools.ttLib import TTFont

font = TTFont(sys.argv[1], recalcTimestamp=False)
out = Path("src/vendor")
out.mkdir(exist_ok=True)
license = font["name"].getDebugName(13)
assert license and "Permission" in license
(out / "DejaVu-LICENSE.txt").write_text("\n".join(line.rstrip() for line in license.splitlines())+"\n", encoding="utf8")
options = subset.Options()
options.hinting = False
options.layout_features = []
sub = subset.Subsetter(options)
sub.populate(unicodes=[cp for cp in font.getBestCmap() if cp < 0x250 or
    0x600 <= cp < 0x700 or 0x2000 <= cp < 0x2070 or 0xfb50 <= cp <= 0xfeff])
sub.subset(font)
buf = io.BytesIO()
font.save(buf)
forms = {}
glyphs = {}
for cp, name in font.getBestCmap().items():
    glyphs[chr(cp)] = [font.getGlyphID(name), round(font["hmtx"][name][0]*1000/font["head"].unitsPerEm)]
    parts = ud.decomposition(chr(cp)).split()
    if len(parts)==2 and parts[0] in ("<isolated>", "<final>", "<initial>", "<medial>"):
        forms.setdefault(chr(int(parts[1],16)), {})[parts[0][1:-1]] = chr(cp)
data = dict(forms=forms, glyphs=glyphs, bytes=base64.b64encode(buf.getvalue()).decode())
(out / "font.js").write_text("export default "+json.dumps(data,ensure_ascii=False)+";\n", encoding="utf8")
