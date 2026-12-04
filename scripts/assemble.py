"""Inline data/geo.json (with data/geo-*.json), data/cfd.json, src/ireland.js, src/france.js, src/countries.js and src/model.js into src/page.html -> index.html (single self-contained page)."""
from pathlib import Path
R = Path(__file__).resolve().parent.parent
p = (R/'src/page.html').read_text(encoding='utf-8')
import json
geo = json.loads((R/'data/geo.json').read_text(encoding='utf-8'))
# countries added under docs/COUNTRY.md: their zones join GEO.zones (tagged with the country), the rest goes under GEO.cty
geo['cty'] = {}
for f in sorted((R/'data').glob('geo-*.json')):
    g = json.loads(f.read_text(encoding='utf-8')); cc = g['cc']
    for z, v in g['zones'].items(): geo['zones'][z] = {**v, 'cty': cc}
    geo['cty'][cc] = {**g, 'zones': {z: {k: x for k, x in v.items() if k != 'd'} for z, v in g['zones'].items()}}   # outlines once, in GEO.zones
p = p.replace('<script>/*GEO*/</script>', '<script>const GEO=' + json.dumps(geo, ensure_ascii=False, separators=(',', ':')) + ';</script>')
p = p.replace('<script>/*CFD*/</script>', '<script>const CFD=' + (R/'data/cfd.json').read_text(encoding='utf-8') + ';</script>')
p = p.replace('<script>/*MODEL*/</script>', '<script>' + (R/'src/ireland.js').read_text(encoding='utf-8') + '</script>' + chr(10) + '<script>' + (R/'src/france.js').read_text(encoding='utf-8') + '</script>' + chr(10) + '<script>' + (R/'src/countries.js').read_text(encoding='utf-8') + '</script>' + chr(10) + '<script>' + (R/'src/model.js').read_text(encoding='utf-8') + '</script>')
(R/'index.html').write_text(p, encoding='utf-8', newline=chr(10))
print('wrote index.html', len(p))
