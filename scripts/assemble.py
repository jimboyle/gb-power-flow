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
# Britain's links whose far end is now on the map: that end moves to the converter station and joins its zone, so the
# link's metered flow (Elexon) counts in both countries. [zone, country, x, y]: Nemo at Gezelle, Viking at Revsing,
# North Sea Link at Kvilldal, projected with scripts/eu_proj.mjs
GB_FAR = {'INTNEM': ['_BE', 'be', 81.7, 80.6], 'INTVKL': ['_DK1', 'dk', 451.5, -409.7], 'INTNSL': ['_NO2', 'no', 264.2, -844.1]}
for c in geo['ics']:
    f = GB_FAR.get(c['key'])
    if f and f[1] in geo['cty']: c['far'], c['farSys'], c['x2'], c['y2'] = f
# sea depth bands for the wind-farms view (data/sea.json, EMODnet, built by scripts/build_sea.mjs)
sea = R/'data/sea.json'
if sea.exists(): geo['sea'] = json.loads(sea.read_text(encoding='utf-8'))
# a plain-English explainer per country (data/about.json: { cc: HTML }), shown in that country's panel
ab = R/'data/about.json'
if ab.exists(): geo['about'] = json.loads(ab.read_text(encoding='utf-8'))
p = p.replace('<script>/*GEO*/</script>', '<script>const GEO=' + json.dumps(geo, ensure_ascii=False, separators=(',', ':')) + ';</script>')
p = p.replace('<script>/*CFD*/</script>', '<script>const CFD=' + (R/'data/cfd.json').read_text(encoding='utf-8') + ';</script>')
p = p.replace('<script>/*MODEL*/</script>', '<script>' + (R/'src/ireland.js').read_text(encoding='utf-8') + '</script>' + chr(10) + '<script>' + (R/'src/france.js').read_text(encoding='utf-8') + '</script>' + chr(10) + '<script>' + (R/'src/countries.js').read_text(encoding='utf-8') + '</script>' + chr(10) + '<script>' + (R/'src/model.js').read_text(encoding='utf-8') + '</script>')
(R/'index.html').write_text(p, encoding='utf-8', newline=chr(10))
print('wrote index.html', len(p))
