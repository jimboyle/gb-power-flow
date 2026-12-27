"""Inline data/geo.json (with data/geo-*.json), data/cfd.json, src/ireland.js, src/france.js, src/countries.js and src/model.js into src/page.html -> index.html plus static/ files the page fetches when it needs them."""
from pathlib import Path
R = Path(__file__).resolve().parent.parent
p = (R/'src/page.html').read_text(encoding='utf-8')
import hashlib, json, re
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
# The page's copy of the geometry uses relative paths (about a third smaller): the same points to the same 0.1 km. Each
# subpath starts with an absolute M, so rounding cannot build up beyond one ring. Zone boxes go in beside them, because
# the page cannot read a box off a relative path.
def num(v):   # tenths of a km -> shortest text
    s = f'{abs(v) // 10}.{abs(v) % 10}'.removesuffix('.0')
    return ('-' if v < 0 else '') + (s[1:] if s.startswith('0.') else s)
def join(nums):
    out = nums[0]
    for a, b in zip(nums, nums[1:]): out += ('' if b[0] == '-' or (b[0] == '.' and '.' in a) else ' ') + b
    return out
def relative(d):
    out, box, used = [], [], 0
    for sub in re.finditer(r'M([^MZ]*)(Z?)', d):
        used += len(sub[0])
        pts = [tuple(round(float(v) * 10) for v in p.split(',')) for p in sub[1].split('L')]
        box += pts
        steps = [num(b[i] - a[i]) for a, b in zip(pts, pts[1:]) for i in (0, 1)]
        out.append('M' + join([num(v) for v in pts[0]]) + ('l' + join(steps) if steps else '') + sub[2].lower())
    assert used == len(d), 'a path with something other than absolute M, L and Z: ' + d[:60]
    xs, ys = [p[0] / 10 for p in box], [p[1] / 10 for p in box]
    return ''.join(out), [min(xs), min(ys), max(xs), max(ys)]
for v in geo['zones'].values(): v['d'], v['b'] = relative(v['d'])
for l in geo['land']: l['d'] = relative(l['d'])[0]
# Files the first paint does not need go in static/, named by their content so a browser can keep them for good
static = R/'static'
static.mkdir(exist_ok=True)
for f in static.glob('*.json'):
    if not f.name.startswith('na-'): f.unlink()   # North America's files are scripts/assemble_na.py's
def ship(name, data):
    b = json.dumps(data, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
    f = f'{name}.{hashlib.sha256(b).hexdigest()[:10]}.json'
    (static/f).write_bytes(b)
    return 'static/' + f
# station tables: needed for the first figures, not the first paint
units = {k: geo.pop(k) for k in ('ieUnits', 'frUnits', 'frRte')}
units['cty'] = {cc: g.pop('units') for cc, g in geo['cty'].items() if 'units' in g}
geo['files'] = {'units': ship('units', units)}
# read only by the server modules, from data/geo-<cc>.json
for g in geo['cty'].values():
    for k in ('entsoe', 'a73', 'feeds', 'ipto', 'pse'): g.pop(k, None)
# sea depth bands for the wind-farms view (data/sea.json, EMODnet, built by scripts/build_sea.mjs)
sea = R/'data/sea.json'
if sea.exists():
    s = json.loads(sea.read_text(encoding='utf-8'))
    for b in s['bands']: b['d'] = relative(b['d'])[0]
    geo['files']['sea'] = ship('sea', s)
# region borders inside the countries drawn as one zone (data/regions.json, GISCO NUTS 2, built by scripts/build_regions.mjs)
reg = R/'data/regions.json'
if reg.exists():
    geo['files']['regions'] = ship('regions', {cc: relative(d)[0] for cc, d in json.loads(reg.read_text(encoding='utf-8')).items()})
# a plain-English explainer per country (data/about.json: { cc: HTML }), fetched when that country's panel opens it
ab = R/'data/about.json'
if ab.exists():
    a = json.loads(ab.read_text(encoding='utf-8'))
    geo['about'], geo['files']['about'] = list(a), ship('about', a)
# the Gas view's map (data/gas.json): fetched when Gas is first opened. Only what the page draws; the build notes and the VIP table stay in the repo
gas = R/'data/gas.json'
if gas.exists():
    g = json.loads(gas.read_text(encoding='utf-8'))
    geo['files']['gas'] = ship('gas', {'nodes': [{k: v for k, v in n.items() if k != 'source'} for n in g['nodes']],
        'routes': [{k: r[k] for k in ('id', 'name', 'd', 'source')} for r in g['routes']], 'unplaced': g['unplaced']})
# OpenStreetMap's gas network on land (data/gas-osm.json, ODbL, built by scripts/build_osm_gas.mjs): fetched with the gas map
# ENTSOG's network map, traced (data/gas-entsog.json, scripts/build_entsog_gas.py): when present it is the only pipe layer
ent = R/'data/gas-entsog.json'
if ent.exists():
    o = json.loads(ent.read_text(encoding='utf-8'))
    geo['files']['gasEntsog'] = ship('gasentsog', {'zoned': {k: relative(v)[0] for k, v in o['zoned'].items() if v}, 'labels': o['labels'], 'source': o['source'], 'paths': o.get('paths', {})})
osm = R/'data/gas-osm.json'
if osm.exists() and not ent.exists():
    o = json.loads(osm.read_text(encoding='utf-8'))
    geo['files']['gasOsm'] = ship('gasosm', {'transmission': relative(o['transmission'])[0] if o['transmission'] else '', 'other': relative(o['other'])[0] if o['other'] else '',
        'approx': relative(o['approx'])[0] if o.get('approx') else '', 'approxSource': o.get('approxSource'),
        'compressors': [[c['x'], c['y'], c['name'] or '', c['operator'] or ''] for c in o['compressors']], 'source': o['source']})
p = p.replace('<script>/*GEO*/</script>', '<script>const GEO=' + json.dumps(geo, ensure_ascii=False, separators=(',', ':')) + ';</script>')
p = p.replace('<script>/*CFD*/</script>', '<script>const CFD=' + (R/'data/cfd.json').read_text(encoding='utf-8') + ';</script>')
p = p.replace('<script>/*MODEL*/</script>', '<script>' + (R/'src/ireland.js').read_text(encoding='utf-8') + '</script>' + chr(10) + '<script>' + (R/'src/france.js').read_text(encoding='utf-8') + '</script>' + chr(10) + '<script>' + (R/'src/countries.js').read_text(encoding='utf-8') + '</script>' + chr(10) + '<script>' + (R/'src/model.js').read_text(encoding='utf-8') + '</script>')
(R/'index.html').write_text(p, encoding='utf-8', newline=chr(10))
print('wrote index.html', len(p))
