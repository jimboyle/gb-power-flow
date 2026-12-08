// Checks data/gas.json, the gas map's points and routes (scripts/build_gas.mjs). Node built-ins only.
//   node test/gas-geo.mjs
// It reads two files and no network: data/gas.json and data/geo.json (the land outlines and the map frame).
import { readFileSync } from 'node:fs';

const read = f => JSON.parse(readFileSync(new URL('../data/' + f, import.meta.url), 'utf8'));
const gas = read('gas.json'), geo = read('geo.json');
const [X0, Y0, X1, Y1] = geo.extent;
let run = 0; const failed = [];
const check = (name, bad) => { run++; if (bad.length) failed.push(`${name}: ${bad.length} failed, e.g. ${bad.slice(0, 5).join('; ')}`); };

// paths are M x,y L x,y …, one ring or line per M (scripts/eu_proj.mjs)
const parse = d => d.split('M').filter(Boolean).map(r => r.replace(/Z\s*$/, '').split('L').map(p => p.split(',').map(Number)));
const land = new Map(geo.land.map(l => [l.id, parse(l.d)]));
const landId = c => (c === 'GR' ? 'EL' : c);   // gas.json uses ENTSOG's country codes, the land layer Eurostat's
const inside = (p, rings) => { let c = false; for (const r of rings) for (let i = 0, j = r.length - 1; i < r.length; j = i++)
  if ((r[i][1] > p[1]) !== (r[j][1] > p[1]) && p[0] < (r[j][0] - r[i][0]) * (p[1] - r[i][1]) / (r[j][1] - r[i][1]) + r[i][0]) c = !c; return c; };
const segDist = (p, a, b) => { const dx = b[0] - a[0], dy = b[1] - a[1], L = dx * dx + dy * dy, t = L ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / L)) : 0;
  return Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy); };
const kmTo = (p, rings) => { if (inside(p, rings)) return 0; let d = Infinity; for (const r of rings) for (let i = 0, j = r.length - 1; i < r.length; j = i++) d = Math.min(d, segDist(p, r[j], r[i])); return d; };
const kmToLine = (p, ls) => Math.min(...ls.flatMap(l => l.slice(1).map((q, i) => segDist(p, l[i], q))));
const inFrame = ([x, y]) => Number.isFinite(x) && Number.isFinite(y) && x >= X0 && x <= X1 && y >= Y0 && y <= Y1;

const KINDS = ['border', 'lng', 'production', 'storage', 'transfer'];
const ids = new Set(gas.nodes.map(n => n.id));
check('node ids are unique', gas.nodes.map(n => n.id).filter((id, i, a) => a.indexOf(id) !== i));
// Owner rule: a position has a published source with its URL, or it says `unverified`; nothing is placed "by hand" any more.
check('every node has a name, a known kind, a source and at least one pointKey, and either a source URL or the unverified mark',
  gas.nodes.filter(n => !n.name || !KINDS.includes(n.kind) || !n.source || !Array.isArray(n.pointKeys) || !n.pointKeys.length
    || !(n.unverified ? n.source.startsWith('unverified:') && !n.url : /^https:\/\//.test(n.url) && !/^(hand|unverified)/.test(n.source))).map(n => n.id));
check('every node sits inside the map frame', gas.nodes.filter(n => !inFrame([n.x, n.y])).map(n => n.id));

// Near its countries: a border point within 15 km of each country it stands in (the land outline is simplified to about
// 1 km, and a few points are named for a station a little inside the border); anything else within 35 km of its
// country, which allows the floating LNG terminals and the Rough field, up to 30 km out to sea.
check('every node names the country or countries it stands in', gas.nodes.filter(n => !n.cc?.length || n.cc.some(c => !land.has(landId(c)))).map(n => `${n.id} ${n.cc}`));
check('every node sits near its countries', gas.nodes.flatMap(n => n.cc.filter(c => land.has(landId(c))).map(c => [n, c, kmTo([n.x, n.y], land.get(landId(c)))]))
  .filter(([n, , km]) => km > (n.kind === 'border' ? 15 : 35)).map(([n, c, km]) => `${n.id} is ${Math.round(km)} km from ${c}`));

const keys = gas.nodes.flatMap(n => n.pointKeys);
check('every pointKey is unique', keys.filter((k, i) => keys.indexOf(k) !== i));
check('every pointKey looks like an ENTSOG key', keys.filter(k => !/^(ITP|LNG|PRD|UGS)-\d{5}$/.test(k)));

// Corridors: the two systems in alphabetical order and a unit vector
check('every border node has an axis, and only border nodes do', gas.nodes.filter(n => (n.kind === 'border') !== Array.isArray(n.ax)).map(n => n.id));
check('every axis joins two systems, in order, along a unit vector', gas.nodes.filter(n => n.ax).filter(({ ax: [a, b, ux, uy] }) =>
  !(typeof a === 'string' && typeof b === 'string' && a < b && Math.abs(Math.hypot(ux, uy) - 1) < 0.02)).map(n => n.id));
check('a border node stands in one or both of the systems it joins', gas.nodes.filter(n => n.ax).filter(n => !n.cc.every(c => n.ax.slice(0, 2).map(s => (s === 'NI' ? 'UK' : s)).includes(c))).map(n => n.id));

// Routes
const PATH = /^(M-?\d+(\.\d)?,-?\d+(\.\d)?(L-?\d+(\.\d)?,-?\d+(\.\d)?)+)+$/;
check('route ids are unique', gas.routes.map(r => r.id).filter((id, i, a) => a.indexOf(id) !== i));
check('every route path parses', gas.routes.filter(r => !PATH.test(r.d) || parse(r.d).some(l => l.length < 2 || l.some(p => p.length !== 2 || !p.every(Number.isFinite)))).map(r => r.id));
check('every route stays inside the map frame', gas.routes.filter(r => parse(r.d).some(l => l.some(p => !inFrame(p)))).map(r => r.id));
check('every route names a source in the sources list', gas.routes.filter(r => !gas.sources.some(s => s.id === r.source)).map(r => r.id));
check('every node a route feeds exists', gas.routes.flatMap(r => r.nodes.filter(id => !ids.has(id)).map(id => `${r.id} -> ${id}`)));
check('a route passes within 5 km of each node it feeds, unless that node is unverified or an inland offtake placed from a place register (Moffat, Twynholm: ONS)', gas.routes.flatMap(r => r.nodes.map(id => [r, gas.nodes.find(n => n.id === id)]))
  .filter(([r, n]) => n && !n.unverified && !n.source.startsWith('ons:') && kmToLine([n.x, n.y], parse(r.d)) > 5).map(([r, n]) => `${r.id} -> ${n.id}`));

// Virtual points and the list of points not drawn
check('every virtual point and the points it covers are on the map', Object.entries(gas.vips).flatMap(([v, m]) => [v, ...m]).filter(k => !keys.includes(k)));
check('no point is both on the map and listed as not drawn', gas.unplaced.map(u => u[0]).filter(k => keys.includes(k)));

console.log(failed.length ? failed.map(f => 'FAIL ' + f).join('\n') : '', `\n${run - failed.length}/${run} gas-geo checks passed (${gas.nodes.length} nodes, ${keys.length} pointKeys, ${gas.routes.length} routes)`);
process.exit(failed.length ? 1 : 0);
