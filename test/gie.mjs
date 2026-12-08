// Checks server/gie.mjs (GIE AGSI+ storage and ALSI LNG sites) against two recorded GIE trees, offline. Node built-ins only.
//   node test/gie.mjs
// The trees are test/fixtures/gie-agsi.json.gz and gie-alsi.json.gz: GIE's /api?date=2026-12-06, the whole of each platform.
import { readFileSync } from 'node:fs';
import zlib from 'node:zlib';
import { facilities, storageSite, lngSite, countries } from '../server/gie.mjs';

const tree = f => JSON.parse(zlib.gunzipSync(readFileSync(new URL(`./fixtures/${f}.json.gz`, import.meta.url))));
const geo = JSON.parse(readFileSync(new URL('../data/geo.json', import.meta.url), 'utf8'));
const agsi = tree('gie-agsi'), alsi = tree('gie-alsi');
const storage = facilities(agsi).map(storageSite), lng = facilities(alsi).map(lngSite), cty = countries(agsi);
let run = 0; const failed = [];
const check = (name, bad) => { run++; if (bad.length) failed.push(`${name}: ${bad.length} failed, e.g. ${bad.slice(0, 5).join('; ')}`); };

// what the recorded day holds (2026-12-06): Britain only from its post-Brexit entries, no "historical data" entries, no
// Spanish virtual tank
check('94 storage sites and 31 LNG terminals', storage.length === 94 && lng.length === 31 ? [] : [`${storage.length} and ${lng.length}`]);
check('no historical, post-Brexit-labelled or virtual-tank entries', [...storage, ...lng].filter(s => /historical|Post-Brexit|TVB/i.test(s.name)).map(s => s.name));
check('every site has an id, a name, a two-letter country and a figure', [...storage, ...lng].filter(s => !s.id || !s.name || !/^[A-Z]{2}$/.test(s.cc) || (s.twh == null && s.sendOut == null)).map(s => s.id));
check('site ids are unique', [...storage, ...lng].map(s => s.id).filter((id, i, a) => a.indexOf(id) !== i));
check("Britain's storage is UK", storage.filter(s => s.cc === 'UK').length === 3 && cty.UK ? [] : ['no UK']);
// a site can report a little over 100% (Alkmaar 100.76% on 6 Dec 2026): gas held above its declared working volume
check('fill levels between 0 and 102%', [...storage, ...lng].filter(s => s.full != null && (s.full < 0 || s.full > 102)).map(s => `${s.name} ${s.full}`));
check("the four 0,0 entries take their retired entries' positions", ['UGS Kraak', 'Panigaglia LNG Terminal', 'TEP Storage Hub (Allmenhausen, Kirchheiligen)', 'VGS GSD Gas Storage (Lille Torup, Stenlille)']
  .filter(nm => !(storage.find(s => s.name === nm) || lng.find(s => s.name === nm))?.posFrom));
const zee = lng.find(s => s.id === '21W0000000001245');
check('Zeebrugge: 569.4 GWh/d sent out, 81.4% full', zee && zee.sendOut === 569.4 && zee.full === 81.4 ? [] : [JSON.stringify(zee)]);

// on the map: inside the frame, and within 35 km of its own country (floating terminals lie offshore). Ukraine and Serbia
// are outside the land layer, so only the frame is checked for them.
const [X0, Y0, X1, Y1] = geo.extent;
const parse = d => d.split('M').filter(Boolean).map(r => r.replace(/Z\s*$/, '').split('L').map(p => p.split(',').map(Number)));
const land = new Map(geo.land.map(l => [l.id, parse(l.d)]));
const landId = c => (c === 'UK' ? 'GB' : c === 'GR' ? 'EL' : c);
const inside = (p, rings) => { let c = false; for (const r of rings) for (let i = 0, j = r.length - 1; i < r.length; j = i++)
  if ((r[i][1] > p[1]) !== (r[j][1] > p[1]) && p[0] < (r[j][0] - r[i][0]) * (p[1] - r[i][1]) / (r[j][1] - r[i][1]) + r[i][0]) c = !c; return c; };
const segDist = (p, a, b) => { const dx = b[0] - a[0], dy = b[1] - a[1], L = dx * dx + dy * dy, t = L ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / L)) : 0;
  return Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy); };
const kmTo = (p, rings) => { if (inside(p, rings)) return 0; let d = Infinity; for (const r of rings) for (let i = 0, j = r.length - 1; i < r.length; j = i++) d = Math.min(d, segDist(p, r[j], r[i])); return d; };
check('every site sits inside the map frame', [...storage, ...lng].filter(s => !(s.x >= X0 && s.x <= X1 && s.y >= Y0 && s.y <= Y1)).map(s => s.name));
check('every site sits within 35 km of its country', [...storage, ...lng].filter(s => land.has(landId(s.cc))).map(s => [s, kmTo([s.x, s.y], land.get(landId(s.cc)))])
  .filter(([, km]) => km > 35).map(([s, km]) => `${s.name} (${s.cc}) ${Math.round(km)} km away`));

console.log(failed.length ? failed.join('\n') : `gie: ${run} checks passed (${storage.length} storage sites, ${lng.length} LNG terminals)`);
process.exitCode = failed.length ? 1 : 0;
