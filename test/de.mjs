// Checks Germany's geo file and server figures against SMARD's live data (docs/COUNTRY.md). No web server needed.
//   ENTSOE_PER_MIN=40 node test/de.mjs
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { respond } from '../server/de.mjs';

const H = 3600000, QH = 900000, DAY = 864e5;
const FUELS = ['Wind', 'Hydro', 'Gas', 'Nuclear', 'Solar', 'Biomass', 'Oil', 'Coal', 'Storage', 'Other'];
const ZONES = ['_DE50H', '_DEAMP', '_DETEN', '_DETBW'];
const NEIGHBOURS = ['FR', 'BE', 'NL', 'LU', 'DK', 'NO', 'SE', 'PL', 'CZ', 'AT', 'CH'];
const country = to => to.replace(/^_/, '').slice(0, 2);   // "_FR44" -> FR, "_DK1" -> DK
let failures = 0;
const check = (ok, what) => { if (!ok) { failures++; console.log('  FAIL:', what); } };
const sum = a => a.reduce((s, v) => s + v, 0);
const stamp = ms => new Date(ms).toISOString().slice(0, 16) + 'Z';

// ---------- geo
const geo = JSON.parse(fs.readFileSync(new URL('../data/geo-de.json', import.meta.url), 'utf8'));
const { parsePath } = await import('../scripts/eu_proj.mjs');
const inRing = (x, y, r) => { let v = false; for (let i = 0, j = r.length - 1; i < r.length; j = i++) { const [a, b] = r[i], [c, d] = r[j]; if ((b > y) !== (d > y) && x < (c - a) * (y - b) / (d - b) + a) v = !v; } return v; };
const [x0, y0, x1, y1] = geo.view;
const offshore = geo.units.filter(u => u.length === 10);
console.log(`geo-de.json: ${Object.keys(geo.zones).length} zones, ${geo.units.length} units (${Math.round(sum(geo.units.map(u => u[6])))} MW, of them ${offshore.length} offshore wind farms ${Math.round(sum(offshore.map(u => u[6])))} MW), ${geo.lines.length} lines, view ${geo.view.join(' ')}`);
check(geo.cc === 'de' && ZONES.every(z => geo.zones[z]?.d.startsWith('M')), 'four zones with outlines');
check(x1 - x0 > 500 && x1 - x0 < 800 && y1 - y0 > 750 && y1 - y0 < 950, 'view is the size of Germany');
for (const z of ZONES) {
  const q = geo.zones[z];
  check(parsePath(q.d).reduce((v, r) => v !== inRing(q.cx, q.cy, r), false), `${z} label point inside its outline`);
  console.log(`  ${z} ${q.name}: ${geo.units.filter(u => u[3] === z).length} units; installed MW ${Object.entries(geo.cap[z]).map(([f, v]) => `${f} ${v}`).join(', ')}`);
  for (const f of Object.keys(geo.cap[z])) check(FUELS.includes(f), `capacity fuel ${f}`);
}
check(new Set(geo.units.map(u => u[0])).size === geo.units.length, 'unit ids are unique');
for (const u of geo.units) {
  const sea = u.length === 10, [x, y] = sea ? [u[7], u[8]] : [u[1], u[2]];
  check(geo.zones[u[3]] && FUELS.includes(u[4]) && (u[6] >= 100 || sea), `unit ${u[5]}: zone, fuel, size`);
  check(x >= x0 && x <= x1 && y >= y0 && y <= y1, `unit ${u[5]}: ${sea ? 'landing point' : 'position'} inside Germany's box`);
  if (sea) check(u[2] < u[8] && Math.hypot(u[1] - u[7], u[2] - u[8]) < 220, `unit ${u[5]}: array north of its landing, within 220 km`);
}
check(offshore.length >= 30 && sum(offshore.map(u => u[6])) > 8000, 'offshore wind farms present');
for (const l of geo.links) check(geo.zones[l[0]] && geo.zones[l[1]], 'link between own zones');
for (const to of NEIGHBOURS) {
  const mine = geo.lines.filter(l => country(l.to) === to);
  check(mine.length > 0, `a line to ${to}`);
  check(Math.abs(sum(mine.map(l => l.share)) - 1) < 1e-9, `shares to ${to} add to 1`);
}

// ---------- server
async function run(label, t) {
  const asked = t ?? Date.now(), start = Date.now();
  let d;
  try { d = await respond(t); } catch (e) { check(false, `${label}: ${e.code} ${e.message}`); return; }
  const took = Date.now() - start, lag = (asked - d.t) / 60000;
  console.log(`\n${label}: asked ${stamp(asked)}, figures for ${stamp(d.t)} (lag ${Math.round(lag)} min), took ${took} ms, source ${d.source}`);
  check(took < 30000, 'reply within 30 s');
  check(d.t % QH === 0 && d.t <= asked && asked - d.t <= 3 * H + QH, 'time within three hours before the one asked');
  let total = 0;
  for (const z of ZONES) {
    const q = d.zones[z];
    check(q && q.demand > 1000 && q.demand < 45000, `${z} demand is plausible`);
    check(q?.gen && sum(Object.values(q.gen)) > 500, `${z} generation by fuel present`);
    if (!q?.gen) continue;
    console.log(`  ${z}: demand ${q.demand} MW, pumping ${q.charge} MW`);
    console.log('    gen:', Object.entries(q.gen).map(([f, v]) => `${f} ${v}`).join(', '));
    for (const [f, v] of Object.entries(q.gen)) { check(FUELS.includes(f) && v >= 0, `fuel ${f} = ${v}`); check(geo.cap[z][f] > 0 || v === 0, `${z} has capacity for ${f}`); }
    const flows = sum(d.borders.filter(b => b.zone === z).map(b => b.mw)), gen = sum(Object.values(q.gen)), gap = gen - q.charge - q.demand + flows, pc = 100 * gap / q.demand;
    total += gap;
    const explained = d.notes.some(n => /no flows between the four control areas/.test(n) && n.includes(String(Math.abs(Math.round(gap)))));
    console.log(`    balance: gen ${gen} - pumping ${q.charge} - demand ${q.demand} + borders ${flows} = ${gap} MW (${pc.toFixed(1)}%)${Math.abs(pc) <= 5 ? ', within 5%' : explained ? ', internal flows unpublished: explained in notes' : ''}`);
    check(Math.abs(pc) <= 5 || explained, `${z} balance within 5% or explained`);
  }
  const pc = 100 * total / d.national.demand;
  console.log(`  Germany: demand ${d.national.demand} MW, balance ${total} MW (${pc.toFixed(1)}%)`);
  check(Math.abs(pc) <= 5 || d.notes.some(n => /do not balance either/.test(n)), 'national balance within 5% or explained');
  check(Math.abs(pc) <= 20, 'national balance not wildly off (a sign or unit error)');
  console.log('  borders (+ into Germany):', d.borders.map(b => `${b.zone.slice(3)}←${b.to.replace('_', '')} ${b.mw}`).join(', '));
  const across = sum(d.borders.map(b => b.mw));
  console.log(`  net import ${d.national.netImport} MW, sum of borders ${across} MW`);
  check(Math.abs(across - d.national.netImport) <= Math.max(1, 0.05 * Math.abs(d.national.netImport)), 'borders add up to net import');
  check(NEIGHBOURS.every(c => d.borders.some(b => country(b.to) === c)) && d.borders.every(b => b.kind === 'metered'), 'all eleven neighbouring countries, metered');
  for (const b of d.borders) check(geo.lines.some(l => l.zone === b.zone && country(l.to) === country(b.to)), `a line for the flow ${b.zone} - ${b.to}`);
  for (const [name, set] of [['day-ahead prices', d.prices], ['imbalance prices', d.imbalances]]) {
    const rows = set._DEAMP;
    if (!rows) { check(false, `${name} present`); continue; }
    const now = rows.filter(r => r[0] <= d.t).at(-1);
    console.log(`  ${name}: ${rows.length}, ${stamp(rows[0][0])} to ${stamp(rows.at(-1)[0])}; at the figures' time €${now?.[1]}/MWh`);
    check(ZONES.every(z => set[z]) && rows.every((r, i) => r[0] >= d.t - 50 * H && r[0] <= d.t + 26 * H && (!i || r[0] > rows[i - 1][0])), `${name} in order and in the window`);
    check(now && d.t - now[0] <= H, `${name} reach the figures' time`);
  }
  const ids = Object.keys(d.units);
  console.log(`  metered stations: ${ids.length}${ids.length ? `, ${Math.round(sum(ids.map(i => Math.max(0, d.units[i]))))} MW, at ${stamp(d.unitsAt)}` : ''}`);
  for (const id of ids) { const u = geo.units.find(u => u[0] === id); check(u && Math.abs(d.units[id]) <= u[6] * 1.3 + 20, `metered ${u?.[5] ?? id}: ${d.units[id]} MW against ${u?.[6]} MW`); }
  for (const n of d.notes) console.log('  note:', n);
  return d;
}

const a = respond(null), b = respond(null);
check(a === b, 'two calls for the same moment share one fetch');
a.catch(() => {}); b.catch(() => {});
const live = await run('Live', null);
if (live) check(Date.now() - live.t < 3 * H, 'live figures are recent');
await run('30 hours ago', Date.now() - 30 * H);
const old = await run('7 days ago (metered output per block is out by then)', Date.now() - 7 * DAY);
if (old) check(Object.keys(old.units).length > 50, 'metered blocks for a week-old time');
try { await respond(Date.parse('2010-06-01T12:00:00Z')); check(false, 'a time with no data should throw'); }
catch (e) { console.log(`\nA time with no data: ${e.code} ${e.message}`); check(e.code === 502, 'no data gives 502'); }

console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll checks passed');
process.exitCode = failures ? 1 : 0;
