"""Writes data/gas-entsog.json: Europe's gas transmission network as ENTSOG draws it on the Transparency Platform map.

    uv run --no-project --with numpy --with scipy --with scikit-image --with pillow python scripts/build_entsog_gas.py

Source: ENTSOG Transparency Platform, Map, pipeline layer (https://transparency.entsog.eu/#/map). Its terms (Article 4)
allow downloading, storing and using the content, maps included, with the source, section and date credited:
"ENTSOG TP Map DD-MM-YYYY https://transparency.entsog.eu/". The layer is a picture, served as tiles (Leaflet, TMS, deepest
zoom 5). This script:
  1 fetches the pipeline tiles over Europe once, slowly (one a second; cached in inputs/gas/entsog/), as Article 4.7 asks
    for no load on the site;
  2 keeps the pipe colour (slate purple; the black pipe names drop out), thins it to centre lines and traces them;
  3 places them on our map. The picture is in ENTSOG's own projection, so a cubic polynomial from its pixels to our km is
    fitted first on the metered points both maps share (ENTSOG's tpMapX/Y and data/gas.json), then refined against lines
    whose routes are known (France's ODRÉ, Sodir and EMODnet at sea, OpenStreetMap transmission lines), matching each
    traced point to the nearest known line and refitting, with the match distance shrinking each round.
Line width on ENTSOG's map (small, medium, large diameter) is kept as three classes.
"""
import json, math, os, sys, time, urllib.request
from pathlib import Path
import numpy as np
from PIL import Image
from scipy import ndimage
from scipy.spatial import cKDTree
from skimage.morphology import skeletonize

R = Path(__file__).resolve().parent.parent
CACHE = R / 'inputs/gas/entsog'
URL = 'https://transparency.entsog.eu/assets/images/map_layers/pipelines_small_medium_large/{z}/{x}/{y}.png'
Z = 5
W = 256 * 2 ** Z

# ---------- metered points on both maps: ENTSOG picture pixel -> our km
cps = json.loads((R / 'inputs/gas/connectionpoints.json').read_text(encoding='utf-8'))
cps = cps.get('connectionpoints', cps) if isinstance(cps, dict) else cps
tp = {p['pointKey']: (p['tpMapX'], p['tpMapY']) for p in cps if p.get('tpMapX') is not None}
gas = json.loads((R / 'data/gas.json').read_text(encoding='utf-8'))

def px(lng, lat):
    s = math.sin(lat * math.pi / 180)
    return ((lng + 180) / 360 * W, (0.5 - math.log((1 + s) / (1 - s)) / (4 * math.pi)) * W)

pairs = []
for n in gas['nodes']:
    t = [tp[k] for k in n.get('pointKeys') or [] if k in tp]
    if t: pairs.append((px(sum(v[0] for v in t) / len(t), sum(v[1] for v in t) / len(t)), (n['x'], n['y'])))
P = np.array([p[0] for p in pairs]); Q = np.array([p[1] for p in pairs])
C0 = P.mean(0); S0 = 1000.0

def terms(p):
    x = (p[:, 0] - C0[0]) / S0; y = (p[:, 1] - C0[1]) / S0
    return np.stack([np.ones_like(x), x, y, x * x, x * y, y * y, x ** 3, x * x * y, x * y * y, y ** 3], 1)

def fit(a, b, w=None):
    A = terms(a)
    if w is not None: A = A * w[:, None]; b = b * w[:, None]
    return np.linalg.lstsq(A, b, rcond=None)[0]

def apply(c, p): return terms(p) @ c

keep = np.ones(len(P), bool)
for _ in range(3):
    c = fit(P[keep], Q[keep]); res = np.hypot(*(apply(c, P) - Q).T); med = np.median(res[keep]); keep = res < 4 * med
print(f'points fit: {keep.sum()} of {len(P)}, median {np.median(res[keep]):.1f} km', file=sys.stderr)

# ---------- tiles over our frame
geo = json.loads((R / 'data/geo.json').read_text(encoding='utf-8'))
X0, Y0, X1, Y1 = geo['extent']
# pixel bounds: invert roughly by fitting km -> pixel on the same points
Cq = Q.mean(0)
def terms_q(q):
    x = (q[:, 0] - Cq[0]) / 1000; y = (q[:, 1] - Cq[1]) / 1000
    return np.stack([np.ones_like(x), x, y, x * x, x * y, y * y, x ** 3, x * x * y, x * y * y, y ** 3], 1)
ci = np.linalg.lstsq(terms_q(Q[keep]), P[keep], rcond=None)[0]
frame = np.array([[x, y] for x in np.linspace(X0, X1, 12) for y in np.linspace(Y0, Y1, 12)])
fp = np.clip(terms_q(frame) @ ci, P.min(0) - 1500, P.max(0) + 1500)
tx0, ty0 = (np.floor(fp.min(0) / 256) - 1).astype(int); tx1, ty1 = (np.floor(fp.max(0) / 256) + 1).astype(int)
tx0, ty0 = max(tx0, 0), max(ty0, 0); tx1, ty1 = min(tx1, 2 ** Z - 1), min(ty1, 2 ** Z - 1)
CACHE.mkdir(parents=True, exist_ok=True)
mosaic = np.zeros(((ty1 - ty0 + 1) * 256, (tx1 - tx0 + 1) * 256, 4), np.uint8)
fetched = 0
for tx in range(tx0, tx1 + 1):
    for ty in range(ty0, ty1 + 1):
        tms = 2 ** Z - 1 - ty; f = CACHE / f'{Z}_{tx}_{tms}.png'; miss = CACHE / f'{Z}_{tx}_{tms}.none'
        if miss.exists(): continue
        if not f.exists():
            try:
                with urllib.request.urlopen(urllib.request.Request(URL.format(z=Z, x=tx, y=tms), headers={'User-Agent': 'trath.io gas map build'}), timeout=30) as r:
                    b = r.read(); ct = r.headers.get('content-type', '')
                (f if 'png' in ct else miss).write_bytes(b if 'png' in ct else b'')
            except urllib.error.HTTPError:
                miss.write_bytes(b'')
            fetched += 1; time.sleep(1.0)
            if not f.exists(): continue
        im = np.array(Image.open(f).convert('RGBA'))
        mosaic[(ty - ty0) * 256:(ty - ty0 + 1) * 256, (tx - tx0) * 256:(tx - tx0 + 1) * 256] = im
print(f'tiles {tx0}-{tx1} x {ty0}-{ty1}, fetched {fetched}', file=sys.stderr)
OX, OY = tx0 * 256, ty0 * 256

# ---------- pipe colour -> centre lines
r_, g_, b_, a_ = [mosaic[..., i].astype(int) for i in range(4)]
mask = (a_ >= 90) & (b_ > 120) & (b_ - r_ > 20) & (b_ - g_ > 25)
mask = ndimage.binary_closing(mask, np.ones((2, 2)))
dist = ndimage.distance_transform_edt(mask)
sk = skeletonize(mask)
H, Wm = sk.shape
ys, xs = np.nonzero(sk)
idx = -np.ones(sk.shape, np.int64); idx[ys, xs] = np.arange(len(ys))
NB = [(-1, -1), (-1, 0), (-1, 1), (0, -1), (0, 1), (1, -1), (1, 0), (1, 1)]
def nbrs(i):
    y, x = ys[i], xs[i]; out = []
    for dy, dx in NB:
        yy, xx = y + dy, x + dx
        if 0 <= yy < H and 0 <= xx < Wm and idx[yy, xx] >= 0: out.append(idx[yy, xx])
    return out
adj = [nbrs(i) for i in range(len(ys))]
deg = np.array([len(a) for a in adj])
seen_edge = set(); paths = []
def walk(a, b):
    path = [a, b]; prev, cur = a, b
    while deg[cur] == 2:
        nxt = adj[cur][0] if adj[cur][0] != prev else adj[cur][1]
        prev, cur = cur, nxt; path.append(cur)
        if cur == a: break
    return path
for i in np.nonzero(deg != 2)[0]:
    for j in adj[i]:
        if (i, j) in seen_edge: continue
        p = walk(i, j); seen_edge.add((p[-1], p[-2])); seen_edge.add((i, j)); paths.append(p)
done = np.zeros(len(ys), bool)
for p in paths: done[p] = True
for i in range(len(ys)):   # closed loops with no junction
    if not done[i] and deg[i] == 2:
        p = walk(i, adj[i][0]); done[p] = True; paths.append(p)
# drop spurs: short paths ending in a free end
paths = [p for p in paths if len(p) >= 4 or (deg[p[0]] > 2 and deg[p[-1]] > 2)]
print(f'{len(ys)} centre-line pixels, {len(paths)} traced lines', file=sys.stderr)

lines = []
for p in paths:
    pts = np.stack([xs[p] + OX + 0.5, ys[p] + OY + 0.5], 1).astype(float)
    w = float(np.median(dist[ys[p], xs[p]]))
    lines.append((pts, w))

# ---------- refine placement against known routes
def parse(d):
    out = []
    for r in d.split('M'):
        if not r: continue
        out.append([[float(v) for v in q.split(',')] for q in r.split('L')])
    return out
ref = []
for r in gas['routes']: ref += parse(r['d'])
osm = R / 'data/gas-osm.json'
if osm.exists(): ref += parse(json.loads(osm.read_text(encoding='utf-8'))['transmission'])
dense = []
for l in ref:
    for a, b in zip(l, l[1:]):
        n = max(1, int(math.hypot(b[0] - a[0], b[1] - a[1]) / 1.0))
        for k in range(n): dense.append((a[0] + (b[0] - a[0]) * k / n, a[1] + (b[1] - a[1]) * k / n))
tree = cKDTree(np.array(dense))
allp = np.concatenate([l[0][::3] for l in lines])
c_icp = c
for thr in [40, 30, 22, 16, 12, 9, 7, 6, 6, 6]:
    q = apply(c_icp, allp); d, j = tree.query(q, distance_upper_bound=thr)
    ok = np.isfinite(d)
    # anchor with the shared points too, so regions with no known route keep their shape
    a = np.concatenate([allp[ok], P[keep]]); b = np.concatenate([np.array(dense)[j[ok]], Q[keep]])
    wts = np.concatenate([np.ones(ok.sum()), np.full(keep.sum(), 20.0)])
    c_icp = fit(a, b, wts)
    print(f'match {thr} km: {ok.mean() * 100:.0f}% of traced points matched, median {np.median(d[ok]):.1f} km', file=sys.stderr)
q = apply(c_icp, allp); d, _ = tree.query(q, distance_upper_bound=30)
print(f'final: {np.isfinite(d).mean() * 100:.0f}% within 30 km of a known route, median {np.median(d[np.isfinite(d)]):.1f} km', file=sys.stderr)

# ---------- simplify and write
def simplify(pts, tol):
    if len(pts) < 3: return pts
    keepm = np.zeros(len(pts), bool); keepm[0] = keepm[-1] = True; st = [(0, len(pts) - 1)]
    while st:
        i, j = st.pop(); a, b = pts[i], pts[j]; v = b - a; L = math.hypot(*v) or 1e-9
        e = pts[i + 1:j] - a; dd = np.abs(v[0] * e[:, 1] - v[1] * e[:, 0]) / L if j > i + 1 else np.array([])
        if len(dd) and dd.max() > tol: k = i + 1 + int(dd.argmax()); keepm[k] = True; st += [(i, k), (k, j)]
    return pts[keepm]
cls = {'large': [], 'medium': [], 'small': []}
km = {'large': 0.0, 'medium': 0.0, 'small': 0.0}
kept = []
inframe = lambda q: (q[:, 0] >= X0 - 100) & (q[:, 0] <= X1 + 100) & (q[:, 1] >= Y0 - 100) & (q[:, 1] <= Y1 + 100)
for pts, w in lines:
    full = apply(c_icp, pts); m = inframe(full)
    if not m.any(): continue
    # split where the line leaves the frame (the picture runs on into North Africa, Russia and the Middle East)
    cuts = np.nonzero(np.diff(m.astype(int)))[0] + 1
    for seg, ok in zip(np.split(full, cuts), np.split(m, cuts)):
        if not ok[0] or len(seg) < 2: continue
        q = simplify(seg, 0.5)
        L = float(np.hypot(*np.diff(q, axis=0).T).sum())
        if L < 2: continue
        k = 'large' if w >= 2.2 else 'medium' if w >= 1.4 else 'small'
        cls[k].append('M' + 'L'.join(f'{x:.1f},{y:.1f}' for x, y in q)); km[k] += L; kept.append((k, q))
# ---------- a route through each metered point, for the page's moving flow lines
# The traced lines meet at shared junction points, so they form a graph. From the point's nearest vertex, the cheapest path
# (large pipes cheapest) is followed about 250 km each way along the point's direction: downstream towards the next country
# (border points: their axis; LNG and production: towards the middle of their country), and upstream the other way.
import heapq
from collections import defaultdict
COST = {'large': 1.0, 'medium': 1.3, 'small': 2.0}
vid, vx, G = {}, [], defaultdict(list)
def vert(p):
    k = (round(p[0], 1), round(p[1], 1))
    if k not in vid: vid[k] = len(vx); vx.append(p)
    return vid[k]
for k, q in kept:
    ids = [vert(p) for p in q]
    for a_, b_ in zip(ids, ids[1:]):
        if a_ == b_: continue
        L = math.dist(vx[a_], vx[b_]); G[a_].append((b_, L * COST[k])); G[b_].append((a_, L * COST[k]))
VX = np.array(vx); vtree = cKDTree(VX)
# join loose ends to the nearest other vertex within 3 km (tracing gaps at crossings)
deg1 = [i for i in range(len(vx)) if len(G[i]) == 1]
for i in deg1:
    for j in vtree.query_ball_point(VX[i], 3.0):
        if j != i and all(n != j for n, _ in G[i]): L = math.dist(vx[i], vx[j]); G[i].append((j, L * 1.5)); G[j].append((i, L * 1.5)); break
def route(v0, target, reach):
    dist_, prev = {v0: 0.0}, {}; pq = [(0.0, v0)]; best, bs = v0, math.dist(vx[v0], target)
    while pq:
        d, u = heapq.heappop(pq)
        if d > dist_.get(u, 1e18) or d > reach: continue
        sc = math.dist(vx[u], target)
        if sc < bs: best, bs = u, sc
        for w, c_ in G[u]:
            nd = d + c_
            if nd < dist_.get(w, 1e18): dist_[w] = nd; prev[w] = u; heapq.heappush(pq, (nd, w))
    path = [best]
    while path[-1] != v0: path.append(prev[path[-1]])
    return path[::-1]
ctr = defaultdict(list)
for n in gas['nodes']: ctr[n['cc'][0]].append((n['x'], n['y']))
ctr = {c: np.mean(v, 0) for c, v in ctr.items()}
paths = {}
for n in gas['nodes']:
    if n['kind'] == 'storage': continue
    if n['kind'] == 'border' and n.get('ax'): u = np.array(n['ax'][2:4], float)
    else:
        dv = ctr[n['cc'][0]] - (n['x'], n['y']); dl = math.hypot(*dv)
        if dl < 40: continue
        u = dv / dl
    d0, v0 = vtree.query((n['x'], n['y']))
    if d0 > 25: continue
    p0 = np.array(vx[v0]); down = route(v0, p0 + u * 250, 400)
    up = route(v0, p0 - u * 250, 400) if n['kind'] == 'border' else [v0]
    seq = up[::-1] + down[1:]
    if len(seq) < 2: continue
    q = simplify(VX[seq], 0.5)
    if float(np.hypot(*np.diff(q, axis=0).T).sum()) < 40: continue
    paths[n['id']] = 'M' + 'L'.join(f'{x:.1f},{y:.1f}' for x, y in q)
print(f'flow routes for {len(paths)} points', file=sys.stderr)
# ---------- trading zones: each country's network is an entry-exit zone with one virtual trading point (TTF, NBP, THE ...)
# Pipes are split where they cross into another zone and kept per zone, so the page can colour them by the hub whose price
# applies there. Zones that span countries: Belgium-Luxembourg (ZTP), Denmark-Sweden (ETF), Finland-Estonia-Latvia.
# Northern Ireland is not part of Britain's NBP. Undersea pipes and countries without a trading point carry 'none'.
from skimage.draw import polygon as fill_poly
HUB = {'UK': 'NBP', 'IE': 'IBP', 'NL': 'TTF', 'BE': 'ZTP', 'LU': 'ZTP', 'DE': 'THE', 'FR': 'PEG', 'ES': 'PVB', 'PT': 'PT',
       'IT': 'PSV', 'AT': 'CEGH', 'DK': 'ETF', 'SE': 'ETF', 'FI': 'FEL', 'EE': 'FEL', 'LV': 'FEL', 'LT': 'LT', 'PL': 'PL',
       'CZ': 'CZ', 'SK': 'SK', 'HU': 'MGP', 'SI': 'SI', 'HR': 'HR', 'RO': 'RO', 'BG': 'BG', 'EL': 'GR', 'UA': 'UA'}
HUBS = sorted(set(HUB.values()))
RES = 2.0
gw, gh = int((X1 - X0 + 400) / RES), int((Y1 - Y0 + 400) / RES)
zone = np.zeros((gh, gw), np.int16)   # 0 none, i+1 = HUBS[i]
def paint(d, val):
    for r in d.split('M'):
        if not r: continue
        pts = np.array([[float(v) for v in q.split(',')] for q in r.replace('Z', '').split('L') if q.strip()])
        rr, cc = fill_poly((pts[:, 1] - Y0 + 200) / RES, (pts[:, 0] - X0 + 200) / RES, zone.shape); zone[rr, cc] = val
for l in geo['land']:
    if l['id'] in HUB: paint(l['d'], HUBS.index(HUB[l['id']]) + 1)
paint(geo['zones']['_NI']['d'], 0)
def zone_of(p):
    i, j = int((p[1] - Y0 + 200) / RES), int((p[0] - X0 + 200) / RES)
    return HUBS[zone[i, j] - 1] if 0 <= i < gh and 0 <= j < gw and zone[i, j] else 'none'
zoned, lab = {}, {}
for k, q in kept:
    dense_ = [q[0]]
    for a_, b_ in zip(q, q[1:]):
        n_ = max(1, int(math.dist(a_, b_) / 1.0))
        dense_ += [a_ + (b_ - a_) * t / n_ for t in range(1, n_ + 1)]
    dense_ = np.array(dense_); zs = [zone_of(p) for p in dense_]
    i = 0
    while i < len(zs):
        j = i
        while j + 1 < len(zs) and zs[j + 1] == zs[i]: j += 1
        seg = dense_[max(0, i - 1):j + 1]   # one step back so neighbouring zones meet
        if len(seg) >= 2:
            z_ = zs[i]; zoned.setdefault(f'{z_}|{k}', []).append('M' + 'L'.join(f'{x:.1f},{y:.1f}' for x, y in simplify(seg, 0.5)))
            if z_ != 'none': lab.setdefault(z_, []).append(seg)
        i = j + 1
# label point: the pipe point nearest the median of the zone's pipes (so it sits on land, among its lines)
labels = {}
for z_, segs in lab.items():
    pts = np.concatenate(segs); m = np.median(pts, 0); labels[z_] = [round(float(v), 1) for v in pts[np.argmin(np.hypot(*(pts - m).T))]]
print('zones: ' + ', '.join(f'{z_} {sum(len(v) for kk, v in zoned.items() if kk.startswith(z_ + "|"))}' for z_ in HUBS + ['none']), file=sys.stderr)
today = time.strftime('%d-%m-%Y')
out = {'source': {'name': 'ENTSOG Transparency Platform', 'section': 'Map', 'url': 'https://transparency.entsog.eu/', 'credit': f'ENTSOG TP Map {today} https://transparency.entsog.eu/', 'date': time.strftime('%Y-%m-%d')},
       'zoned': {k: ''.join(v) for k, v in zoned.items()}, 'labels': labels, 'paths': paths}
(R / 'data/gas-entsog.json').write_text(json.dumps(out, separators=(',', ':')), encoding='utf-8')
print('km by class: ' + ', '.join(f'{k} {v:.0f}' for k, v in km.items()) + f'; data/gas-entsog.json {os.path.getsize(R / "data/gas-entsog.json") // 1024} KB', file=sys.stderr)
