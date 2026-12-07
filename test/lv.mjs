// Checks Latvia's geo file and server figures against live data (docs/COUNTRY.md). No web server needed.
//   node test/lv.mjs
import fs from 'node:fs';
import { respond, UNITS } from '../server/lv.mjs';

const H = 3600000, QH = 900000;
const FUELS = ['Wind', 'Hydro', 'Gas', 'Nuclear', 'Solar', 'Biomass', 'Oil', 'Coal', 'Storage', 'Other'];
let failures = 0;
const check = (ok, what) => { if (!ok) { failures++; console.log('  FAIL:', what); } };
const sum = o => Object.values(o).reduce((s, v) => s + v, 0);
const stamp = ms => new Date(ms).toISOString().slice(0, 16) + 'Z';

// ---------- geo
const geo = JSON.parse(fs.readFileSync(new URL('../data/geo-lv.json', import.meta.url), 'utf8'));
const [x0, y0, x1, y1] = geo.view;
console.log(`geo-lv.json: ${Object.keys(geo.zones).length} zone, ${geo.units.length} units (${Math.round(geo.units.reduce((s, u) => s + u[6], 0))} MW), ${geo.lines.length} lines, view ${geo.view.join(' ')}`);
console.log('  installed MW:', Object.entries(geo.cap._LV).map(([f, v]) => `${f} ${v}`).join(', '));
check(geo.cc === 'lv' && geo.zones._LV?.d.startsWith('M'), 'zone _LV with an outline');
check(x1 - x0 > 300 && x1 - x0 < 600 && y1 - y0 > 180 && y1 - y0 < 450, 'view is the size of Latvia');
check(new Set(geo.units.map(u => u[0])).size === geo.units.length, 'unit ids are unique');
for (const u of geo.units) {
  check(geo.zones[u[3]] && FUELS.includes(u[4]) && u[6] > 0, `unit ${u[5]}: zone, fuel, capacity`);
  check(u[1] >= x0 && u[1] <= x1 && u[2] >= y0 && u[2] <= y1, `unit ${u[5]}: position inside Latvia's box`);
}
for (const f of Object.keys(geo.cap._LV)) check(FUELS.includes(f), `capacity fuel ${f}`);
for (const f of FUELS) { const drawn = geo.units.filter(u => u[4] === f).reduce((s, u) => s + u[6], 0); check(drawn <= (geo.cap._LV[f] || 0) * 1.02 + 1, `drawn ${f} (${Math.round(drawn)} MW) within installed`); }
for (const to of ['_EE', '_LT', 'RU']) {
  const same = geo.lines.filter(l => l.to === to);
  check(same.length && Math.abs(same.reduce((s, l) => s + l.share, 0) - 1) < 1e-9, `lines to ${to}, shares adding to 1`);
}

check(Object.keys(UNITS).every(n => geo.units.some(u => u[5] === n)), 'every station named in the unit table is on the map');

// ---------- server
function show(label, asked, d, ms, isLive) {
  const z = d.zones._LV;
  console.log(`\n${label}: asked ${stamp(asked)}, figures from ${stamp(d.t)} (${Math.round((asked - d.t) / 60000)} min before), took ${ms} ms`);
  console.log('  source:', d.source);
  check(d.t % QH === 0 && d.t <= asked && asked - d.t <= 3 * H + QH, 'time within three hours before the one asked');
  check(d.source.startsWith('AST;') && !d.source.includes('Statnett'), 'figures are credited to AST');
  console.log(`  _LV: demand ${z.demand} MW, charge ${z.charge} MW`);
  console.log('    gen:', Object.entries(z.gen).map(([f, v]) => `${f} ${v}`).join(', '), `(total ${sum(z.gen)})`);
  check(z.demand > 200 && z.demand < 2000, 'demand is plausible');
  check(sum(z.gen) > 50 && sum(z.gen) < 3500, 'generation is plausible');
  for (const [f, v] of Object.entries(z.gen)) check(FUELS.includes(f) && v >= 0, `fuel ${f} = ${v}`);
  const flows = d.borders.filter(b => b.zone === '_LV').reduce((s, b) => s + b.mw, 0);
  const gap = sum(z.gen) - z.charge - z.demand + flows, pc = 100 * gap / z.demand;
  const explained = d.notes.some(n => n.includes('do not balance'));
  console.log(`    balance: gen ${sum(z.gen)} - charge ${z.charge} - demand ${z.demand} + flows ${flows} = ${gap} MW (${pc.toFixed(1)}%)${Math.abs(pc) <= 5 ? ', within 5%' : explained ? ', explained in notes' : ''}`);
  check(Math.abs(pc) <= 5 || explained, 'balance within 5% or explained');
  if (isLive) {
    console.log('  borders (+ into Latvia):', d.borders.map(b => `${b.to} ${b.mw} ${b.kind}`).join(', '));
    console.log(`  net import ${d.national.netImport} MW, sum of borders ${flows} MW`);
    check(Math.abs(flows - d.national.netImport) <= Math.max(1, 0.05 * Math.abs(d.national.netImport)), 'borders add up to net import');
    check(['_EE', '_LT'].every(c => d.borders.some(b => b.to === c)), 'borders to Estonia and Lithuania');
    check(Math.abs(pc) <= 5, 'live balance within 5%');
  } else {
    // AST has no past flow per border, so the past is balanced with its net exchange instead
    const net = sum(z.gen) - z.charge - z.demand + d.national.netImport;
    console.log(`  borders: none published for the past. AST net import ${d.national.netImport} MW; gen - demand + net import = ${net} MW (${(100 * net / z.demand).toFixed(1)}%)`);
    check(d.borders.length === 0, 'no borders for a past time');
    check(Number.isFinite(d.national.netImport) && Math.abs(net) <= 0.05 * z.demand, 'balance with net import within 5%');
  }
  for (const [name, rows, ahead] of [['day-ahead prices', d.prices._LV, 26 * H], ['imbalance prices', d.imbalances._LV, 0]]) {
    if (!rows) { check(false, `${name} present`); continue; }
    const now = rows.filter(r => r[0] <= d.t).at(-1);
    console.log(`  ${name}: ${rows.length}, ${stamp(rows[0][0])} to ${stamp(rows.at(-1)[0])}; latest at the figures' time €${now?.[1]}/MWh (${stamp(now?.[0] ?? 0)})`);
    check(rows.every((r, i) => r[0] >= d.t - 50 * H && r[0] <= d.t + ahead && (!i || r[0] > rows[i - 1][0])), `${name} in order and in the window`);
    check(now && d.t - now[0] <= 3 * H, `${name} reach within three hours of the figures' time`);
  }
  const byId = new Map(geo.units.map(u => [u[0], u]));
  console.log(`  metered stations${d.unitsAt ? ` (${stamp(d.unitsAt)})` : ''}: ${Object.entries(d.units).map(([id, v]) => `${byId.get(id)?.[5]} ${v}`).join(', ') || 'none'}`);
  check(Object.entries(d.units).every(([id, v]) => byId.has(id) && v >= 0 && v <= 1.25 * byId.get(id)[6] + 20), 'metered stations are on the map and within capacity');
  check(!d.unitsAt || (d.unitsAt <= d.t && d.t - d.unitsAt < 2 * H), 'station figures are for the time of the reply');
  for (const n of d.notes) console.log('  note:', n);
}

async function run(label, t, isLive = t === null) {
  const asked = t ?? Date.now(), start = Date.now();
  try { const d = await respond(t); show(label, t ?? Date.now(), d, Date.now() - start, isLive); return d; }
  catch (e) { check(false, `${label} (${stamp(asked)}): ${e.code} ${e.message}`); }
}

const a = respond(null), b = respond(null);
check(a === b, 'two calls for the same moment share one fetch');
a.catch(() => {}); b.catch(() => {});
const live = await run('Live', null);
if (live) check(Date.now() - live.t < H, 'live figures are recent');
await run('Now, asked by time', Date.now(), true);
const t30 = Date.now() - 30 * H, c = respond(t30), c2 = respond(t30);
check(c === c2, 'two calls for the same past moment share one fetch');
c.catch(() => {}); c2.catch(() => {});
await run('30 hours ago', t30);
const week = await run('A week ago', Date.now() - 7 * 24 * H);
if (week) check(Object.keys(week.units).length > 0, 'a week-old reply has metered stations');
await run('Recent past, 90 minutes ago', Date.now() - 1.5 * H);
// before AST's series, and in the future: nothing to give
for (const [label, t] of [['January 1990', Date.parse('1990-01-01T12:00:00Z')], ['Two days ahead', Date.now() + 48 * H]]) {
  try { await respond(t); check(false, `${label} should throw`); }
  catch (e) { console.log(`\n${label}: ${e.code} ${e.message}`); check(e.code === 502, `${label} gives 502`); }
}

console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll checks passed');
process.exitCode = failures ? 1 : 0;
