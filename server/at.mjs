// Austria's live figures (docs/COUNTRY.md), served at /api/at. One zone, _AT.
// Source: ENTSO-E Transparency Platform (server/entsoe.mjs), where APG (Austrian Power Grid, the transmission system
// operator) publishes under EU Regulation 543/2013; reuse is allowed with the source named. APG's own transparency API
// is not used: its website terms ask for APG's written consent.
//   load (6.1.A), generation by type (16.1.B&C), physical flow on each border (12.1.G), day-ahead price (12.1.D) and
//   output per generating unit (16.1.A).
// Typical lags: load, generation and most borders 40 to 80 minutes; the Swiss border is hourly, up to two hours. Output
// per unit appears four to five days late. Day-ahead prices for tomorrow appear in the early afternoon.
// Imbalance prices: APG's, through ENTSO-E (17.1.G, sent zipped; server/entsoe.mjs unzips it).
// ENTSO-E has years of history, so past times work.
import { EIC, load, generation, flow, schedule, dayAhead, imbalance, series, stationsMetered } from './entsoe.mjs';
import { bad, sum, isoMin as iso, covering, replier } from './util.mjs';

const QH = 900000, H = 3600000, MIN = 60000, DAY = 24 * H;
const NEIGHBOURS = { DE: EIC._DE, CZ: EIC._CZ, HU: EIC._HU, SI: EIC._SI, IT: EIC._ITNORD, CH: EIC._CH };

const stamp = ms => new Date(ms).toISOString().replace(/[-:T]/g, '').slice(0, 12);

// ---------- day-ahead. ENTSO-E carries two Austrian auctions for each day; the first sequence is the European coupled one
// (the other is EXAA's morning auction). Days from before the sequence was marked have only one series.
async function prices(from, to) {
  const span = `periodStart=${stamp(Math.floor(from / H) * H)}&periodEnd=${stamp(Math.ceil(to / H) * H)}`;
  const first = await series(`documentType=A44&in_Domain=${EIC._AT}&out_Domain=${EIC._AT}&classificationSequence_AttributeInstanceComponent.position=1&${span}`, 15 * MIN);
  const rows = first.length ? [...new Map(first.flatMap(s => s.points))].sort((a, b) => a[0] - b[0]) : await dayAhead(EIC._AT, from, to);
  return rows.filter(r => r[0] >= from && r[0] <= to);
}

// ---------- output per generating unit (ENTSO-E 16.1.A), by station: entsoe.stationsMetered()
const metered = t => stationsMetered('at', EIC._AT, t);

async function build(asked) {
  const base = Math.floor(asked / QH) * QH, from = base - 4 * H, to = base + QH;
  const names = Object.keys(NEIGHBOURS);
  const [loads, made, ...flows] = await Promise.all([
    load(EIC._AT, from, to), generation(EIC._AT, from, to),
    ...names.flatMap(n => [flow(NEIGHBOURS[n], EIC._AT, from, to), flow(EIC._AT, NEIGHBOURS[n], from, to)]),
  ]);
  const flowsAt = k => names.map((n, i) => { const into = covering(flows[2 * i], k), out = covering(flows[2 * i + 1], k); return into === undefined || out === undefined ? null : [n, Math.round(into - out)]; });
  // a quarter-hour whose generation lacks some of the fuels the others have is still being published
  const fuels = Math.max(0, ...[...made.values()].map(g => Object.keys(g.gen).length));
  const whole = k => made.has(k) && Object.keys(made.get(k).gen).length === fuels;
  // the latest quarter-hour with load and all six borders; one that has generation too is preferred
  const usable = [];
  for (let k = base; k >= base - 3 * H; k -= QH) if (covering(loads, k) !== undefined && flowsAt(k).every(Boolean)) usable.push(k);
  // No metered German border for the whole window (TenneT's figures stopped from 27 December 2026): use the border's
  // published total schedule for it, so the other five metered borders and the load still show
  const di = names.indexOf('DE');
  let planned = null;
  if (!usable.length) {
    const [into, outOf] = await Promise.all([schedule(NEIGHBOURS.DE, EIC._AT, from, to), schedule(EIC._AT, NEIGHBOURS.DE, from, to)]).catch(() => [[], []]);
    const plan = k => { const a = covering(into, k), b = covering(outOf, k); return a === undefined || b === undefined ? undefined : Math.round(a - b); };
    for (let k = base; k >= base - 3 * H; k -= QH) if (covering(loads, k) !== undefined && plan(k) !== undefined && flowsAt(k).every((f, i) => i === di || f)) usable.push(k);
    planned = plan;
  }
  const t = usable.find(whole) ?? usable[0];
  if (t === undefined) throw bad('no ENTSO-E load and border flows for Austria in the three hours before ' + iso(asked));

  const demand = Math.round(covering(loads, t));
  let gen = null, charge = 0;
  if (whole(t)) {
    const g = made.get(t);
    gen = Object.fromEntries(Object.entries(g.gen).map(([f, v]) => [f, Math.max(0, Math.round(v))]));
    charge = Math.round(g.charge);
  }
  const borders = flowsAt(t).map((f, i) => (f ? { zone: '_AT', to: f[0], mw: f[1], kind: 'metered' } : { zone: '_AT', to: names[i], mw: planned(t), kind: 'scheduled' }));
  const netImport = sum(borders.map(b => b.mw));

  const failed = [];
  const optional = (p, empty) => p.catch(e => { failed.push(e.message); return empty; });
  const [price, station, imb] = await Promise.all([optional(prices(t - 50 * H, t + 26 * H), []), optional(metered(t), { units: {}, unitsAt: null }),
    optional(imbalance(EIC._AT, t - 50 * H, t + QH), [])]);

  const notes = [];
  if (planned) notes.push('ENTSO-E has no metered flow on the German border for this time, so that border shows the published total schedules (12.1.F) instead; the other five borders are metered.');
  if (gen) {
    const gap = sum(Object.values(gen)) - charge - demand + netImport;
    if (Math.abs(gap) > 0.05 * demand) notes.push(`These figures do not balance: generation less pumping plus imports, less load, is ${gap} MW (${(100 * gap / demand).toFixed(1)}% of load). Recent figures may still be revised.`);
  } else notes.push('No complete generation by type on ENTSO-E for this time.');

  const reply = {
    t, source: 'APG via ENTSO-E Transparency Platform',
    zones: { _AT: { demand, gen, charge } },
    national: { demand, gen, netImport, co2: null },
    borders,
    prices: price.length ? { _AT: price } : {},
    imbalances: imb.length ? { _AT: imb.filter(r => r[0] <= t) } : {},   // APG's imbalance prices, through ENTSO-E (17.1.G)
    ...station,
    notes,
  };
  return { reply, partial: failed };
}

// The reply cache (util.mjs): times more than 6 hours old are kept 6 hours.
export const respond = replier('at', build, { past: 6 * H });
