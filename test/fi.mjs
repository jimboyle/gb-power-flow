// Checks data/geo-fi.json and server/fi.mjs against live data and prints a short report (docs/COUNTRY.md).
//   node test/fi.mjs
import fs from 'node:fs';
import { respond, UNITS } from '../server/fi.mjs';
import { parsePath } from '../scripts/eu_proj.mjs';

const HOUR = 36e5, QUARTER = 9e5;
const FUELS = 'Wind Hydro Gas Nuclear Solar Biomass Oil Coal Storage Other'.split(' ');
const TO = ['_SE1', '_SE3', '_NO4', 'EE'];
let failed = 0;
const check = (ok, what) => { if (!ok) { failed++; console.log('  FAIL', what); } return ok; };
const sum = a => a.reduce((s, v) => s + v, 0);
const when = t => new Date(t).toISOString().slice(0, 16) + 'Z';

// ---------- geo
const g = JSON.parse(fs.readFileSync(new URL('../data/geo-fi.json', import.meta.url), 'utf8'));
const count = f => g.units.filter(u => u[4] === f).length;
console.log(`geo: ${Object.keys(g.zones).length} zone, ${g.units.length} stations (${FUELS.filter(count).map(f => `${f} ${count(f)}`).join(', ')}), ${g.lines.length} lines, view ${g.view.join(' ')}`);
console.log('  installed MW:', Object.entries(g.cap._FI).map(([f, v]) => `${f} ${v}`).join(', '));
check(g.cc === 'fi' && g.zones._FI?.d.startsWith('M'), 'zone _FI with an outline');
check(g.view[2] - g.view[0] > 400 && g.view[2] - g.view[0] < 900 && g.view[3] - g.view[1] > 900 && g.view[3] - g.view[1] < 1400, 'view is the size of Finland');
check(new Set(g.units.map(u => u[0])).size === g.units.length, 'station ids are unique');
check(g.units.every(u => u[3] === '_FI' && FUELS.includes(u[4]) && u[6] >= 40), 'every station has the zone, a known fuel and 40 MW or more');
const rings = parsePath(g.zones._FI.d);
const inside = (x, y) => rings.reduce((v, r) => { for (let i = 0, j = r.length - 1; i < r.length; j = i++) { const [a, b] = r[i], [c, d] = r[j]; if ((b > y) !== (d > y) && x < (c - a) * (y - b) / (d - b) + a) v = !v; } return v; }, false);
const near = u => inside(u[1], u[2]) || rings.some(r => r.some(([a, b], i) => { const [c, d] = r[(i + 1) % r.length], dx = c - a, dy = d - b,
  k = Math.max(0, Math.min(1, ((u[1] - a) * dx + (u[2] - b) * dy) / (dx * dx + dy * dy || 1))); return Math.hypot(u[1] - a - k * dx, u[2] - b - k * dy) < 15; }));
const lost = g.units.filter(u => !near(u));
check(!lost.length, `every station is in or within 15 km of the outline: ${lost.map(u => u[5]).join(', ')}`);
for (const f of FUELS) check(sum(g.units.filter(u => u[4] === f).map(u => u[6])) <= (g.cap._FI[f] || 0) * 1.02 + 1, `drawn ${f} within installed capacity`);
for (const to of [...TO, 'RU']) { const l = g.lines.filter(l => l.to === to); check(l.length && Math.abs(sum(l.map(x => x.share)) - 1) < 1e-9, `lines to ${to}, shares adding to 1`); }
for (const l of g.lines) console.log(`  line ${l.zone} – ${l.to.padEnd(4)} share ${l.share}  ${l.label}`);

check(Object.keys(UNITS).every(n => g.units.some(u => u[5] === n)), 'every station named in the unit table is on the map');
const byId = new Map(g.units.map(u => [u[0], u]));

// ---------- server
async function run(label, t) {
  const asked = t ?? Date.now(), start = Date.now();
  console.log(`\n--- ${label}`);
  let r;
  try { r = await respond(t); } catch (e) { check(false, `${label}: ${e.code} ${e.message}`); return null; }
  console.log(`asked ${when(asked)}, figures for ${when(r.t)} (lag ${Math.round((asked - r.t) / 60000)} min), took ${Date.now() - start} ms. ${r.source}`);
  check(r.t % QUARTER === 0 && r.t <= asked && asked - r.t <= 3 * HOUR + QUARTER, 'time within three hours before the one asked');
  const Z = r.zones._FI;
  if (!check(Z && Z.demand > 5000 && Z.demand < 17000 && Z.gen, 'plausible demand, and generation by fuel')) return r;
  const gen = sum(Object.values(Z.gen)), flows = sum(r.borders.map(b => b.mw)), gap = gen - Z.charge - Z.demand + flows, pc = 100 * gap / Z.demand;
  console.log(`_FI demand ${Z.demand} MW${Z.t ? ` (for ${when(Z.t)})` : ''}${Z.est ? ', estimated' : ''}`);
  console.log('    gen:', Object.entries(Z.gen).map(([f, v]) => `${f} ${v}`).join(', '), `= ${gen}`);
  const explained = r.notes.some(n => n.includes('do not balance'));
  console.log(`    balance: gen ${gen} - charge ${Z.charge} - demand ${Z.demand} + flows ${flows} = ${Math.round(gap)} MW (${pc.toFixed(1)}%)${Math.abs(pc) <= 5 ? ', within 5%' : explained ? ', explained in notes' : ''}`);
  check(Math.abs(pc) <= 5 || explained, 'balance within 5% or explained');
  check(Object.entries(Z.gen).every(([f, v]) => FUELS.includes(f) && v >= 0), 'known fuels, none negative');
  console.log('borders (+ into Finland):', r.borders.map(b => `${b.to} ${b.mw} ${b.kind}`).join(', '));
  console.log(`net import ${r.national.netImport} MW, sum of borders ${flows} MW`);
  check(Math.abs(flows - r.national.netImport) <= Math.max(1, 0.05 * Math.abs(r.national.netImport)), 'borders add up to net import');
  check(r.borders.length === 4 && TO.every(to => r.borders.some(b => b.to === to && b.zone === '_FI' && b.kind === 'metered')), 'the four metered borders');
  const da = r.prices._FI || [], price = da.filter(x => x[0] <= r.t).at(-1);
  console.log(`day-ahead prices: ${da.length}${da.length ? `, ${when(da[0][0])} to ${when(da.at(-1)[0])}; at the figures' time €${price?.[1]}` : ''}`);
  check(price && r.t - price[0] <= HOUR && da.every((x, i) => x[0] >= r.t - 50 * HOUR && x[0] <= r.t + 26 * HOUR && (!i || x[0] > da[i - 1][0])), 'day-ahead prices in the window, covering the moment');
  console.log(`metered stations${r.unitsAt ? ` (${when(r.unitsAt)})` : ''}: ${Object.entries(r.units).map(([id, v]) => `${byId.get(id)?.[5]} ${v}`).join(', ') || 'none'}`);
  check(Object.entries(r.units).every(([id, v]) => byId.has(id) && v >= 0 && v <= 1.25 * byId.get(id)[6] + 20), 'metered stations are on the map and within capacity');
  const imb = r.imbalances._FI || [], now = imb.filter(x => x[0] <= r.t).at(-1);
  console.log(`imbalance prices: ${imb.length}${imb.length ? `, ${when(imb[0][0])} to ${when(imb.at(-1)[0])}; latest at the figures' time: long €${now?.[1]} short €${now?.[2]}` : ''}`);
  check(now && r.t - now[0] < 6 * HOUR, 'imbalance prices within six hours');
  check(imb.every((x, i) => x[0] >= r.t - 50 * HOUR && x[0] <= r.t + 26 * HOUR && (!i || x[0] > imb[i - 1][0])), 'imbalance prices in order and in the window');
  for (const n of r.notes) console.log('note:', n);
  return r;
}

const a = respond(null), b = respond(null);
check(a === b, 'two calls for the same moment share one fetch');
a.catch(() => {}); b.catch(() => {});
const live = await run('live: respond(null)', null);
if (live) check(Date.now() - live.t < HOUR, 'live flows are recent');

const past = await run('past: respond(now - 30 h)', Date.now() - 30 * HOUR);
if (past) check(past.source.startsWith('Fingrid'), 'a past reply comes from Fingrid');
const old = await run('past: respond(now - 7 days)', Date.now() - 168 * HOUR);
if (old) check(Object.keys(old.units).length > 5, 'a week-old reply has metered stations');

// an independent check of the live figures: Fingrid's own, for the moment of Statnett's national figures and just before
if (live) {
  const at = live.zones._FI.t ?? live.t, f = await run('cross-check: Fingrid at the time of Statnett\'s national figures', at + QUARTER - 1);
  if (f) {
    console.log(`  Statnett demand ${live.zones._FI.demand}, Fingrid ${f.zones._FI.demand} MW (for ${when(f.t)})`);
    check(Math.abs(f.zones._FI.demand / live.zones._FI.demand - 1) < 0.05, 'the two publishers agree on demand within 5%');
    for (const f2 of ['Nuclear', 'Hydro', 'Wind']) check(Math.abs(f.zones._FI.gen[f2] - live.zones._FI.gen[f2]) < Math.max(200, 0.1 * live.zones._FI.gen[f2]), `they agree on ${f2}`);
    for (const x of live.borders) { const y = f.borders.find(y => y.to === x.to); check(!(Math.abs(x.mw) > 300 && Math.abs(y.mw) > 300 && Math.sign(x.mw) !== Math.sign(y.mw)), `same direction to ${x.to}`); }
  }
}

// the night the clocks went back: Fingrid's local timestamps repeat, and its feeds hold only the first (summer-time) hour
const dst = await run('past: clocks going back, 26 October 2025 00:45 UTC (03:45 summer time in Finland)', Date.parse('2025-10-26T00:45:00Z'));
if (dst) check(dst.t === Date.parse('2025-10-26T00:45:00Z'), 'a repeated local time is read as summer time');

console.log('\n--- a time with no data');
try { await respond(Date.parse('2010-06-01T12:00:00Z')); check(false, 'a time with no data should throw'); }
catch (e) { console.log(`  ${e.code}: ${e.message}`); check(e.code === 502, 'no data gives 502'); }

console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exitCode = failed ? 1 : 0;
