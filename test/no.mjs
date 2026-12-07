// Checks data/geo-no.json and server/no.mjs against live data and prints a short report (docs/COUNTRY.md).
//   node test/no.mjs
import fs from 'node:fs';
import { respond, UNITS } from '../server/no.mjs';
import { parsePath } from '../scripts/eu_proj.mjs';

// At the request cap (ENTSOE_PER_MIN) the ENTSO-E client waits on a timer that does not hold node open, and with no web
// server here node would quit mid-test: this one holds it.
const alive = setInterval(() => {}, 1000);
const HOUR = 36e5, ZONES = ['_NO1', '_NO2', '_NO3', '_NO4', '_NO5'];
const FUELS = 'Wind Hydro Gas Nuclear Solar Biomass Oil Coal Storage Other'.split(' ');
let failed = 0;
const check = (ok, what) => { if (!ok) { failed++; console.log('  FAIL', what); } return ok; };
const sum = a => a.reduce((s, v) => s + v, 0);
const when = t => new Date(t).toISOString().slice(0, 16) + 'Z';
const mw = v => String(Math.round(v)).padStart(6);

let byId;
function geoReport() {
  const g = JSON.parse(fs.readFileSync(new URL('../data/geo-no.json', import.meta.url), 'utf8'));
  const count = f => g.units.filter(u => u[4] === f).length;
  check(Object.keys(UNITS).every(n => g.units.filter(u => u[5] === n).length === 1), 'every station named in the unit table is one station on the map');
  byId = new Map(g.units.map(u => [u[0], u]));
  console.log(`geo: ${Object.keys(g.zones).length} zones, ${g.units.length} stations (hydro ${count('Hydro')}, wind ${count('Wind')}, gas ${count('Gas')}), ${g.lines.length} lines`);
  check(ZONES.every(z => g.zones[z]?.d && g.cap[z]), 'five zones with outlines and capacity');
  check(new Set(g.units.map(u => u[0])).size === g.units.length, 'station ids are unique');
  check(g.units.every(u => g.zones[u[3]] && FUELS.includes(u[4]) && u[6] > 0), 'every station has a zone, a known fuel and a capacity');
  check(g.units.every(u => u[1] >= g.view[0] - 5 && u[1] <= g.view[2] + 5 && u[2] >= g.view[1] - 5 && u[2] <= g.view[3] + 5), 'every station lies within the view');
  const inside = (x, y, rings) => rings.reduce((v, r) => { for (let i = 0, j = r.length - 1; i < r.length; j = i++) { const [a, b] = r[i], [c, d] = r[j]; if ((b > y) !== (d > y) && x < (c - a) * (y - b) / (d - b) + a) v = !v; } return v; }, false);
  const rings = Object.fromEntries(ZONES.map(z => [z, parsePath(g.zones[z].d)]));
  const near = (u, rs) => inside(u[1], u[2], rs) || rs.some(r => r.some(([a, b], i) => { const [c, d] = r[(i + 1) % r.length], dx = c - a, dy = d - b,
    k = Math.max(0, Math.min(1, ((u[1] - a) * dx + (u[2] - b) * dy) / (dx * dx + dy * dy || 1))); return Math.hypot(u[1] - a - k * dx, u[2] - b - k * dy) < 20; }));
  const lost = g.units.filter(u => !ZONES.some(z => near(u, rings[z])));
  check(!lost.length, `every station is in or within 20 km of Norway's outlines: ${lost.map(u => u[5]).join(', ')}`);
  // known limit of county-based outlines, reported rather than failed: NVE's zone for a station can differ from the county's
  const across = g.units.filter(u => !inside(u[1], u[2], rings[u[3]]) && ZONES.some(z => inside(u[1], u[2], rings[z])));
  console.log(`  note: ${across.length} stations (${Math.round(sum(across.map(u => u[6])))} MW) have an NVE zone that differs from the county-based outline they are drawn in`);
  for (const z of ZONES) for (const f of ['Hydro', 'Wind']) check(sum(g.units.filter(u => u[3] === z && u[4] === f).map(u => u[6])) <= g.cap[z][f] * 1.02 + 1, `${z} drawn ${f} within installed capacity`);
  for (const l of g.lines) console.log(`  line ${l.zone} – ${l.to.padEnd(3)} share ${l.share}  ${l.label}`);
}

function report(r, isLive = true) {
  console.log(`moment ${when(r.t)}, ${Math.round((Date.now() - r.t) / 60000)} min ago. ${r.source}`);
  const gbNote = r.notes.map(n => /North Sea Link: (\d+) MW (to|from) Great Britain/.exec(n)).find(Boolean);
  check(gbNote, 'a note gives the North Sea Link flow');
  const gbOut = gbNote ? (gbNote[2] === 'to' ? 1 : -1) * +gbNote[1] : 0;
  console.log('zone   demand   gen  | by fuel                              | borders internal  balance (MW, % of demand)');
  for (const z of ZONES) {
    const Z = r.zones[z]; if (!check(Z && Z.demand > 0 && Z.gen, `${z} has demand and gen`)) continue;
    const gen = sum(Object.values(Z.gen)), b = sum(r.borders.filter(x => x.zone === z).map(x => x.mw));
    const i = sum(r.internal.map(([a, c, v]) => (c === z ? v : a === z ? -v : 0)));
    const raw = gen - Z.charge - Z.demand + b + i, gap = raw - (z === '_NO2' ? gbOut : 0), pc = 100 * gap / Z.demand;
    console.log(`${z} ${mw(Z.demand)} ${mw(gen)} | ${Object.entries(Z.gen).map(([f, v]) => `${f} ${v}`).join(', ').padEnd(37)}| ${mw(b)} ${mw(i)}   ${mw(gap)} ${pc.toFixed(1)}%${z === '_NO2' ? ` (before North Sea Link: ${Math.round(raw)})` : ''}${Z.est ? '  est' : ''}`);
    check(Math.abs(pc) <= 5 || r.notes.some(n => n.includes('do not balance') && n.includes(z.slice(1))), `${z} balances within 5%, or the gap is in the notes`);
    check(!Z.est && Object.entries(Z.gen).every(([f, v]) => FUELS.includes(f) && v >= 0), `${z} is measured, not estimated, with known fuels, none negative`);
    check(!Z.t || (Z.t < r.t && r.t - Z.t <= 3 * HOUR), `${z} figures are at most three hours before the flows`);
    if (Z.t) console.log(`       zone figures ${when(Z.t)}, ${Math.round((Date.now() - Z.t) / 60000)} min old`);
  }
  const N = r.national, bs = sum(r.borders.map(x => x.mw));   // net import leaves out North Sea Link, as the borders do (docs/COUNTRY.md)
  console.log(`national: demand ${N.demand}, gen ${JSON.stringify(N.gen)}, net import ${N.netImport}`);
  console.log(`borders: ${r.borders.map(b => `${b.zone}<-${b.to} ${b.mw}`).join(', ')}; GB (not listed) ${-gbOut}`);
  console.log(`internal: ${r.internal.map(([a, b, v]) => `${a}>${b} ${v}`).join(', ')}`);
  check(Math.abs(bs - N.netImport) <= 0.05 * Math.abs(N.netImport) + 5, `borders (${bs}) match net import (${N.netImport}) within 5%`);
  check(r.borders.every(b => b.kind === 'metered' && b.to !== 'GB' && b.to !== 'EN'), 'borders are metered and leave out Great Britain');
  check(r.internal.length === 6, 'six internal flows');
  check(Math.abs(sum(ZONES.map(z => r.zones[z].demand)) - N.demand) <= 5, 'zone demands add up to national demand');
  // a check that is not true by construction: zone output was built from consumption and flows; Statnett publishes production
  const built = sum(ZONES.map(z => sum(Object.values(r.zones[z].gen)))), published = sum(Object.values(N.gen));
  console.log(`zone production adds to ${built} MW; Statnett's published national production is ${published} MW (${(100 * (built / published - 1)).toFixed(1)}%)`);
  check(Math.abs(built / published - 1) <= 0.05, 'zone production matches published national production within 5%');
  const span = a => (a.length ? `${a.length} (${when(a[0][0])} to ${when(a.at(-1)[0])})` : '0');
  for (const z of ZONES) {
    const da = r.prices[z] || [];
    console.log(`day-ahead ${z}: ${span(da)}`);
    check(da.some(p => Math.abs(p[0] - r.t) < HOUR) && da.every(p => p[0] >= r.t - 50 * HOUR && p[0] <= r.t + 26 * HOUR), `${z} day-ahead prices in the window, covering the moment`);
  }
  console.log(`metered stations${r.unitsAt ? ` (${when(r.unitsAt)})` : ''}: ${Object.entries(r.units).map(([id, v]) => `${byId.get(id)?.[5]} ${v}`).join(', ') || 'none'}`);
  check(Object.entries(r.units).every(([id, v]) => byId.has(id) && v >= 0 && v <= 1.25 * byId.get(id)[6] + 20), 'metered stations are on the map and within capacity');
  for (const z of ZONES) {
    const a = r.imbalances[z] || [];
    console.log(`imbalance ${z}: ${span(a)}${a.length ? `, latest long €${a.at(-1)[1]} short €${a.at(-1)[2]}, ${Math.round((r.t - a.at(-1)[0]) / 60000)} min before the moment` : ''}`);
    check(a.length > 0 && r.t - a.at(-1)[0] < 6 * HOUR, `${z} imbalance prices within six hours`);
  }
  for (const n of r.notes) console.log('note:', n);
}

geoReport();

console.log('\n--- live: respond(null)');
try {
  let r = await respond(null);
  for (let i = 0; i < 3 && !ZONES.every(z => r.prices[z]); i++) {
    console.log('a day-ahead price is missing (Energinet limits the call rate, ENTSO-E can be slow): asking again in 65 s');
    await new Promise(done => setTimeout(done, 65000));
    r = await respond(null);
  }
  report(r);
} catch (e) { check(false, `live reply: ${e.message}`); }

for (const [label, hours] of [['now - 30 h', 30], ['now - 7 days', 168]]) {
  console.log(`\n--- past: respond(${label})`);
  try {
    const t = Date.now() - hours * HOUR, start = Date.now();
    let r = await respond(t);
    console.log(`first reply in ${((Date.now() - start) / 1000).toFixed(1)} s`);
    for (let i = 0; i < 2 && !(ZONES.every(z => r.prices[z]) && (hours < 144 || r.unitsAt)); i++) { await new Promise(done => setTimeout(done, 65000)); r = await respond(t); }
    check(r.t <= t && t - r.t <= 3 * HOUR, `a past reply must be for the time asked, got ${when(r.t)}`);
    report(r, false);
    if (hours > 144) check(Object.keys(r.units).length > 20, 'a week-old reply has metered stations');
  } catch (e) { check(false, `${label}: ${e.code} ${e.message}`); }
}
console.log('\n--- a time with no data');
try { await respond(Date.parse('2005-06-01T12:00:00Z')); check(false, 'a time with no data should throw'); }
catch (e) { console.log(`  ${e.code}: ${e.message}`); check(e.code === 502, 'no data gives 502'); }

console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exitCode = failed ? 1 : 0;
clearInterval(alive);
