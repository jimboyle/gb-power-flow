// Live check of server/na/us_prices.mjs against the ISOs: node test/na/us_prices.check.mjs [--past=<ms>]
// Prints the price covering each moment per zone, to compare with each ISO's own website. Exit code 1 on a problem.
import { isoPrices, parseSpp, parseIsne, parseNyiso } from '../../server/na/us_prices.mjs';

const H = 3600000, problems = [], bad = m => problems.push(m);
const stamp = t => new Date(t).toISOString().slice(0, 16) + 'Z';
const CORE = ['_CISO', '_NYIS'];   // keyless and reachable; SPP and PJM are reported, not required

// parsers on made-up rows: clock-change days, and SPP (which may be unreachable here)
const isne = Array.from({ length: 25 }, (_, i) => `"D","11/01/2026","${i}","4000",".H.INTERNAL_HUB","HUB",${i},0,0,0`).join('\n');
const fall = parseIsne(isne, '20261101');
if (fall.length !== 25 || stamp(fall[0][0]) !== '2026-11-01T04:00Z' || stamp(fall[24][0]) !== '2026-11-02T04:00Z') bad('ISO-NE 25-hour day');
const zones = ['CAPITL', 'CENTRL', 'DUNWOD', 'GENESE', 'HUD VL', 'LONGIL', 'MHK VL', 'MILLWD', 'N.Y.C.', 'NORTH', 'WEST', 'PJM'];
const spring = parseNyiso(['h', ...Array.from({ length: 23 }, () => zones.map(z => `"03/08/2026 00:00","${z}",1,${z === 'PJM' ? 999 : 10},0,0`)).flat()].join('\n'), '20260308');
if (spring.length !== 23 || spring[0][1] !== 10 || stamp(spring[22][0]) !== '2026-03-09T03:00Z') bad('NYISO 23-hour day');
const sp = parseSpp('Interval,GMTIntervalEnd,Settlement Location,Pnode,LMP,MLC,MCC,MEC\n12/27/2026 01:00:00,12/27/2026 07:00:00,SPPNORTH_HUB,x,10,0,0,0\n12/27/2026 01:00:00,12/27/2026 07:00:00,SPPSOUTH_HUB,x,20,0,0,0\n');
if (sp.length !== 1 || sp[0][1] !== 15 || stamp(sp[0][0]) !== '2026-12-27T06:00Z') bad('SPP parser');

async function check(label, t) {
  const begun = Date.now(), d = await isoPrices(t), took = Date.now() - begun, at = t ?? Date.now();
  console.log(`\n${label}: ${stamp(at)}, ${took} ms, ${Object.keys(d.prices).length} zones`);
  if (took > 15000) bad(`${label}: took ${took} ms`);
  for (const z of CORE) if (!d.prices[z]) bad(`${label}: no ${z}`);
  console.log('zone    price  hour (UTC)         rows  to                 kind');
  for (const [z, rows] of Object.entries(d.prices).sort()) {
    if (d.currency[z] !== 'USD' || !d.priceKind[z]) bad(`${label}: ${z} has no currency or kind`);
    rows.forEach(([s, p], i) => {
      if (s % H || (i && s <= rows[i - 1][0])) bad(`${label}: ${z} times not hourly and increasing at ${stamp(s)}`);
      if (s < at - 50 * H || s > at + 26 * H) bad(`${label}: ${z} row outside the window`);
      if (!(p > -500 && p < 5000)) bad(`${label}: ${z} price ${p}`);
    });
    const now = rows.findLast(r => r[0] <= at);
    if (!now || at - now[0] >= 3 * H) bad(`${label}: ${z} does not cover ${stamp(at)}`);
    console.log(z.padEnd(7), String(now?.[1] ?? '-').padStart(6), ' ', now ? stamp(now[0]) : '-'.padEnd(17), String(rows.length).padStart(4), ' ', stamp(rows.at(-1)[0]), ' ', d.priceKind[z]);
  }
  for (const n of d.notes) console.log('note:', n);
  for (const n of d.partial) console.log('partial:', n);
}

await check('live', null);
await check('warm', null);
const past = process.argv.find(a => a.startsWith('--past='))?.slice(7);
await check('past', past ? +past : Date.now() - 20 * 24 * H);
console.log(problems.length ? '\nPROBLEMS\n' + [...new Set(problems)].join('\n') : '\nOK');
process.exitCode = problems.length ? 1 : 0;
