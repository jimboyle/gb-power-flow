"""Inline data/geo.json, data/cfd.json, src/ireland.js, src/france.js and src/model.js into src/page.html -> index.html (single self-contained page)."""
from pathlib import Path
R = Path(__file__).resolve().parent.parent
p = (R/'src/page.html').read_text(encoding='utf-8')
p = p.replace('<script>/*GEO*/</script>', '<script>const GEO=' + (R/'data/geo.json').read_text(encoding='utf-8') + ';</script>')
p = p.replace('<script>/*CFD*/</script>', '<script>const CFD=' + (R/'data/cfd.json').read_text(encoding='utf-8') + ';</script>')
p = p.replace('<script>/*MODEL*/</script>', '<script>' + (R/'src/ireland.js').read_text(encoding='utf-8') + '</script>' + chr(10) + '<script>' + (R/'src/france.js').read_text(encoding='utf-8') + '</script>' + chr(10) + '<script>' + (R/'src/model.js').read_text(encoding='utf-8') + '</script>')
(R/'index.html').write_text(p, encoding='utf-8', newline=chr(10))
print('wrote index.html', len(p))
