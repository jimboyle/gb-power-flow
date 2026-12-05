// Checks Slovakia's geo file and server figures against live OKTE data (docs/COUNTRY.md). No web server needed.
//   node test/sk.mjs
import fs from 'node:fs';
import { respond } from '../server/sk.mjs';

const H = 3600000, QH = 900000;
const FUELS = ['Wind', 'Hydro', 'Gas', 'Nuclear', 'Solar', 'Biomass', 'Oil', 'Coal', 'Storage', 'Other'];
const NEIGHBOURS = ['CZ', 'PL', 'HU', 'UA'];
let failures = 0;
const check = (ok, what) => { if (!ok) { failures++; console.log('  FAIL:', what); } };
const sum = a => a.reduce((s, v) => s + v, 0);
const stamp = ms => new Date(ms).toISOString().slice(0, 16) + 'Z';

// ---------- geo
const geo = JSON.parse(fs.readFileSync(new URL('../data/geo-sk.json', import.meta.url), 'utf8'));
const [x0, y0, x1, y1] = geo.view;
console.log(`geo-sk.json: ${Object.keys(geo.zones).length} zone, ${geo.units.length} units (${Math.round(sum(geo.units.map(u => u[6])))} MW), ${geo.lines.length} lines, view ${geo.view.join(' ')}`);
console.log('  installed MW:', Object.entries(geo.cap._SK).map(([f, v]) => `${f} ${v}`).join(', '));
check(geo.cc === 'sk' && geo.zones._SK?.d.startsWith('M'), 'zone _SK with an outline');
check(x1 - x0 > 330 && x1 - x0 < 520 && y1 - y0 > 150 && y1 - y0 < 320, 'view is the size of Slovakia');
check(new Set(geo.units.map(u => u[0])).size === geo.units.length, 'unit ids are unique');
for (const u of geo.units) {
  check(geo.zones[u[3]] && FUELS.includes(u[4]) && u[6] >= 10, `unit ${u[5]}: zone, fuel, 10 MW or more`);
  check(u[1] >= x0 && u[1] <= x1 && u[2] >= y0 && u[2] <= y1, `unit ${u[5]}: position inside Slovakia's box`);
}
for (const [name, mw] of [['Mochovce', 1882], ['Bohunice', 1000], ['Gabčíkovo', 720], ['Čierny Váh', 734]]) {
  const got = sum(geo.units.filter(u => u[5].startsWith(name)).map(u => u[6]));
  check(Math.abs(got - mw) < 30, `${name}: ${Math.round(got)} MW, about ${mw} expected`);
}
for (const f of Object.keys(geo.cap._SK)) check(FUELS.includes(f), `capacity fuel ${f}`);
for (const f of FUELS) { const drawn = sum(geo.units.filter(u => u[4] === f).map(u => u[6])); check(drawn <= (geo.cap._SK[f] || 0) * 1.05 + 1, `drawn ${f} (${Math.round(drawn)} MW) within installed (${geo.cap._SK[f] || 0})`); }
for (const c of NEIGHBOURS) {
  const l = geo.lines.filter(x => x.to.replace('_', '') === c);
  check(l.length && Math.abs(sum(l.map(x => x.share)) - 1) < 1e-9, `lines to ${c}, shares adding to 1`);
}

// ---------- server
async function run(label, t) {
  const asked = t ?? Date.now(), start = Date.now();
  let d;
  try { d = await respond(t); } catch (e) { check(false, `${label}: ${e.code} ${e.message}`); return; }
  const lag = (asked - d.t) / 60000, took = Date.now() - start;
  console.log(`\n${label}: asked ${stamp(asked)}, figures for ${stamp(d.t)} (${Math.round(lag)} min before), took ${took} ms, source ${d.source}`);
  check(took < 30000, 'reply within 30 s');
  check(d.t % QH === 0 && d.t <= asked && asked - d.t <= 3 * H + QH, 'time within three hours before the one asked');
  const q = d.zones._SK;
  console.log(`  _SK: demand ${q.demand ?? 'none'}, gen by fuel ${q.gen ? JSON.stringify(q.gen) : 'none'}, charge ${q.charge} MW`);
  check(q.demand === null && q.gen === null && d.national === null, 'no demand, generation or national figures');
  console.log('    balance check: not possible without demand and generation');
  console.log(`  borders: ${d.borders.length ? JSON.stringify(d.borders) : 'none (metered by the neighbours)'}`);
  const rows = d.prices._SK || [];
  const here = rows.filter(r => r[0] <= d.t).at(-1);
  console.log(`  day-ahead prices: ${rows.length}${rows.length ? `, ${stamp(rows[0][0])} to ${stamp(rows.at(-1)[0])}; at the figures' time €${here?.[1]}/MWh` : ''}`);
  const ordered = r => r.every((x, i) => x[0] >= d.t - 50 * H && x[0] <= d.t + 26 * H && x.slice(1).every(Number.isFinite) && (!i || x[0] > r[i - 1][0]));
  check(rows.length > 150 && ordered(rows), 'day-ahead prices present, in order and in the window');
  check(here && d.t - here[0] < QH, "prices reach the figures' time");
  const imb = d.imbalances._SK || [];
  console.log(`  imbalance prices: ${imb.length}${imb.length ? `, ${stamp(imb[0][0])} to ${stamp(imb.at(-1)[0])} (latest starts ${(Math.abs(asked - imb.at(-1)[0]) / H).toFixed(1)} h ${imb.at(-1)[0] <= asked ? 'before' : 'after'} the time asked, at €${imb.at(-1)[1]}/MWh)` : ''}`);
  check(ordered(imb), 'imbalance prices in order and in the window');
  check(imb.length > 0, 'some imbalance prices');
  for (const n of d.notes) console.log('  note:', n);
  return d;
}

const a = respond(null), b = respond(null);
check(a === b, 'two calls for the same moment share one fetch');
a.catch(() => {}); b.catch(() => {});
const live = await run('Live', null);
if (live) check(Date.now() - live.t < H, 'live figures are recent');
await run('30 hours ago', Date.now() - 30 * H);
const old = await run('A month ago', Date.now() - 30 * 24 * H);
if (old) check(old.notes.some(n => n.includes('settlement metering')), 'a settled quarter-hour quotes the metered totals');
try { await respond(Date.parse('2000-06-01T12:00:00Z')); check(false, 'a time with no data should throw'); }
catch (e) { console.log(`\nA time with no data: ${e.code} ${e.message}`); check(e.code === 502 && e.message.startsWith('no OKTE'), 'no data gives 502'); }

console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll checks passed');
process.exitCode = failures ? 1 : 0;
