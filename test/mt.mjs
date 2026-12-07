// Checks Malta's geo file and server figures against ENTSO-E's data (docs/COUNTRY.md). No web server needed.
//   ENTSOE_PER_MIN=40 node test/mt.mjs
import fs from 'node:fs';
import { respond } from '../server/mt.mjs';

const H = 3600000, QH = 900000;
let failures = 0;
const check = (ok, what) => { if (!ok) { failures++; console.log('  FAIL:', what); } };
const stamp = ms => new Date(ms).toISOString().slice(0, 16) + 'Z';

// ---------- geo
const geo = JSON.parse(fs.readFileSync(new URL('../data/geo-mt.json', import.meta.url), 'utf8'));
const [x0, y0, x1, y1] = geo.view;
console.log(`geo-mt.json: ${Object.keys(geo.zones).length} zone, ${geo.units.length} units (${geo.units.reduce((s, u) => s + u[6], 0)} MW), ${geo.lines.length} line, view ${geo.view.join(' ')}`);
console.log('  installed MW:', Object.entries(geo.cap._MT).map(([f, v]) => `${f} ${v}`).join(', '));
check(geo.cc === 'mt' && geo.zones._MT?.d.startsWith('M'), 'zone _MT with an outline');
check(x1 - x0 > 15 && x1 - x0 < 70 && y1 - y0 > 10 && y1 - y0 < 70, 'view is the size of Malta');
for (const u of geo.units) check(u[3] === '_MT' && u[1] >= x0 && u[1] <= x1 && u[2] >= y0 && u[2] <= y1, `unit ${u[5]} inside Malta's box`);
check(geo.lines.length === 1 && geo.lines[0].to === '_ITSICI', 'the line to Sicily');

// ---------- server
async function run(label, t) {
  const asked = t ?? Date.now(), start = Date.now();
  let d;
  try { d = await respond(t); } catch (e) { check(false, `${label}: ${e.code} ${e.message}`); return; }
  console.log(`\n${label}: asked ${stamp(asked)}, figures for ${stamp(d.t)} (${Math.round((asked - d.t) / 60000)} min before), took ${Date.now() - start} ms, source ${d.source}`);
  check(d.t % QH === 0 && d.t <= asked && asked - d.t <= 3 * H + QH, 'time within three hours before the one asked');
  const q = d.zones._MT;
  console.log(`  _MT: demand ${q.demand}, gen ${q.gen} (not published; no balance to check)`);
  check(q.demand === null && q.gen === null, 'no invented demand or generation');
  console.log('  borders (+ into Malta):', d.borders.map(b => `${b.to} ${b.mw} ${b.kind}`).join(', '));
  check(d.borders.length === 1 && Math.abs(d.borders[0].mw) <= 260, 'one border, within the cable\'s rating');
  console.log(`  day-ahead prices: ${Object.keys(d.prices).length ? 'some' : 'none'}`);
  for (const n of d.notes) console.log('  note:', n);
  return d;
}

const a = respond(null), b = respond(null);
check(a === b, 'two calls for the same moment share one fetch');
a.catch(() => {}); b.catch(() => {});
await run('Live', null);
await run('30 hours ago', Date.now() - 30 * H);
try { await respond(Date.parse('2010-06-01T12:00:00Z')); check(false, 'a time with no data should throw'); }
catch (e) { console.log(`\nA time with no data: ${e.code} ${e.message}`); check(e.code === 502, 'no data gives 502'); }

console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll checks passed');
process.exitCode = failures ? 1 : 0;
