// The United States' live figures (docs/NA.md), served at /api/na/us. One zone per EIA-930 balancing authority (BA).
// Source: U.S. Energy Information Administration, Hourly Electric Grid Monitor (Form EIA-930), public domain, through
// server/na/eia.mjs: demand, net generation, generation by energy source and metered interchange between BAs and with
// Canada and Mexico. Prices come from the ISOs (server/na/us_prices.mjs, its own credits and terms).
// Bonneville's (BPAT) demand, generation and total interchange come from BPA itself (server/na/bpa.mjs) for the hour
// shown, when BPA has that hour: it has it hours before EIA does. Its flows by neighbour stay EIA's.
//
// EIA-930 is hourly and stamps each value with the END of the hour in UTC; `t` here is the start (eia.mjs converts).
// BAs post at different speeds, some hours late. The reply is for the latest hour that BAs carrying most of the load have
// reported; a slower BA keeps its latest figures with its own `t`.
import fs from 'node:fs';
import { demo, monitor, eiaRows, periodToStart, startToPeriod } from './eia.mjs';
import { bpaFigures } from './bpa.mjs';
import { bad, memo, replier, sum } from '../util.mjs';

const H = 3600000;
const WINDOW = 32 * H;    // the usual request: these hours up to the moment shown
const OLDEST = 47 * H;    // a late BA is shown with figures up to this old
const KEEP = 10 * 60000;  // EIA's data is hourly: each request is kept this long
const COVER = 0.8;        // share of the load that must have reported for an hour to be the one shown
const BPA_WAIT = 15000;   // a year's workbook takes longer the first time: that reply has EIA's figures and is not kept

const readGeo = cc => { try { return JSON.parse(fs.readFileSync(new URL(`../../data/na/geo-${cc}.json`, import.meta.url), 'utf8')); } catch { return null; } };

// EIA's energy sources -> the map's fuels. Storage, and pumping inside Hydro or Other, is negative while charging.
const FUEL = { COL: 'Coal', NG: 'Gas', NUC: 'Nuclear', OIL: 'Oil', WAT: 'Hydro', SUN: 'Solar', SNB: 'Solar', WND: 'Wind', WNB: 'Wind',
  BAT: 'Storage', PS: 'Storage', UES: 'Storage', OES: 'Storage', GEO: 'Other', BIO: 'Biomass', OTH: 'Other' };
const CHARGES = new Set(['Storage', 'Hydro', 'Other']);
// EIA's codes for the foreign systems -> the province's zone on the map (or the country, while it has none)
const PROVINCE = { AESO: '_AB', BCHA: '_BC', HQT: '_QC', IESO: '_ON', MHEB: '_MB', NBSO: '_NB', SPC: '_SK' };
const MEXICO = new Set(['CEN', 'CFE']);

// ---------- requests
const ROUTES = {
  region: ['electricity/rto/region-data', 'respondent', { type: ['D', 'NG', 'TI'] }],
  fuel: ['electricity/rto/fuel-type-data', 'respondent', {}],
  flow: ['electricity/rto/interchange-data', 'fromba', {}],
};
function rows(kind, codes, from, to) {
  const [route, by, facets] = ROUTES[kind], start = startToPeriod(from), end = startToPeriod(to);
  return memo(`us:${kind}:${start}:${end}:${codes.join()}`, KEEP, () => demo ? monitor(kind, codes, start, end) : eiaRows(route, {
    frequency: 'hourly', data: ['value'], facets: { [by]: codes, ...facets }, start, end, sort: [['period', 'desc'], [by, 'asc']] }));
}
const value = r => (r.value === null || r.value === '' || !Number.isFinite(+r.value) ? null : +r.value);

// rows -> Map(code -> Map(hour start -> record))
function store(map, key, t) {
  let m = map.get(key); if (!m) map.set(key, m = new Map());
  let r = m.get(t); if (!r) m.set(t, r = {});
  return r;
}
function read(data, got) {
  for (const r of got.region) { const v = value(r); if (v !== null) store(data.ba, r.respondent, periodToStart(r.period))[r.type] = v; }
  for (const r of got.fuel) { const v = value(r); if (v !== null) (store(data.ba, r.respondent, periodToStart(r.period)).fuel ||= {})[r.fueltype] = v; }
  for (const r of got.flow) { const v = value(r); if (v !== null) store(data.flow, `${r.fromba}>${r.toba}`, periodToStart(r.period)).mw = v; }
}
// the latest hour at or before t, and no older than `oldest`, whose record passes
function latest(m, t, oldest, ok = () => true) {
  let best;
  for (const [h, r] of m || []) if (h <= t && h >= oldest && ok(r) && (best === undefined || h > best)) best = h;
  return best;
}
const complete = r => r.D !== undefined && r.fuel !== undefined;

// generation by fuel and what storage and pumps were taking, from one BA's record
function output(r) {
  const gen = {}; let charge = 0;
  for (const [code, v] of Object.entries(r.fuel || {})) {
    const f = FUEL[code] || 'Other';
    if (v >= 0) gen[f] = (gen[f] || 0) + v;
    else if (CHARGES.has(f)) charge -= v;   // a few MW below zero from solar or wind at rest is left out
  }
  return { gen, charge };
}

async function prices(t, partial) {
  try {
    const { isoPrices } = await import('./us_prices.mjs');
    const p = await isoPrices(t);
    partial.push(...(Array.isArray(p.partial) ? p.partial : p.partial ? ['some ISO prices'] : []));
    return p;
  } catch (e) {
    partial.push('prices: ' + e.message);
    return { prices: {}, currency: {}, priceKind: {}, notes: ['Prices are not available just now.'] };
  }
}

async function bpa(asked, partial) {
  let timer;
  const late = new Promise((_, no) => { timer = setTimeout(no, BPA_WAIT, new Error('BPA history is still loading')); });
  try { return await Promise.race([bpaFigures(asked), late]); }
  catch (e) { partial.push(e.message); return null; }
  finally { clearTimeout(timer); }
}

// BPA's averages for an hour, as an EIA record. Interchange is positive for export in both.
function bpaRecord(r) {
  const fuel = { WND: r.wind, SUN: r.solar, WAT: r.hydro, NG: r.thermal, NUC: r.nuclear };
  return { D: r.load, NG: sum(Object.values(fuel).map(v => Math.max(0, v))), TI: r.interchange, fuel };
}

async function build(asked, { live }) {
  const geo = readGeo('us');
  if (!geo) throw bad('data/na/geo-us.json is missing: run node scripts/na/build_us.mjs');
  const zoneOf = new Map(Object.keys(geo.zones).map(z => [z.slice(1), z]));
  const fold = geo.fold || {}, host = code => zoneOf.get(code) || fold[code];
  const codes = [...zoneOf.keys(), ...Object.keys(fold)].sort();
  const partial = [], base = Math.floor(asked / H) * H;
  const pricing = prices(live ? null : asked, partial);
  const failed = [], bonneville = bpa(asked, failed);

  const data = { ba: new Map(), flow: new Map() };
  const all = async (who, from) => {
    const [region, fuel, flow] = await Promise.all([
      rows('region', who, from, base), rows('fuel', who, from, base),
      rows('flow', who, base - OLDEST, base).catch(e => { partial.push(e.message); return []; })
    ]);
    return { region, fuel, flow };
  };
  read(data, await all(codes, base - WINDOW));
  // BAs with a zone that have nothing complete in the usual window: ask for them alone, further back
  const late = [...zoneOf.keys()].filter(c => latest(data.ba.get(c), base, base - WINDOW, complete) === undefined).sort();
  if (late.length && !demo) {
    try { read(data, await all(late, base - OLDEST)); }
    catch (e) { partial.push(e.message); }
  }

  // ---------- the hour shown
  const load = c => { const m = data.ba.get(c), h = latest(m, base, base - OLDEST, r => r.D !== undefined); return h === undefined ? 0 : Math.max(0, m.get(h).D); };
  const weight = new Map([...zoneOf.keys()].map(c => [c, load(c)])), total = sum([...weight.values()]);
  let t, best = 0;
  for (let h = base; h >= asked - WINDOW; h -= H) {
    const share = total ? sum([...weight].map(([c, w]) => { const r = data.ba.get(c)?.get(h); return r && complete(r) ? w : 0; })) / total : 0;
    if (share > best) { best = share; t = h; }
    if (share >= COVER) break;
  }
  if (t === undefined) throw bad(`no EIA-930 figures in the last 32 hours before ${new Date(asked).toISOString().slice(0, 16)}Z`);

  // ---------- Bonneville from BPA
  const own = await bonneville, atT = own?.hours.get(t);
  if (atT) {
    if (!data.ba.has('BPAT')) data.ba.set('BPAT', new Map());
    data.ba.get('BPAT').set(t, bpaRecord(atT));
  }

  // ---------- zones
  const zones = {}, hour = new Map(), notes = [], estimated = [], absent = [];
  for (const [code, z] of zoneOf) {
    const m = data.ba.get(code);
    let h = latest(m, t, t - OLDEST, complete);
    const noFuel = h === undefined;
    if (noFuel) h = latest(m, t, t - OLDEST, r => r.D !== undefined);
    if (h === undefined) { absent.push(code); continue; }
    hour.set(z, h);
    const r = m.get(h);
    let { gen, charge } = output(r), est = false;
    if (noFuel) {
      gen = null;
      if (r.NG > 0) { gen = { Other: r.NG }; est = true; estimated.push(code); }
    }
    zones[z] = { demand: r.D >= 0 && r.D < 250000 ? r.D : null, gen, charge, netGeneration: r.NG ?? null, netImport: r.TI == null ? null : -r.TI, ...(h < t ? { t: h } : {}), ...(est ? { est: true } : {}) };
  }
  // generation-only BAs add their output to the zone they sit in, at that zone's hour
  for (const [code, z] of Object.entries(fold)) {
    const q = zones[z], m = data.ba.get(code);
    const h = q && latest(m, hour.get(z), hour.get(z) - 2 * H, r => r.fuel !== undefined);
    if (h === undefined) continue;
    const { gen, charge } = output(m.get(h));
    q.gen ||= {};
    for (const [f, v] of Object.entries(gen)) q.gen[f] = (q.gen[f] || 0) + v;
    q.charge += charge;
    if (q.netImport !== null) q.netImport = m.get(h).TI == null ? null : q.netImport - m.get(h).TI;
    if (q.netGeneration !== null) q.netGeneration = m.get(h).NG == null ? null : q.netGeneration + m.get(h).NG;
    q.demand = q.demand === null ? null : q.demand + Math.max(0, m.get(h).D || 0);
  }

  // EIA sometimes revises net generation before the individual fuels. Keep the
  // published net total. Identify an unclassified residual or scale an excess mix.
  const revised = [];
  for (const [z,q] of Object.entries(zones)) {
    if (!q.gen || q.netGeneration == null) continue;
    const gross = sum(Object.values(q.gen)), target = q.netGeneration + q.charge;
    if (target < 0 || Math.abs(target-gross) <= Math.max(5, gross*0.01)) continue;
    if (target > gross) q.gen.Other = (q.gen.Other || 0) + target - gross;
    else for (const f in q.gen) q.gen[f] *= target/gross;
    q.est = true;
    revised.push(z.slice(1));
  }
  if (revised.length) notes.push('Fuel totals differ from reported generation in ' + revised.join(', ') +
    '. Unclassified output is Other. Excess fuel totals are scaled proportionally.');

  // ---------- interchange. Each pair is metered by both sides, and they do not always agree: the figure of the smaller BA
  // is used (it matters most to that zone's balance), for the hour its zone is shown at.
  // Detail by neighbour arrives later than the aggregate. Keep the latest common
  // interchange hour separate so delayed readings never change published demand.
  const counts = new Map();
  for (const series of data.flow.values()) for (const h of series.keys())
    if (h <= t) counts.set(h, (counts.get(h) || 0) + 1);
  const threshold = Math.max(1, ...counts.values()) * 0.97;
  const flowsAt = [...counts.keys()].sort((a,b) => b-a).find(h => counts.get(h) >= threshold) ?? null;
  const pairs = new Map(), unknown = new Set();
  for (const key of data.flow.keys()) {
    const [a, b] = key.split('>');
    if (!host(a)) continue;
    if (!host(b) && !PROVINCE[b] && !MEXICO.has(b)) { unknown.add(b); continue; }
    pairs.set(host(b) && b < a ? `${b}>${a}` : key, true);
  }
  const caGeo = readGeo('ca'), inner = new Map(), outer = new Map();
  for (const key of pairs.keys()) {
    let [a, b] = key.split('>');
    if (host(b) && (weight.get(b) || 0) < (weight.get(a) || 0)) [a, b] = [b, a];
    const za = host(a), zb = host(b), at = flowsAt;
    const own = data.flow.get(`${a}>${b}`), other = data.flow.get(`${b}>${a}`);
    let mw = own?.get(at)?.mw ?? (other?.get(at) ? -other.get(at).mw : undefined);   // out of a, into b
    if (mw === undefined) continue;
    if (zb) {
      if (za === zb) continue;
      const [p, q, v] = za < zb ? [za, zb, mw] : [zb, za, -mw];
      inner.set(`${p}>${q}`, (inner.get(`${p}>${q}`) || 0) + v);
    } else {
      const to = MEXICO.has(b) ? 'MX' : caGeo?.zones[PROVINCE[b]] ? PROVINCE[b] : 'CA';
      outer.set(`${za}>${to}`, (outer.get(`${za}>${to}`) || 0) - mw);
    }
  }
  const internal = [...inner].map(([k, mw]) => [...k.split('>'), mw]);
  const borders = [...outer].map(([k, mw]) => { const [zone, to] = k.split('>'); return { zone, to, mw, kind: 'metered' }; });

  // ---------- national figures and notes
  const national = { demand: 0, gen: {}, netImport: sum(borders.map(b => b.mw)), co2: null };
  for (const q of Object.values(zones)) {
    national.demand += q.demand || 0;
    for (const [f, v] of Object.entries(q.gen || {})) national.gen[f] = (national.gen[f] || 0) + v;
  }
  const behind = Object.values(zones).filter(q => q.t !== undefined).length;
  notes.push('Figures are hourly averages from balancing authorities\' own reports to the EIA (Form EIA-930); they are preliminary and do not always add up.');
  if (behind) notes.push(`${behind} balancing authorit${behind > 1 ? 'ies have' : 'y has'} not reported this hour yet: the latest hour it did report is shown.`);
  if (atT) notes.push('Bonneville (BPAT) is from the Bonneville Power Administration directly: hourly averages of its 5-minute readings, with its fossil and biomass output shown as Gas. Its flows by neighbour are from EIA.');
  if (live && own?.newest && asked - own.newest[0] < H) {
    const [at, r] = own.newest;
    notes.push(`BPA's latest reading, ${new Date(at).toISOString().slice(11, 16)} UTC: Bonneville load ${r.load} MW, net ${r.interchange < 0 ? 'import' : 'export'} ${Math.abs(r.interchange)} MW.`);
  }
  if (estimated.length) notes.push(`No generation by fuel from ${estimated.join(', ')}: net generation is shown as Other.`);
  if (absent.length) notes.push(`No figures in the last two days from ${absent.join(', ')}.`);
  if (unknown.size) notes.push(`Flows with ${[...unknown].join(', ')}, which the map has no outline for, are left out.`);
  notes.push('SPP West includes Black Hills on approximate former WAPA outlines. Sikeston is included with MISO. Generation-only operators are counted in their host zones.');
  if (flowsAt === null) notes.push('No recent interchange report from EIA.');
  if (flowsAt !== null && flowsAt !== t) notes.push('Interchange reports lag generation. Flows shown for ' + new Date(flowsAt).toISOString().slice(0,16).replace('T',' ') + ' UTC.');
  if (demo) notes.push('Grid Monitor figures include EIA estimates where reports are missing.');

  // Demand usually arrives well before the generation breakdown. Keep both timestamps.
  let recentDemand = null;
  for (let h=base; h>t; h-=H) {
    const loads = codes.map(c=>data.ba.get(c)?.get(h)?.D).filter(v=>v>0 && v<250000);
    const mw = sum(loads);
    if (loads.length >= 45 && mw > total * 0.9) { recentDemand={t:h,mw,count:loads.length}; break; }
  }
  const p = await pricing;
  const here = obj => Object.fromEntries(Object.entries(obj || {}).filter(([z]) => geo.zones[z]));
  const reply = {
    t, source: 'U.S. Energy Information Administration (EIA-930)' + (atT ? '; Bonneville: BPA' : '') + (Object.keys(p.prices || {}).length ? '; prices: the ISOs' : ''),
    zones, national, borders, internal, flowsAt, recentDemand,
    prices: here(p.prices), currency: here(p.currency), priceKind: here(p.priceKind),
    units: {}, unitsAt: null,
    notes: [...notes, ...(p.notes || [])],
  };
  if (partial.length || failed.length) console.warn('na/us:', [...new Set([...partial, ...failed])].join('; '));
  return { reply, partial: [...(flowsAt===null ? partial : []), ...failed] };
}

export const respond = replier('us', build, { step: H, fresh: 12 * H });
