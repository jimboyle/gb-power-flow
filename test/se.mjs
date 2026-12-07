// Checks data/geo-se.json and server/se.mjs against live data and prints a short report (docs/COUNTRY.md).
//   node test/se.mjs
import fs from 'node:fs';
import { respond, UNITS } from '../server/se.mjs';
import { parsePath, area } from '../scripts/eu_proj.mjs';

// At the request cap (ENTSOE_PER_MIN) the ENTSO-E client waits on a timer that does not hold node open, and with no web
// server here node would quit mid-test: this one holds it.
const alive = setInterval(() => {}, 1000);
const HOUR = 36e5, ZONES = ['_SE1', '_SE2', '_SE3', '_SE4'];
const FUELS = 'Wind Hydro Gas Nuclear Solar Biomass Oil Coal Storage Other'.split(' ');
let failed = 0;
const check = (ok, what) => { if (!ok) { failed++; console.log('  FAIL', what); } return ok; };
const sum = a => a.reduce((s, v) => s + v, 0);
const when = t => new Date(t).toISOString().slice(0, 16) + 'Z';
const mw = v => String(Math.round(v)).padStart(6);

const g = JSON.parse(fs.readFileSync(new URL('../data/geo-se.json', import.meta.url), 'utf8'));
function geoReport() {
  const count = f => g.units.filter(u => u[4] === f).length;
  console.log(`geo: ${Object.keys(g.zones).length} zones, ${g.units.length} stations (hydro ${count('Hydro')}, wind ${count('Wind')}, nuclear ${count('Nuclear')}), ${g.lines.length} lines`);
  if (!check(ZONES.every(z => g.zones[z]?.d && g.cap[z]), 'four zones with outlines and capacity')) return;
  const rings = Object.fromEntries(ZONES.map(z => [z, parsePath(g.zones[z].d)]));
  const inside = (x, y, rs) => rs.reduce((v, r) => { for (let i = 0, j = r.length - 1; i < r.length; j = i++) { const [a, b] = r[i], [c, d] = r[j]; if ((b > y) !== (d > y) && x < (c - a) * (y - b) / (d - b) + a) v = !v; } return v; }, false);
  const km2 = ZONES.map(z => sum(rings[z].map(area)) / 1000);
  console.log(`  area, thousand km²: ${ZONES.map((z, i) => `${z.slice(1)} ${Math.round(km2[i])}`).join(', ')}; total ${Math.round(sum(km2))} (Sweden with its lakes: about 450)`);
  check(Math.abs(sum(km2) - 450) < 15, 'zones add up to the area of Sweden');
  check(ZONES.every(z => inside(g.zones[z].cx, g.zones[z].cy, rings[z])), 'every label point is inside its zone');
  check(new Set(g.units.map(u => u[0])).size === g.units.length, 'station ids are unique');
  check(g.units.every(u => g.zones[u[3]] && FUELS.includes(u[4]) && u[6] > 0), 'every station has a zone, a known fuel and a capacity');
  const near = (u, rs) => inside(u[1], u[2], rs) || rs.some(r => r.some(([a, b], i) => { const [c, d] = r[(i + 1) % r.length], dx = c - a, dy = d - b,
    k = Math.max(0, Math.min(1, ((u[1] - a) * dx + (u[2] - b) * dy) / (dx * dx + dy * dy || 1))); return Math.hypot(u[1] - a - k * dx, u[2] - b - k * dy) < 15; }));
  const lost = g.units.filter(u => u[7] == null && !near(u, rings[u[3]]));
  check(!lost.length, `every onshore station is in or within 15 km of its zone's outline: ${lost.map(u => u[5]).join(', ')}`);
  check(g.units.filter(u => u[4] === 'Nuclear').every(u => u[3] === '_SE3'), 'all nuclear is in SE3');
  for (const z of ZONES) {
    for (const f in g.cap[z]) check(sum(g.units.filter(u => u[3] === z && u[4] === f).map(u => u[6])) <= g.cap[z][f] + 1, `${z} drawn ${f} within installed capacity`);
    console.log(`  ${z}: capacity ${Object.entries(g.cap[z]).map(([f, v]) => `${f} ${Math.round(v)}`).join(', ')} MW`);
  }
  for (const l of g.lines) console.log(`  line ${l.zone} – ${l.to.padEnd(4)} share ${l.share}  ${l.label}`);
}

function report(r) {
  console.log(`moment ${when(r.t)}, ${Math.round((Date.now() - r.t) / 60000)} min ago. ${r.source}`);
  const balanceNotes = r.notes.filter(n => /balance/i.test(n)).join(' ');
  console.log('zone   demand    gen  | by fuel                                             | borders internal  balance (MW, % of demand)');
  for (const z of ZONES) {
    const Z = r.zones[z]; if (!check(Z && Z.demand > 0 && Z.gen, `${z} has demand and gen`)) continue;
    const gen = sum(Object.values(Z.gen)), b = sum(r.borders.filter(x => x.zone === z).map(x => x.mw));
    const i = sum(r.internal.map(([a, c, v]) => (c === z ? v : a === z ? -v : 0)));
    const gap = gen - Z.charge - Z.demand + b + i, pc = 100 * gap / Z.demand;
    console.log(`${z} ${mw(Z.demand)} ${mw(gen)}  | ${Object.entries(Z.gen).map(([f, v]) => `${f} ${v}`).join(', ').padEnd(52)}| ${mw(b)} ${mw(i)}   ${mw(gap)} ${pc.toFixed(1)}%${Z.est ? '  est' : ''}${Z.t ? `  (zone figures ${when(Z.t)}, ${Math.round((Date.now() - Z.t) / 60000)} min old)` : ''}`);
    check(!Z.t || (Z.t < r.t && r.t - Z.t <= 3 * HOUR), `${z} figures are at most three hours before the flows`);
    check(!Z.est || r.notes.some(n => n.startsWith('ENTSO-E has no usable') || n.startsWith('ENTSO-E did not answer')), `${z} is estimated only as the fallback, and a note says so`);
    check(Math.abs(pc) <= 5 || balanceNotes.includes(z.slice(1)), `${z} balances within 5% or the gap is in the notes`);
    check(Object.entries(Z.gen).every(([f, v]) => FUELS.includes(f) && v >= 0), `${z} has known fuels, none negative`);
    for (const f of ['Hydro', 'Wind', 'Nuclear']) check((Z.gen[f] || 0) <= 1.05 * (g.cap[z][f] || 0) + 1, `${z} ${f} ${Z.gen[f]} MW within installed capacity ${g.cap[z][f] || 0}`);
  }
  const N = r.national, bs = sum(r.borders.map(x => x.mw));
  console.log(`national: demand ${N.demand}, gen ${JSON.stringify(N.gen)}, net import ${N.netImport}`);
  console.log(`borders (into Sweden): ${r.borders.map(b => `${b.zone}<-${b.to} ${b.mw}`).join(', ')}`);
  console.log(`internal: ${r.internal.map(([a, b, v]) => `${a}>${b} ${v}`).join(', ')}`);
  check(Math.abs(bs - N.netImport) <= 0.05 * Math.abs(N.netImport) + 5, `borders (${bs}) match net import (${N.netImport}) within 5%`);
  check(r.borders.every(b => b.kind === 'metered' && b.to !== 'GB'), 'borders are metered');
  check(r.internal.length === 3, 'three internal flows');
  check(Math.abs(sum(ZONES.map(z => r.zones[z].demand)) - N.demand) <= 5, 'zone demands add up to national demand');
  const built = sum(ZONES.map(z => sum(Object.values(r.zones[z].gen)))), published = sum(Object.values(N.gen));
  const off = 100 * (built / published - 1), supply = published + N.netImport - N.demand;
  console.log(`zone production adds to ${built} MW; national production ${published} MW (${off.toFixed(1)}%). National production + net import − demand: ${Math.round(supply)} MW`);
  check(Math.abs(off) <= 5 || balanceNotes, 'zone production matches national production within 5%, or a note says why');
  const span = a => (a.length ? `${a.length} (${when(a[0][0])} to ${when(a.at(-1)[0])})` : '0');
  for (const z of ZONES) {
    const a = r.prices[z] || [];
    console.log(`day-ahead ${z}: ${span(a)}`);
    check(a.some(p => Math.abs(p[0] - r.t) < HOUR), `${z} day-ahead price covering the moment`);
    check(a.every(p => p[0] >= r.t - 50 * HOUR && p[0] <= r.t + 26 * HOUR), `${z} day-ahead prices in the window`);
  }
  const byId = new Map(g.units.map(u => [u[0], u]));
  console.log(`metered stations${r.unitsAt ? ` (${when(r.unitsAt)})` : ''}: ${Object.entries(r.units).map(([id, v]) => `${byId.get(id)?.[5]} ${v}`).join(', ') || 'none'}`);
  check(Object.entries(r.units).every(([id, v]) => byId.has(id) && v >= 0 && v <= 1.25 * byId.get(id)[6] + 20), 'metered stations are on the map and within capacity');
  for (const z of ZONES) {
    const a = r.imbalances[z] || [];
    console.log(`imbalance ${z}: ${span(a)}`);
    check(a.some(p => Math.abs(p[0] - r.t) < 6 * HOUR), `${z} imbalance prices within six hours of the moment`);
  }
  for (const n of r.notes) console.log('note:', n);
}

geoReport();
check(Object.keys(UNITS).every(n => g.units.some(u => u[5] === n)), 'every station named in the unit table is on the map');

// Statnett sends four of Sweden's cables with the sign reversed, and server/se.mjs turns them round. Energinet meters the
// two Danish ones too: both must tell the same story, or Statnett has changed its feed.
async function againstDenmark(r) {
  try {
    const dk = await (await import('../server/dk.mjs')).respond(null);
    for (const z of ['_DK1', '_DK2']) {
      const ours = r.borders.find(b => b.to === z).mw, theirs = -dk.borders.find(b => b.zone === z && b.to === 'SE').mw;
      console.log(`${z} border, MW into Sweden: Statnett (sign corrected) ${ours}, Energinet ${Math.round(theirs)} at ${when(dk.t)}`);
      check(Math.abs(ours - theirs) <= Math.max(300, 0.4 * Math.abs(theirs)), `${z} flow agrees with Energinet`);
    }
  } catch (e) { console.log(`  note: Energinet not reachable, Danish flows not cross-checked: ${e.message}`); }
}

async function run(label, t, mayBeMissing) {
  console.log(`\n--- ${label}`);
  try {
    const start = Date.now();
    let r = await respond(t);
    console.log(`first reply in ${((Date.now() - start) / 1000).toFixed(1)} s`);
    check(Date.now() - start < 30000, 'first reply within 30 s');
    const old = t != null && Date.now() - t > 144 * HOUR;   // old enough for station output
    for (let i = 0; i < 3 && !(ZONES.every(z => r.prices[z]) && (!old || r.unitsAt)); i++) {
      console.log('a day-ahead price or the station output is missing (Energinet limits the call rate, ENTSO-E can be slow): asking again in 65 s');
      await new Promise(done => setTimeout(done, 65000));
      r = await respond(t);
    }
    if (t != null) check(r.t <= t && t - r.t <= 3 * HOUR, `the reply is for the time asked, got ${when(r.t)}`);
    report(r);
    if (t == null) check(ZONES.every(z => !r.zones[z].est), 'live zone figures are measured, not estimated');
    if (t != null && Date.now() - t > 144 * HOUR) check(Object.keys(r.units).length > 5, 'a week-old reply has metered stations');
    if (t == null) await againstDenmark(r);
  } catch (e) {
    console.log(`  ${e.code || ''}: ${e.message}`);
    check(mayBeMissing && e.code === 502, `${label} failed`);
  }
}
await run('live: respond(null)', null);
await run('past: respond(now - 30 h)', Date.now() - 30 * HOUR, true);   // may be too recent for eSett: 502 is then right
await run('past: respond(now - 7 days)', Date.now() - 168 * HOUR);

console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exitCode = failed ? 1 : 0;
clearInterval(alive);
