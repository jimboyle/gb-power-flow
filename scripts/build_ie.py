# -*- coding: utf-8 -*-
"""Add Ireland to data/geo.json and data/pop.json (run after build_geo.py / build_pop.py; safe to re-run).

    python3 scripts/build_ie.py path/to/NUTS_RG_01M_2021_4326_LEVL_3.geojson path/to/cities.pbf

Regions: the Republic's eight NUTS 3 regions, and Northern Ireland as one (Eurostat GISCO, NUTS 2021).
Everything is in the map's frame: British National Grid km, y down from 1230.
"""
import json, re, sys
from pathlib import Path
from pyproj import Transformer
from shapely.geometry import shape, Point, Polygon
from shapely.ops import transform, unary_union

ROOT = Path(__file__).resolve().parent.parent
T = Transformer.from_crs(4326, 27700, always_xy=True)
TOP = 1230
def ll(lat, lon):
    x, y = T.transform(lon, lat)
    return round(x / 1000, 1), round(TOP - y / 1000, 1)
REG = {'_NI': ('Northern Ireland', None), '_IBO': ('Border', 'IE041'), '_IWE': ('West (IE)', 'IE042'), '_IMW': ('Mid-West', 'IE051'),
       '_ISW': ('South-West (IE)', 'IE053'), '_ISE': ('South-East (IE)', 'IE052'), '_IDU': ('Dublin', 'IE061'), '_IME': ('Mid-East', 'IE062'),
       '_IMI': ('Midlands (IE)', 'IE063')}
feats = {f['properties']['NUTS_ID']: f for f in json.load(open(sys.argv[1], encoding='utf-8'))['features']}
def km(geom): return transform(lambda x, y, z=None: tuple(v / 1000 for v in T.transform(x, y)), shape(geom)).buffer(0)
G = {}
for z, (_, nuts) in REG.items():
    ids = [nuts] if nuts else [k for k in feats if k.startswith('UKN')]
    G[z] = unary_union([km(feats[k]['geometry']) for k in ids]).buffer(0)

def svgpath(geom, tol=0.8, minarea=3):
    g = geom.simplify(tol, preserve_topology=True)
    out = []
    for p in ([g] if g.geom_type == 'Polygon' else list(g.geoms)):
        if p.area < minarea: continue
        for ring in [p.exterior] + list(p.interiors):
            cs = list(ring.coords)
            if len(cs) >= 4: out.append('M' + 'L'.join(f'{x:.1f},{TOP - y:.1f}' for x, y in cs) + 'Z')
    return ''.join(out)

geo = json.load(open(ROOT / 'data' / 'geo.json', encoding='utf-8'))
for z, (name, _) in REG.items():
    g = G[z]
    c = g.centroid if g.contains(g.centroid) else g.representative_point()
    geo['zones'][z] = {'name': name, 'd': svgpath(g), 'cx': round(c.x, 1), 'cy': round(TOP - c.y, 1), 'ie': 1}
# the island is now drawn from the regions: drop Natural Earth's Ireland, and its NI pieces of the UK
island = unary_union(list(G.values())).buffer(6)
def keep(sub):
    pts = [tuple(map(float, p.split(','))) for p in re.sub('[MZ]', '', sub).split('L')]
    c = Polygon([(x, TOP - y) for x, y in pts]).buffer(0).representative_point()
    return not island.contains(c)
geo['land'] = [l for l in geo['land'] if l['name'] != 'Ireland']
for l in geo['land']:
    if l['name'] == 'United Kingdom': l['d'] = ''.join(s for s in re.findall(r'M[^Z]*Z', l['d']) if keep(s))
# Irish end of each GB link: region, and the point it is drawn to
FAR = {'INTIRL': ('_NI', 54.84, -5.77), 'INTEW': ('_IME', 53.47, -6.57), 'INTGRNL': ('_ISE', 52.28, -6.99)}
for c in geo['ics']:
    if c['key'] in FAR:
        z, lat, lon = FAR[c['key']]
        c['far'] = z
        c['x2'], c['y2'] = ll(lat, lon)
# units: [id, x, y, zone, fuel, name]; x/y/zone are null for the few that could not be located
def zone_of(uid, lat, lon):
    x, y = ll(lat, lon)
    p = Point(x, TOP - y)
    cand = ['_NI'] if uid.startswith('GU_5') else [z for z in REG if z != '_NI']
    return min(cand, key=lambda z: G[z].distance(p))
geo['ieUnits'] = []
for uid, (name, fuel, lat, lon) in json.load(open(ROOT / 'data' / 'ie_units.json', encoding='utf-8')).items():
    if lat is None: geo['ieUnits'].append([uid, None, None, '_NI' if uid.startswith('GU_5') else None, fuel, name])
    else: geo['ieUnits'].append([uid, *ll(lat, lon), zone_of(uid, lat, lon), fuel, name])
(ROOT / 'data' / 'geo.json').write_text(json.dumps(geo, separators=(',', ':'), ensure_ascii=False), encoding='utf-8', newline='\n')

# towns
buf = open(sys.argv[2], 'rb').read()
def varint(b, i):
    r = s = 0
    while True:
        x = b[i]; i += 1; r |= (x & 0x7f) << s; s += 7
        if x < 0x80: return r, i
sv = lambda n: (n >> 1) ^ -(n & 1)
i = lon = lat = 0
towns = []
while i < len(buf):
    ln, i = varint(buf, i); end = i + ln; c = {'pop': 0}
    while i < end:
        key, i = varint(buf, i); tag, wt = key >> 3, key & 7
        if wt == 2:
            l, i = varint(buf, i); v = buf[i:i + l].decode('utf-8', 'replace'); i += l
            if tag == 3: c['country'] = v
            elif tag == 8: c['admin'] = v
        else:
            v, i = varint(buf, i)
            if tag == 9: c['pop'] = v
            elif tag == 10: lon += sv(v)
            elif tag == 11: lat += sv(v)
            if tag in (10, 11): c['ll'] = (lat / 1e5, lon / 1e5)
    if c['pop'] > 0 and (c.get('country') == 'IE' or (c.get('country') == 'GB' and c.get('admin') == 'NIR')):
        towns.append([*ll(*c['ll']), c['pop']])
pop = json.load(open(ROOT / 'data' / 'pop.json'))
have = {tuple(p) for p in pop}
new = [t for t in towns if tuple(t) not in have]
(ROOT / 'data' / 'pop.json').write_text(json.dumps(pop + new, separators=(',', ':')), newline='\n')
print(len(geo['zones']), 'zones;', len(geo['ieUnits']), 'Irish units;', len(towns), 'towns,', len(new), 'new;',
      'x range', [round(v) for v in island.bounds])
from collections import Counter
print(Counter(u[3] for u in geo['ieUnits']), {z: len(geo['zones'][z]['d']) for z in REG}, {c['key']: c.get('far') for c in geo['ics'] if c.get('far')})
