"""Build the North America page: src/na.html -> na.html, with data/na/land.json and data/na/geo-<cc>.json inlined and
src/countries.js beside them, plus static/na-<name>.<hash>.json for what the first paint does not need (station tables,
the gas map). Deletes only static/na-*.json (Europe's static files are scripts/assemble.py's).

    python scripts/assemble_na.py            # data/na only
"""
from pathlib import Path
import hashlib, json, re
R = Path(__file__).resolve().parent.parent
page = (R/'src/na.html').read_text(encoding='utf-8')

# Same compact path text as scripts/assemble.py: relative steps after one absolute M per ring, to 0.1 km, and each
# zone's box beside it (the page cannot read a box off a relative path)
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
    if not box: return '', None
    xs, ys = [p[0] / 10 for p in box], [p[1] / 10 for p in box]
    return ''.join(out), [min(xs), min(ys), max(xs), max(ys)]

land = json.loads((R/'data/na/land.json').read_text(encoding='utf-8'))
for l in land['land']: l['d'] = relative(l['d'])[0]
for l in land['lakes']: l['d'] = relative(l['d'])[0]
for k in ('borders', 'states'): land[k] = relative(land[k])[0] if land.get(k) else ''
for required in ('geo-us','geo-ca','geo-mx','gas'):
    path = R/f'data/na/{required}.json'
    if not path.exists(): raise FileNotFoundError(path)
geo = {'land': land, 'zones': {}, 'cty': {}, 'files': {}}
used = []
for cc in ('us', 'ca', 'mx'):
    f = R/f'data/na/geo-{cc}.json'
    used.append(f.relative_to(R).as_posix())
    g = json.loads(f.read_text(encoding='utf-8'))
    for z, v in g['zones'].items():
        d, b = relative(v['d'])
        geo['zones'][z] = {**v, 'd': d, 'b': b, 'cty': cc}
    geo['cty'][cc] = {**g, 'zones': {z: {k: x for k, x in v.items() if k != 'd'} for z, v in g['zones'].items()}}   # outlines once, in GEO.zones

static = R/'static'
static.mkdir(exist_ok=True)
for f in static.glob('na-*.json'): f.unlink()
def ship(name, data):
    b = json.dumps(data, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
    f = f'na-{name}.{hashlib.sha256(b).hexdigest()[:10]}.json'
    (static/f).write_bytes(b)
    return 'static/' + f
# station tables: needed for the first figures, not the first paint
units = {cc: g.pop('units') for cc, g in geo['cty'].items() if 'units' in g}
if units: geo['files']['units'] = ship('units', units)
# the Gas view's map (data/na/gas.json, docs/na/gas.md): fetched when Gas is first opened; build notes stay in the repo
gas = R/'data/na/gas.json'
used.append(gas.relative_to(R).as_posix())
g = json.loads(gas.read_text(encoding='utf-8'))
for p in g.get('pipes', []): p['d'] = relative(p['d'])[0]
for r in g.get('regions', []): r['d'] = relative(r['d'])[0]
keep = ('built', 'view', 'sources', 'pipes', 'regions', 'storage', 'lng', 'crossings', 'points', 'plants')
geo['files']['gas'] = ship('gas', {k: g[k] for k in keep if k in g})
geo['built'] = used

out = page.replace('<script>/*GEO*/</script>', '<script>const GEO=' + json.dumps(geo, ensure_ascii=False, separators=(',', ':')) + ';</script>')
out = out.replace('<script>/*COUNTRIES*/</script>', '<script>' + (R/'src/countries.js').read_text(encoding='utf-8') + '</script>')
assert '/*GEO*/' not in out and '/*COUNTRIES*/' not in out
(R/'na.html').write_text(out, encoding='utf-8', newline=chr(10))
print(f"wrote na.html {len(out):,} bytes from {', '.join(used) or 'no geo files'}; static: {', '.join(sorted(v for v in geo['files'].values()))}")
