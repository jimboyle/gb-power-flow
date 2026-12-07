// Checks Greece's geo file and server figures against IPTO's files and ENTSO-E (docs/COUNTRY.md). No web server needed.
//   node test/gr.mjs
import fs from 'node:fs';
import { respond, iptoFile, readXls, athensMidnight } from '../server/gr.mjs';

const H = 3600000;
const FUELS = ['Wind', 'Hydro', 'Gas', 'Nuclear', 'Solar', 'Biomass', 'Oil', 'Coal', 'Storage', 'Other'];
const NEIGHBOURS = ['AL', 'MK', 'BG', 'TR', 'IT'];
let failures = 0;
const check = (ok, what) => { if (!ok) { failures++; console.log('  FAIL:', what); } };
const sum = o => Object.values(o).reduce((s, v) => s + v, 0);
const stamp = ms => new Date(ms).toISOString().slice(0, 16) + 'Z';
const athensDay = ms => new Date(ms).toLocaleDateString('sv-SE', { timeZone: 'Europe/Athens' });

// ---------- geo
const geo = JSON.parse(fs.readFileSync(new URL('../data/geo-gr.json', import.meta.url), 'utf8'));
const [x0, y0, x1, y1] = geo.view;
const islands = Object.values(geo.zones).filter(z => z.island).length;
console.log(`geo-gr.json: ${Object.keys(geo.zones).length} zones (${islands} islands without data), ${geo.units.length} units (${Math.round(geo.units.reduce((s, u) => s + u[6], 0))} MW), ${geo.lines.length} lines, view ${geo.view.join(' ')}`);
console.log('  drawn capacity, MW:', Object.entries(geo.cap._GR).map(([f, v]) => `${f} ${v}`).join(', '));
check(geo.cc === 'gr' && geo.zones._GR?.d.startsWith('M') && !geo.zones._GR.island && islands === 3, 'zone _GR with an outline, and three island zones');
check(x1 - x0 > 600 && x1 - x0 < 1100 && y1 - y0 > 600 && y1 - y0 < 1000, 'view is the size of Greece');
check(new Set(geo.units.map(u => u[0])).size === geo.units.length, 'unit ids are unique');
for (const u of geo.units) {
  check(u[3] === '_GR' && FUELS.includes(u[4]) && u[6] > 0, `unit ${u[5]}: zone, fuel, capacity`);
  check(u[1] >= x0 && u[1] <= x1 && u[2] >= y0 && u[2] <= y1, `unit ${u[5]}: position inside Greece's box`);
}
check(Object.values(geo.ipto).every(id => geo.units.some(u => u[0] === id)), 'every IPTO name points at a drawn station');
for (const to of NEIGHBOURS) check(Math.abs(geo.lines.filter(l => l.to === to).reduce((s, l) => s + l.share, 0) - 1) < 1e-9, `lines to ${to}, shares adding to 1`);

// ---------- server
async function run(label, t, live) {
  const start = Date.now();
  let d;
  try {
    d = await respond(live ? null : t);
    // a slow ENTSO-E: the first reply leaves out what was late, and the next one has it
    for (let i = 0; live && i < 2 && (d.national.netImport === null || !d.prices._GR); i++) {
      console.log('  first reply lacks late items; asking again');
      await new Promise(r => setTimeout(r, 20000));
      d = await respond(null);
    }
  } catch (e) { check(false, `${label}: ${e.code} ${e.message}`); return; }
  const lag = (t - d.t) / 60000;
  console.log(`\n${label}: asked ${stamp(t)}, figures for ${stamp(d.t)} (${Math.round(lag)} min before), took ${Date.now() - start} ms, source ${d.source}`);
  check(d.t % (H / 4) === 0 && d.t <= t && t - d.t <= 4 * H, 'time within three hours before the one asked');
  for (const [z, q] of Object.entries(d.zones)) {
    console.log(`  ${z}: demand ${q.demand} MW, charge ${q.charge} MW`);
    console.log('    gen:', Object.entries(q.gen).map(([f, v]) => `${f} ${v}`).join(', '));
    check(geo.zones[z], `zone ${z} is in the geo file`);
    check(q.demand > 2000 && q.demand < 12000, 'demand is plausible');
    check(sum(q.gen) > 1000, 'generation by fuel present');
    for (const [f, v] of Object.entries(q.gen)) check(FUELS.includes(f) && v >= 0, `fuel ${f} = ${v}`);
    const flows = d.borders.filter(b => b.zone === z).reduce((s, b) => s + b.mw, 0);
    const gap = sum(q.gen) - q.charge - q.demand + flows, pc = 100 * gap / q.demand;
    const explained = d.notes.some(n => n.includes('do not balance'));
    console.log(`    balance: gen ${sum(q.gen)} - charge ${q.charge} - demand ${q.demand} + flows ${flows} = ${gap} MW (${pc.toFixed(1)}%)${Math.abs(pc) > 5 ? explained ? ', explained in notes' : '' : ', within 5%'}`);
    check(Math.abs(pc) <= 5 || explained, 'balance within 5% or explained');
  }
  console.log('  borders (+ into Greece):', d.borders.map(b => `${b.to} ${b.mw} ${b.kind}`).join(', '));
  const total = d.borders.reduce((s, b) => s + b.mw, 0);
  console.log(`  net import ${d.national.netImport} MW, sum of borders ${total} MW`);
  check(Math.abs(total - d.national.netImport) <= Math.max(1, 0.05 * Math.abs(d.national.netImport)), 'borders add up to net import');
  check(NEIGHBOURS.every(c => d.borders.some(b => b.to === c)), 'all five borders');
  console.log('  stations metered:', Object.keys(d.units).length, '-', Object.entries(d.units).filter(u => u[1] > 0).map(([id, mw]) => `${geo.units.find(u => u[0] === id)?.[5]} ${mw}`).join(', '));
  for (const [id, mw] of Object.entries(d.units)) { const u = geo.units.find(x => x[0] === id); check(u && mw >= 0 && mw <= u[6] * 1.25 + 10, `station ${u?.[5] ?? id}: ${mw} MW against capacity ${u?.[6]}`); }
  const rows = d.prices._GR || [], now = rows.filter(r => r[0] <= d.t).at(-1);
  console.log(`  day-ahead prices: ${rows.length}; at the figures' time €${now?.[1]}/MWh`);
  check(rows.length > 40 && now && d.t - now[0] < H && rows.every((r, i) => r[0] >= d.t - 50 * H && r[0] <= d.t + 26 * H && (!i || r[0] > rows[i - 1][0])), 'prices in order, in the window and reaching the time shown');
  for (const n of d.notes) console.log('  note:', n);
  return d;
}

// live: IPTO has no file for today, so the figures come from ENTSO-E
const a = respond(null), b = respond(null);
check(a === b, 'two calls for the same moment share one fetch');
a.catch(() => {}); b.catch(() => {});
const live = await run('Live', Date.now(), true);
if (live) check(Date.now() - live.t < 3 * H && live.source.includes('ENTSO-E'), 'live figures are recent, from ENTSO-E');

const asked = Date.now() - 30 * H, past = await run('30 hours ago', asked);

// the same hour in IPTO's two summary files, which the server does not use
if (past) {
  const day = athensDay(past.t), i = Math.round((past.t - athensMidnight(day)) / H);
  const hourRows = async category => {
    const buf = await iptoFile(category, day);
    if (!buf) throw new Error(`no ${category} file for ${day}`);
    const rows = readXls(buf)[0].rows, out = {};
    let title = '';
    for (const r of rows) { if (!r) continue; if (typeof r[1] === 'string' && /\(MWh\)/.test(r[1])) title = r[1].trim(); else if (/^\d\d-\d\d-\d{4}$/.test(r[0])) out[title] = r[1 + i]; }
    return out;
  };
  try {
    console.log(`\nCross-check, ${day} hour ${i + 1}:`);
    const flows = await hourRows('RealTimeSCADAImportsExports');
    for (const [name, to] of [['ALBANIA', 'AL'], ['FYROM', 'MK'], ['BULGARIA', 'BG'], ['TURKEY', 'TR'], ['ITALY', 'IT']]) {
      const theirs = flows[`${name} REALTIME NET (MWh)`], ours = past.borders.find(x => x.to === to).mw;
      console.log(`  ${to}: server ${ours}, imports-exports file ${theirs}`);
      check(Math.abs(ours - theirs) <= 2, `${to} matches IPTO's imports and exports file`);
    }
    const load = await hourRows('RealTimeSCADASystemLoad'), without = load['NET LOAD WITHOUT CRETE (MWh)'];
    const cable = (load['CRETE AC CABLES LOAD DEMAND (MWh)'] ?? 0) + (load['CRETE DC CABLES LOAD DEMAND (MWh)'] ?? 0);
    console.log(`  load: server ${past.zones._GR.demand}, system load file ${without} without Crete plus ${Math.round(-cable)} to Crete`);
    check(Math.abs(past.zones._GR.demand - (without - cable)) <= 3, 'demand matches IPTO\'s system load file');
  } catch (e) { check(false, 'cross-check: ' + e.message); }
}

try { await respond(Date.parse('2010-06-01T12:00:00Z')); check(false, 'a time with no data should throw'); }
catch (e) { console.log(`\nA time with no data: ${e.code} ${e.message}`); check(e.code === 502, 'no data gives 502'); }

console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll checks passed');
process.exitCode = failures ? 1 : 0;
