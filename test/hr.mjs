// Checks Croatia's geo file and server figures against ENTSO-E and HOPS's live feed (docs/COUNTRY.md). No web server needed.
//   node test/hr.mjs
import fs from 'node:fs';
import { respond, zagrebTime } from '../server/hr.mjs';

const H = 3600000, QH = 900000;
const FUELS = ['Wind', 'Hydro', 'Gas', 'Nuclear', 'Solar', 'Biomass', 'Oil', 'Coal', 'Storage', 'Other'];
const NEIGHBOURS = ['SI', 'HU', 'RS', 'BA'];
let failures = 0;
const check = (ok, what) => { if (!ok) { failures++; console.log('  FAIL:', what); } };
const sum = o => Object.values(o).reduce((s, v) => s + v, 0);
const stamp = ms => new Date(ms).toISOString().slice(0, 16) + 'Z';

// ---------- geo
const geo = JSON.parse(fs.readFileSync(new URL('../data/geo-hr.json', import.meta.url), 'utf8'));
const [x0, y0, x1, y1] = geo.view;
console.log(`geo-hr.json: ${Object.keys(geo.zones).length} zone, ${geo.units.length} units (${Math.round(geo.units.reduce((s, u) => s + u[6], 0))} MW), ${geo.lines.length} lines, view ${geo.view.join(' ')}`);
console.log('  installed MW:', Object.entries(geo.cap._HR).map(([f, v]) => `${f} ${v}`).join(', '));
check(geo.cc === 'hr' && geo.zones._HR?.d.startsWith('M'), 'zone _HR with an outline');
check(x1 - x0 > 350 && x1 - x0 < 550 && y1 - y0 > 330 && y1 - y0 < 550, 'view is the size of Croatia');
check(new Set(geo.units.map(u => u[0])).size === geo.units.length, 'unit ids are unique');
const rings = geo.zones._HR.d.split('M').filter(Boolean).map(r => r.replace('Z', '').split('L').map(p => p.split(',').map(Number)));
const inside = (x, y) => rings.reduce((odd, r) => r.reduce((o, [ax, ay], i) => { const [bx, by] = r.at(i - 1); return (ay > y) !== (by > y) && x < (bx - ax) * (y - ay) / (by - ay) + ax ? !o : o; }, odd), false);
const near = (x, y, km) => inside(x, y) || rings.some(r => r.some(([a, b]) => Math.hypot(a - x, b - y) < km));
for (const u of geo.units) {
  check(geo.zones[u[3]] && FUELS.includes(u[4]) && u[6] >= 10, `unit ${u[5]}: zone, fuel, 10 MW or more`);
  check(near(u[1], u[2], 8) || /in Bosnia/.test(u[5]), `unit ${u[5]}: position in Croatia`);
}
for (const f of Object.keys(geo.cap._HR)) check(FUELS.includes(f), `capacity fuel ${f}`);
for (const f of FUELS) { const drawn = geo.units.filter(u => u[4] === f).reduce((s, u) => s + u[6], 0); check(drawn <= (geo.cap._HR[f] || 0) * 1.02 + 1, `drawn ${f} (${Math.round(drawn)} MW) within installed (${geo.cap._HR[f]})`); }
for (const cc of NEIGHBOURS) {
  const mine = geo.lines.filter(l => l.to.replace('_', '') === cc);
  check(mine.length && Math.abs(mine.reduce((s, l) => s + l.share, 0) - 1) < 1e-9, `lines to ${cc} with shares adding to 1`);
}

// ---------- clock
check(zagrebTime('2026-12-04 21:49:24', Date.parse('2026-12-04T20:51:00Z')) === Date.parse('2026-12-04T20:49:24Z'), 'winter time is UTC+1');
check(zagrebTime('2026-07-01 12:00:00', Date.parse('2026-07-01T10:01:00Z')) === Date.parse('2026-07-01T10:00:00Z'), 'summer time is UTC+2');
check(zagrebTime('2026-10-25 02:30:00', Date.parse('2026-10-25T00:31:00Z')) === Date.parse('2026-10-25T00:30:00Z'), 'repeated hour, first pass');
check(zagrebTime('2026-10-25 02:30:00', Date.parse('2026-10-25T01:31:00Z')) === Date.parse('2026-10-25T01:30:00Z'), 'repeated hour, second pass');

// ---------- server
async function run(label, t, isLive = t === null) {
  const asked = t ?? Date.now(), start = Date.now();
  let d;
  try { d = await respond(t); } catch (e) { check(false, `${label}: ${e.code} ${e.message}`); return; }
  console.log(`\n${label}: asked ${stamp(asked)}, figures for ${stamp(d.t)} (${Math.round((asked - d.t) / 60000)} min before), took ${Date.now() - start} ms, source ${d.source}`);
  check(d.t % QH === 0 && d.t <= Date.now() && asked - d.t <= 3 * H, 'time within three hours before the one asked');
  for (const [z, q] of Object.entries(d.zones)) {
    console.log(`  ${z}: demand ${q.demand} MW, charge ${q.charge} MW`);
    console.log('    gen:', Object.entries(q.gen).map(([f, v]) => `${f} ${v}`).join(', '));
    check(geo.zones[z], `zone ${z} is in the geo file`);
    check(q.demand > 900 && q.demand < 4500, 'demand is plausible');
    check(sum(q.gen) > 200 && sum(q.gen) < 5500, 'production is plausible');
    for (const [f, v] of Object.entries(q.gen)) check(FUELS.includes(f) && v >= 0, `fuel ${f} = ${v}`);
    const flows = d.borders.filter(b => b.zone === z).reduce((s, b) => s + b.mw, 0);
    const gap = sum(q.gen) - q.charge - q.demand + flows, pc = 100 * gap / q.demand;
    const explained = d.notes.some(n => n.includes('do not balance'));
    console.log(`    balance: gen ${sum(q.gen)} - charge ${q.charge} - demand ${q.demand} + flows ${flows} = ${gap} MW (${pc.toFixed(1)}%)${Math.abs(pc) > 5 ? explained ? ', explained in notes' : '' : ', within 5%'}`);
    check(Math.abs(pc) <= 5 || explained, 'balance within 5% or explained');
  }
  console.log('  borders (+ into Croatia):', d.borders.map(b => `${b.to} ${b.mw} ${b.kind}`).join(', '));
  const total = d.borders.reduce((s, b) => s + b.mw, 0);
  console.log(`  net import ${d.national.netImport} MW, sum of borders ${total} MW`);
  if (isLive) {
    check(Math.abs(total - d.national.netImport) <= Math.max(1, 0.05 * Math.abs(d.national.netImport)), 'borders add up to net import');
    check(NEIGHBOURS.every(c => d.borders.some(b => b.to === c)) && d.borders.length === NEIGHBOURS.length, 'all four borders');
  } else {
    check(d.national.netImport === null && ['SI', 'HU', 'BA'].every(c => d.borders.some(b => b.to === c)), 'past: three borders, no net import (nothing for Serbia)');
  }
  const prices = d.prices._HR || [], now = prices.filter(r => r[0] <= d.t).at(-1);
  console.log(`  day-ahead prices: ${prices.length}${prices.length ? `, ${stamp(prices[0][0])} to ${stamp(prices.at(-1)[0])}; at the figures' time €${now?.[1]}/MWh` : ''}`);
  check(now && d.t - now[0] <= H && prices.every((r, i) => r[0] >= d.t - 50 * H && r[0] <= d.t + 26 * H && (!i || r[0] > prices[i - 1][0])), 'day-ahead prices in the window');
  console.log(`  imbalance prices: ${Object.keys(d.imbalances).length} zones (none expected), metered stations: ${Object.keys(d.units).length} (none published)`);
  for (const n of d.notes) console.log('  note:', n);
  return d;
}

const a = respond(null), b = respond(null);
check(a === b, 'two calls for the same moment share one fetch');
a.catch(() => {}); b.catch(() => {});
const live = await run('Live', null);
if (live) check(Date.now() - live.t < 2 * H, 'live figures are recent');
await run('30 hours ago', Date.now() - 30 * H);
try { await respond(Date.parse('2005-06-01T12:00:00Z')); check(false, 'a time with no data should throw'); }
catch (e) { console.log(`\nA time with no data: ${e.code} ${e.message}`); check(e.code === 502, 'no data gives 502'); }

// which way in works today (information only)
for (const scheme of ['https', 'http']) {
  try {
    const r = await fetch(`${scheme}://hops.hr/Home/PowerExchange`, { headers: { 'User-Agent': 'power-flow map' }, signal: AbortSignal.timeout(12000) });
    console.log(`${scheme}: HTTP ${r.status}, ${(await r.text()).startsWith('{') ? 'data' : 'not data'}`);
  } catch (e) { console.log(`${scheme}: ${e.message}`); }
}

console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll checks passed');
process.exitCode = failures ? 1 : 0;
