// Writes data/gas-osm.json: Europe's gas pipelines on land and its compressor stations, from OpenStreetMap. Node built-ins only.
//   node scripts/build_osm_gas.mjs
//
// Source: OpenStreetMap, from Geofabrik's Europe extract (download.geofabrik.de, ODbL 1.0), reduced on a big machine by
// scripts/extract_osm_gas.py to inputs/gas/osm/osm-gas-raw.json (git-ignored): the public Overpass servers turned away
// even small tiles on 2026-12-08. The page credits "© OpenStreetMap contributors", and data/gas-osm.json, being drawn
// from OpenStreetMap, is itself under the ODbL.
// The owner chose OpenStreetMap for pipe routes on 2026-12-08: no official open source draws Europe's network. Flows,
// storage and prices stay with the regulators and operators (ENTSOG, GIE); nothing here carries a figure.
//
// What is kept:
//   transmission  man_made=pipeline carrying gas with usage=transmission, or with no usage but run by a transmission
//                 operator (TSO, below): the high-pressure network
//                 Lines with no usage and no operator count too, unless tagged low pressure or under 200 mm.
//   other         gas lines with no usage and another operator, or small untagged ones; drawn faint. Distribution, facility and
//                 gathering lines are left out.
//   compressors   compressor stations (pipeline=substation + substation=compression, or man_made=compressor_station)
// Left out: France, where ODRÉ's official NaTran and Teréga networks are drawn instead (data/gas.json), and lines under
// the sea, which Sodir and EMODnet draw.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { ll, simplify } from './eu_proj.mjs';

const root = new URL('../', import.meta.url), cache = new URL('inputs/gas/osm/', root);
mkdirSync(cache, { recursive: true });

// transmission operators by name, as OpenStreetMap writes them (Germany, Benelux, Britain, the Alps, the east and south)
const TSO = new RegExp(['Open ?Grid ?Europe', 'OGE', 'Gasunie', 'Fluxys', 'Thyssengas', 'GASCADE', 'NEL Gastransport', 'OPAL', 'ONTRAS', 'terranets',
  'Nowega', 'bayernets', 'GRTgaz', 'NaTran', 'Ter[eé]ga', 'Gas Connect', 'Trans Austria', 'TAG GmbH', 'National Gas', 'National Grid', 'Gas Networks Ireland', 'Gaslink',
  'GNI', 'Snam', 'Enagas', 'Enagás', 'REN Gasodutos', 'Gaz-System', 'GAZ-SYSTEM', 'NET4GAS', 'eustream', 'Eustream', 'FGSZ', 'Transgaz', 'Bulgartransgaz',
  'DESFA', 'Plinacro', 'Plinovodi', 'Swissgas', 'Transitgas', 'FluxSwiss', 'Gasgrid', 'Elering', 'Conexus', 'Amber Grid', 'Energinet', 'Swedegas', 'Nordion',
  'Gas Transmission System Operator', 'GTSOU', 'Srbijagas', 'Transbalkan', 'TAP', 'Trans Adriatic', 'BOTAŞ', 'BOTAS', 'Gassco', 'Gasum', 'Creos', 'Interconnector',
  'BBL', 'Moldovatransgaz', 'Vestmoldtransgaz', 'Teréga', 'Gas ?system', 'Булгартрансгаз', 'ICGB', 'TANAP', 'Nord Stream',
  '^Gazprom$', '^Газпром$', 'трансгаз', 'Белтрансгаз', 'Infrastrutture Trasporto Gas', 'Gasdotti Italia', 'Adriatica LNG'].join('|'), 'i');
// Much of the east and Italy is mapped with no usage and no operator at all (Poland 2,200 km, Italy 3,000, Ukraine 3,000).
// Those are drawn as transmission unless the tags say they are small: low pressure or a diameter under 200 mm.
const small = t => /^low$/i.test(t.pressure || '') || (+t.diameter > 0 && +t.diameter < 200);
const bare = t => !t.usage && !t.operator && !small(t);
const SEA = /underwater|submarine|offshore/i;

const geo = JSON.parse(readFileSync(new URL('data/geo.json', root), 'utf8'));
const parse = d => d.split('M').filter(Boolean).map(r => r.replace(/Z\s*$/, '').split('L').map(p => p.split(',').map(Number)));
const land = geo.land.map(l => ({ id: l.id, rings: parse(l.d) }));
const inside = (p, rings) => { let c = false; for (const r of rings) for (let i = 0, j = r.length - 1; i < r.length; j = i++)
  if ((r[i][1] > p[1]) !== (r[j][1] > p[1]) && p[0] < (r[j][0] - r[i][0]) * (p[1] - r[i][1]) / (r[j][1] - r[i][1]) + r[i][0]) c = !c; return c; };
const france = land.find(l => l.id === 'FR').rings;
const onLand = p => land.some(l => inside(p, l.rings));
const [X0, Y0, X1, Y1] = geo.extent;
const inFrame = ([x, y]) => x >= X0 - 200 && x <= X1 + 200 && y >= Y0 - 200 && y <= Y1 + 200;
const lineKm = pts => pts.slice(1).reduce((s, p, i) => s + Math.hypot(p[0] - pts[i][0], p[1] - pts[i][1]), 0);
const r1 = v => Math.round(v * 10) / 10;
const lineD = pts => 'M' + pts.map(p => `${r1(p[0])},${r1(p[1])}`).join('L');

const lines = { transmission: [], other: [] }, comp = [], stats = { transmission: 0, other: 0, dropped: {} };
const drop = why => { stats.dropped[why] = (stats.dropped[why] || 0) + 1; };
const raw = JSON.parse(readFileSync(new URL('osm-gas-raw.json', cache), 'utf8'));
for (const st of raw.stations) {
  const t = st.tags, p = ll(st.lat, st.lon);
  if (!inFrame(p)) continue;
  comp.push({ x: p[0], y: p[1], name: t.name || null, operator: t.operator || null, osm: st.osm });
}
for (const el of raw.ways) {
  {
    const t = el.tags || {};
    if (/distribution|facility|gathering|injection|branch/.test(t.usage || '')) { drop('usage ' + t.usage); continue; }
    // Under the sea, the North Sea, Irish Sea and Channel come from Sodir and EMODnet. EMODnet has nothing in the
    // Mediterranean, Adriatic, Baltic or Black Sea, so there OpenStreetMap's own lines are kept (TAP, Transmed, GreenStream, TurkStream).
    const c0 = el.coords[Math.floor(el.coords.length / 2)], northWest = c0[0] < 10 && c0[1] > 46.5;
    const sea = SEA.test(t.location || '');
    if (sea && northWest) { drop('under the sea'); continue; }
    if (/^(disused|abandoned|proposed|construction)/.test(t.lifecycle || '') || t['disused:man_made'] || t.disused === 'yes') { drop('disused'); continue; }
    const pts = el.coords.map(([lon, lat]) => ll(lat, lon)); if (!pts.some(inFrame)) continue;
    const mid = pts[Math.floor(pts.length / 2)];
    if (inside(mid, france)) { drop('France (ODRÉ)'); continue; }
    if (northWest && !onLand(mid) && !onLand(pts[0]) && !onLand(pts.at(-1))) { drop('at sea'); continue; }
    const cls = t.usage === 'transmission' || TSO.test(t.operator || '') || bare(t) || (sea && !small(t)) ? 'transmission' : 'other';
    lines[cls].push(pts); stats[cls] += lineKm(pts);
  }
}

// Bridging. OpenStreetMap often maps a pipeline in pieces that stop short of each other (Ireland: 610 pieces, 347 under
// 500 m, piece ends up to tens of km apart), so the drawn network looks broken where the pipe is not. The owner chose
// (2026-12-08) a joined-up drawing over strict accuracy, so loose ends are joined by straight lines, by logic:
//   1. touching: an end within 10 m of another piece is already joined
//   2. end to end: loose ends are paired, best pair first, when each end points towards the other (within 60 degrees
//      of its heading over its last km), so parallel pipes are not cross-linked; score = distance divided by how well
//      the headings line up. Pieces under 1 km (marker-post fragments, heading unreliable) join only within 2 km;
//      joins over 5 km need both pieces 3 km or longer and in line within 35 degrees; over 25 km, both 5 km or longer
//      and within 25 degrees; nothing over 60 km. Up to four rounds: pieces joined in one round count as one longer
//      pipe in the next, so a pipe mapped in fragments still gets its long gaps closed
//   3. end to pipe: an end still loose joins the nearest point of another piece within 3 km that it heads towards
//      (within 45 degrees; 1 km for short pieces; 15 km within 30 degrees for pieces 3 km or longer), or within 0.5 km
//      in any direction (a branch meeting a main)
//   No join over 3 km may cut across an existing pipe: a real gap carries a pipe on, it does not cross another
// No join crosses the sea or enters France (ODRÉ draws France). Each join is drawn as transmission if either side is.
// First, OpenStreetMap ways that meet end to end (and only there) are merged into one chain, so a pipe mapped as many
// short ways counts as one long pipe below; that also shrinks the file.
const chains = ls => { const kf = q => Math.round(q[0] * 50) + ',' + Math.round(q[1] * 50), at = new Map(), seen = new Set(), out = [];
  ls.forEach((p, i) => { for (const e of [0, 1]) { const k = kf(e ? p.at(-1) : p[0]); (at.get(k) || at.set(k, []).get(k)).push([i, e]); } });
  const walk = (i, fromEnd) => { let pts = fromEnd ? [...ls[i]].reverse() : [...ls[i]]; seen.add(i);
    for (;;) { const nx = (at.get(kf(pts.at(-1))) || []).filter(([j]) => !seen.has(j)); if ((at.get(kf(pts.at(-1))) || []).length !== 2 || nx.length !== 1) return pts;
      const [j, e] = nx[0]; seen.add(j); pts = pts.concat((e ? [...ls[j]].reverse() : ls[j]).slice(1)); } };
  ls.forEach((p, i) => { if (seen.has(i)) return; for (const e of [0, 1]) if ((at.get(kf(e ? p.at(-1) : p[0])) || []).length !== 2) { out.push(walk(i, !!e)); return; } });
  ls.forEach((p, i) => { if (!seen.has(i)) out.push(walk(i, false)); });   // closed loops
  return out; };
const nWays = lines.transmission.length + lines.other.length;
const gridFor = (cell, pts) => { const g = new Map();
  for (const [q, v] of pts) { const k = Math.floor(q[0] / cell) + ',' + Math.floor(q[1] / cell); (g.get(k) || g.set(k, []).get(k)).push(v); } return g; };
const around = (g, cell, q, r) => { const out = [], cx = Math.floor(q[0] / cell), cy = Math.floor(q[1] / cell), n = Math.ceil(r / cell);
  for (let dx = -n; dx <= n; dx++) for (let dy = -n; dy <= n; dy++) for (const v of g.get((cx + dx) + ',' + (cy + dy)) || []) out.push(v); return out; };
// heading at an end: from the point about 1 km back along the piece
const heading = (p, atEnd) => { const seq = atEnd ? [...p].reverse() : p, e = seq[0]; let b = seq[1];
  for (const q of seq) { b = q; if (Math.hypot(q[0] - e[0], q[1] - e[1]) >= 1) break; }
  const d = Math.hypot(e[0] - b[0], e[1] - b[1]) || 1; return [(e[0] - b[0]) / d, (e[1] - b[1]) / d]; };
const okJoin = (a, b) => { const m = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], d = Math.hypot(a[0] - b[0], a[1] - b[1]);
  return !inside(m, france) && (d < 2 || onLand(m)); };
const C2 = Math.cos(60 * Math.PI / 180), C2L = Math.cos(35 * Math.PI / 180), C2X = Math.cos(25 * Math.PI / 180), C3 = Math.cos(45 * Math.PI / 180);
let bN = 0, bKm = 0, lone = new Set();
// one round: merge chains, find loose ends, join them; joined pieces become longer chains for the next round
const round = () => {
  lines.transmission = chains(lines.transmission); lines.other = chains(lines.other);
  const all = [...lines.transmission.map(p => ['transmission', p]), ...lines.other.map(p => ['other', p])];
  const vtx = gridFor(1, all.flatMap(([, p], i) => p.map((q, j) => [q, [i, j]])));
  // segments by 2 km cell, to reject long joins that cut across an existing pipe
  const segs = new Map(); all.forEach(([, p], i) => { for (let j = 1; j < p.length; j++) { const a = p[j - 1], b = p[j];
    const x0 = Math.floor(Math.min(a[0], b[0]) / 2), x1 = Math.floor(Math.max(a[0], b[0]) / 2), y0 = Math.floor(Math.min(a[1], b[1]) / 2), y1 = Math.floor(Math.max(a[1], b[1]) / 2);
    for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) { const k = x + ',' + y; (segs.get(k) || segs.set(k, []).get(k)).push([a, b]); } } });
  const cross = (a, b, c, d) => { const o = (p, q, r) => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
    return o(a, b, c) * o(a, b, d) < 0 && o(c, d, a) * o(c, d, b) < 0; };
  const cuts = (a, b) => { const d = Math.hypot(b[0] - a[0], b[1] - a[1]); if (d <= 3) return false; const seen = new Set();
    // shrink the join 0.2 km at each end so the pipes it joins do not count
    const u = [(b[0] - a[0]) / d, (b[1] - a[1]) / d], A = [a[0] + u[0] * 0.2, a[1] + u[1] * 0.2], B = [b[0] - u[0] * 0.2, b[1] - u[1] * 0.2];
    for (let t = 0; t <= d; t += 1) { const k = Math.floor((a[0] + u[0] * t) / 2) + ',' + Math.floor((a[1] + u[1] * t) / 2); if (seen.has(k)) continue; seen.add(k);
      for (const [c, e] of segs.get(k) || []) if (cross(A, B, c, e)) return true; } return false; };
  const ends = [], looseCount = new Map();
  all.forEach(([, p], i) => { if (p.length < 2) return;
    for (const atEnd of [false, true]) { const e = atEnd ? p.at(-1) : p[0];
      const touch = around(vtx, 1, e, 0.01).some(([k, j]) => k !== i && Math.hypot(all[k][1][j][0] - e[0], all[k][1][j][1] - e[1]) < 0.01);
      if (!touch) { ends.push({ i, e, h: heading(p, atEnd), L: lineKm(p) }); looseCount.set(i, (looseCount.get(i) || 0) + 1); } } });
  const bridges = { transmission: [], other: [] }, joined = new Set();
  const add = (i, k, a, b) => { const cls = all[i][0] === 'transmission' || all[k][0] === 'transmission' ? 'transmission' : 'other';
    bridges[cls].push([a, b]); bN++; bKm += Math.hypot(a[0] - b[0], a[1] - b[1]); joined.add(i).add(k); };
  // end to end
  const endGrid = gridFor(5, ends.map((x, n) => [x.e, n])), pairs = [];
  ends.forEach((a, n) => { for (const m of around(endGrid, 5, a.e, 60)) { if (m <= n) continue; const b = ends[m]; if (b.i === a.i) continue;
    const dx = b.e[0] - a.e[0], dy = b.e[1] - a.e[1], d = Math.hypot(dx, dy); if (d > 60 || d < 0.01) continue;
    const ca = (dx * a.h[0] + dy * a.h[1]) / d, cb = -(dx * b.h[0] + dy * b.h[1]) / d, short = Math.min(a.L, b.L);
    if (short < 1 && d > 2) continue;                                   // a fragment's heading means little: near joins only
    if (d > 25 && (short < 5 || ca < C2X || cb < C2X)) continue;        // very long: both pieces long and closely in line
    if (d > 5 && (short < 3 || ca < C2L || cb < C2L)) continue;         // long: both pieces substantial and in line
    if (d >= 0.5 && (ca < C2 || cb < C2)) continue;
    pairs.push([d / ((ca + cb) / 2 + 0.5), n, m]); } });
  pairs.sort((x, y) => x[0] - y[0]);
  const used = new Set();
  for (const [, n, m] of pairs) { if (used.has(n) || used.has(m)) continue; const a = ends[n], b = ends[m];
    if (!okJoin(a.e, b.e) || cuts(a.e, b.e)) continue; used.add(n).add(m); add(a.i, b.i, a.e, b.e); }
  // end to pipe
  const vtx3 = gridFor(3, all.flatMap(([, p], i) => p.map((q, j) => [q, [i, j]])));
  const C3F = Math.cos(30 * Math.PI / 180);
  ends.forEach((a, n) => { if (used.has(n)) return; let best = null, bs = Infinity; const reach = a.L < 1 ? 1 : a.L < 3 ? 3 : 15;
    for (const [k, j] of around(vtx3, 3, a.e, reach)) { if (k === a.i) continue; const q = all[k][1][j];
      const dx = q[0] - a.e[0], dy = q[1] - a.e[1], d = Math.hypot(dx, dy); if (d > reach || d < 0.01) continue;
      const c = (dx * a.h[0] + dy * a.h[1]) / d; if (d > 0.5 && c < C3 || d > 3 && c < C3F) continue;
      const sc = d / (Math.max(c, 0) + 0.5); if (sc < bs) { bs = sc; best = [k, q]; } }
    if (best && okJoin(a.e, best[1]) && !cuts(a.e, best[1])) { used.add(n); add(a.i, best[0], a.e, best[1]); } });
  for (const c of ['transmission', 'other']) lines[c] = lines[c].concat(bridges[c]);
  lone = new Set(all.filter(([, p], i) => looseCount.get(i) === 2 && !joined.has(i) && lineKm(p) < 0.5).map(([, p]) => p));
  return bridges.transmission.length + bridges.other.length; };
for (let r = 0; r < 4 && round() > 0; r++);
// Last, networks: pieces that touch (or were joined) form one network. Each separate network of 2 km or more is linked
// to its nearest neighbour network, shortest links first (a minimum spanning tree), from a loose pipe end to the nearest
// point of the other network, up to 40 km, never across the sea, France or another pipe. This is what makes a
// fragmented country (Ireland) read as one network; those links are the least certain lines on the map.
// Then dead ends: see below.
{ lines.transmission = chains(lines.transmission); lines.other = chains(lines.other);
  const all = [...lines.transmission.map(p => ['transmission', p]), ...lines.other.map(p => ['other', p])];
  const par = all.map((_, i) => i), find = i => par[i] === i ? i : (par[i] = find(par[i])), uni = (a, b) => { a = find(a); b = find(b); if (a !== b) par[a] = b; return a !== b; };
  const vtx = gridFor(1, all.flatMap(([, p], i) => p.map((q, j) => [q, [i, j]])));
  all.forEach(([, p], i) => { for (const e of [p[0], p.at(-1)]) for (const [k, j] of around(vtx, 1, e, 0.01)) if (k !== i && Math.hypot(all[k][1][j][0] - e[0], all[k][1][j][1] - e[1]) < 0.01) uni(i, k); });
  const size = new Map(); all.forEach(([, p], i) => size.set(find(i), (size.get(find(i)) || 0) + lineKm(p)));
  const segs = new Map(); all.forEach(([, p]) => { for (let j = 1; j < p.length; j++) { const a = p[j - 1], b = p[j];
    for (let x = Math.floor(Math.min(a[0], b[0]) / 2); x <= Math.floor(Math.max(a[0], b[0]) / 2); x++) for (let y = Math.floor(Math.min(a[1], b[1]) / 2); y <= Math.floor(Math.max(a[1], b[1]) / 2); y++) { const k = x + ',' + y; (segs.get(k) || segs.set(k, []).get(k)).push([a, b]); } } });
  const o = (p, q, r) => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
  const cuts = (a, b) => { const d = Math.hypot(b[0] - a[0], b[1] - a[1]); if (d < 0.5) return false; const u = [(b[0] - a[0]) / d, (b[1] - a[1]) / d], A = [a[0] + u[0] * 0.2, a[1] + u[1] * 0.2], B = [b[0] - u[0] * 0.2, b[1] - u[1] * 0.2], seen = new Set();
    for (let t = 0; t <= d; t += 1) { const k = Math.floor((a[0] + u[0] * t) / 2) + ',' + Math.floor((a[1] + u[1] * t) / 2); if (seen.has(k)) continue; seen.add(k);
      for (const [c, e] of segs.get(k) || []) if (o(A, B, c) * o(A, B, e) < 0 && o(c, e, A) * o(c, e, B) < 0) return true; } return false; };
  const vtx5 = gridFor(5, all.flatMap(([, p], i) => p.map((q, j) => [q, [i, j]]))), cand = [];
  all.forEach(([, p], i) => { if (size.get(find(i)) < 2) return;
    for (const e of [p[0], p.at(-1)]) { if (around(vtx, 1, e, 0.01).some(([k, j]) => k !== i && Math.hypot(all[k][1][j][0] - e[0], all[k][1][j][1] - e[1]) < 0.01)) continue;
      const best = new Map();   // nearest point in each other network
      for (const [k, j] of around(vtx5, 5, e, 40)) { const r = find(k); if (r === find(i) || size.get(r) < 2) continue; const q = all[k][1][j], d = Math.hypot(q[0] - e[0], q[1] - e[1]);
        if (d <= 40 && (!best.has(r) || d < best.get(r)[0])) best.set(r, [d, k, q]); }
      for (const [d, k, q] of best.values()) cand.push([d, i, k, e, q]); } });
  cand.sort((x, y) => x[0] - y[0]); let nL = 0;
  for (const [d, i, k, e, q] of cand) { if (find(i) === find(k) || !okJoin(e, q) || cuts(e, q)) continue; uni(i, k);
    const cls = all[i][0] === 'transmission' || all[k][0] === 'transmission' ? 'transmission' : 'other'; lines[cls].push([e, q]); bN++; bKm += d; nL++; }
  stats.links = nL;
  // dead ends: a pipe 3 km or longer that still stops short joins the nearest other pipe it roughly faces (within 60
  // degrees), up to 20 km, without crossing another pipe
  const all2 = [...lines.transmission.map(p => ['transmission', p]), ...lines.other.map(p => ['other', p])];
  const v1 = gridFor(1, all2.flatMap(([, p], i) => p.map((q, j) => [q, [i, j]]))), v5 = gridFor(5, all2.flatMap(([, p], i) => p.map((q, j) => [q, [i, j]])));
  const CD = Math.cos(60 * Math.PI / 180), add2 = []; let nD = 0;
  all2.forEach(([cls, p], i) => { if (p.length < 2 || lineKm(p) < 3) return;
    for (const atEnd of [false, true]) { const e = atEnd ? p.at(-1) : p[0];
      if (around(v1, 1, e, 0.01).some(([k, j]) => k !== i && Math.hypot(all2[k][1][j][0] - e[0], all2[k][1][j][1] - e[1]) < 0.01)) continue;
      const h = heading(p, atEnd); let best = null, bs = Infinity;
      for (const [k, j] of around(v5, 5, e, 20)) { if (k === i) continue; const q = all2[k][1][j], dx = q[0] - e[0], dy = q[1] - e[1], d = Math.hypot(dx, dy);
        if (d > 20 || d < 0.01) continue; const c = (dx * h[0] + dy * h[1]) / d; if (c < CD) continue;
        const sc = d / (c + 0.3); if (sc < bs) { bs = sc; best = [k, q, d]; } }
      if (best && okJoin(e, best[1]) && !cuts(e, best[1])) add2.push([cls === 'transmission' || all2[best[0]][0] === 'transmission' ? 'transmission' : 'other', [e, best[1]], best[2]]); } });
  for (const [c, l, d] of add2) { lines[c].push(l); bN++; bKm += d; nD++; }
  stats.deadEnds = nD; }
lines.transmission = chains(lines.transmission); lines.other = chains(lines.other);
stats.chains = `${nWays} ways merged into ${lines.transmission.length + lines.other.length} chains`;
stats.bridges = bN; stats.bridgeKm = Math.round(bKm);
// lone fragments under 0.5 km, joined to nothing, are dropped
for (const c of ['transmission', 'other']) lines[c] = lines[c].filter(p => !lone.has(p));
// Italy's gaps. OpenStreetMap maps little of Snam's network south of the Po valley (about 2,500 km in all of central and
// southern Italy, almost none in Tuscany, Umbria or Lazio, against some 33,000 km in service). SciGRID_gas IGGIELGN (DLR,
// Zenodo record 4767098, CC BY 4.0) has the whole transmission network, as straight runs between stations. Its Italian
// segments are walked in 2 km steps, and only the stretches more than 8 km from any line already drawn are kept, each run
// carried one step further at both ends so it meets the line it continues.
const SG_URL = 'https://zenodo.org/records/4767098';
let approx = [], approxKm = 0;
{
  const sg = JSON.parse(readFileSync(new URL('inputs/gas/scigrid/IGGIELGN_PipeSegments.geojson', root), 'utf8'));
  const CELL = 8, NEAR = 8, have = new Map(), key = (x, y) => `${Math.floor(x / CELL)},${Math.floor(y / CELL)}`;
  const addPt = p => { const k = key(p[0], p[1]); if (!have.has(k)) have.set(k, []); have.get(k).push(p); };
  for (const c of ['transmission', 'other']) for (const l of lines[c]) for (let i = 0; i < l.length; i++) {
    addPt(l[i]); if (i) { const a = l[i - 1], b = l[i], n = Math.floor(Math.hypot(b[0] - a[0], b[1] - a[1]) / 2); for (let j = 1; j < n; j++) addPt([a[0] + (b[0] - a[0]) * j / n, a[1] + (b[1] - a[1]) * j / n]); } }
  const near = p => { const cx = Math.floor(p[0] / CELL), cy = Math.floor(p[1] / CELL);
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (const q of have.get(`${cx + dx},${cy + dy}`) || []) if (Math.hypot(q[0] - p[0], q[1] - p[1]) < NEAR) return true; return false; };
  for (const f of sg.features) {
    if (!(f.properties.country_code || []).includes('IT') || f.geometry.type !== 'LineString') continue;
    const pts = f.geometry.coordinates.map(([lon, lat]) => ll(lat, lon)), s = [];
    for (let i = 1; i < pts.length; i++) { const a = pts[i - 1], b = pts[i], n = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / 2));
      for (let j = i === 1 ? 0 : 1; j <= n; j++) s.push([a[0] + (b[0] - a[0]) * j / n, a[1] + (b[1] - a[1]) * j / n]); }
    const free = s.map(p => !near(p) && onLand(p));
    for (let i = 0; i < s.length;) { if (!free[i]) { i++; continue; } let j = i; while (j + 1 < s.length && free[j + 1]) j++;
      const run = s.slice(Math.max(0, i - 1), Math.min(s.length, j + 2)), km = lineKm(run);
      if (km >= 6) { approx.push(run); approxKm += km; } i = j + 1; }
  }
}
// one path per class; simplified to 0.6 km (transmission) and 1.5 km (other)
const path = (ls, tol) => ls.map(p => lineD(simplify(p, tol))).join('');
const out = {
  source: { name: 'OpenStreetMap', url: 'https://www.openstreetmap.org/copyright', licence: 'ODbL 1.0', credit: '© OpenStreetMap contributors', via: 'Geofabrik ' + raw.source, date: String(raw.date).slice(0, 10) },
  transmission: path(lines.transmission, 0.6), other: path(lines.other, 1.5),
  approx: path(approx, 0.6), approxSource: { name: 'SciGRID_gas IGGIELGN', publisher: 'DLR Institute of Networked Energy Systems', url: SG_URL, licence: 'CC BY 4.0', where: 'Italy, where OpenStreetMap has no line within 8 km' },
  compressors: comp.map(c => ({ x: r1(c.x), y: r1(c.y), name: c.name, operator: c.operator, osm: c.osm })),
};
writeFileSync(new URL('data/gas-osm.json', root), JSON.stringify(out));
console.log(stats.chains); console.log(`${stats.links} network links, ${stats.deadEnds} dead ends joined`);
console.log(`Italy gap fill from SciGRID_gas: ${approx.length} runs, ${Math.round(approxKm)} km`);
console.log(`bridged ${stats.bridges} gaps, ${stats.bridgeKm} km in all`);
console.log(`transmission ${Math.round(stats.transmission)} km in ${lines.transmission.length} ways, other ${Math.round(stats.other)} km in ${lines.other.length}, ${comp.length} compressor stations`);
console.log('left out:', stats.dropped);
console.log(`data/gas-osm.json: ${Math.round(JSON.stringify(out).length / 1024)} KB`);
