// Poland's live figures (docs/COUNTRY.md), served at /api/pl. One zone, _PL.
// Source: PSE, the Polish transmission system operator, https://api.raporty.pse.pl/api (no key; no licence statement found):
//   his-wlk-cal      national demand and generation totals, quarter-hours, about 50 minutes after each one ends
//   gen-jw           output of each centrally dispatched unit, about 35 minutes behind
//   przeplywy-mocy   physical ("technical") flows over each border section, about 35 minutes behind
//   csdac-pln        day-ahead (single day-ahead coupling) price in złoty
//   crb-rozl         imbalance settlement price (CEN) in złoty, published the next day
// Złoty are turned into euros with the National Bank of Poland's table A mid rate (api.nbp.pl, public, no key; licence not checked), taking the
// last table published before the delivery day. That is the rate PSE converts the day-ahead price with: dividing by it
// gives back whole euro cents.
// History starts on 14 June 2024. PSE revises past figures.
import fs from 'node:fs';

const PSE = 'https://api.raporty.pse.pl/api/';
const NBP = 'https://api.nbp.pl/api/exchangerates/rates/a/eur/';
const QH = 900000, H = 3600000, DAY = 24 * H;
const NEIGHBOURS = ['DE', 'CZ', 'SK', 'LT', 'SE', 'UA'];
const BALTIC_POWER = 'PL-6';   // its id in scripts/build_pl.mjs

const num = v => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const iso = ms => new Date(ms).toISOString().slice(0, 19) + 'Z';
const utc = ms => iso(ms).replace('T', ' ').slice(0, 19);                         // PSE's own spelling of a UTC time
const warsawDay = ms => new Date(ms).toLocaleDateString('sv-SE', { timeZone: 'Europe/Warsaw' });
const startOf = r => Date.parse(r.dtime_utc.replace(' ', 'T') + 'Z') - QH;        // PSE stamps a quarter-hour with its end
const nap = ms => new Promise(r => setTimeout(r, ms));
const bad = msg => Object.assign(new Error(msg), { code: 502 });
const sum = a => a.reduce((s, v) => s + v, 0);
const byTime = rows => { const m = new Map(); for (const r of rows) { const t = startOf(r); (m.get(t) || m.set(t, []).get(t)).push(r); } return m; };

let geo = null;   // stations and the PSE-name table, from data/geo-pl.json
const stations = () => (geo ||= (g => ({ pse: g.pse, fuel: new Map(g.units.map(u => [u[0], u[4]])) }))(JSON.parse(fs.readFileSync(new URL('../data/geo-pl.json', import.meta.url), 'utf8'))));

// Up to three tries within the time allowed: PSE's database now and then answers 500
async function getJson(url, ms = 27000) {
  const end = Date.now() + ms;
  for (let i = 1; ; i++) {
    try {
      const r = await fetch(url, { headers: { Accept: 'application/json', 'User-Agent': 'power-flow map' }, signal: AbortSignal.timeout(Math.max(1000, Math.min(22000, end - Date.now()))) });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return await r.json();
    } catch (e) {
      if (i >= 3 || end - Date.now() < 3000) throw new Error(`${e.message} from ${url.split('?')[0]}`);
      await nap(1000 * i);
    }
  }
}
// All rows of a report for some business (Warsaw) days; `extra` narrows it further. Queries without a day can time out.
async function report(name, fromDay, toDay, extra = '') {
  let url = PSE + name + '?' + new URLSearchParams({ $filter: `business_date ge '${fromDay}' and business_date le '${toDay}'${extra}`, $first: '20000' });
  const rows = [];
  while (url) {
    const j = await getJson(url);
    if (!Array.isArray(j.value)) throw new Error('unexpected reply from ' + PSE + name);
    rows.push(...j.value); url = j.nextLink;
  }
  return rows;
}
// The quarter-hours starting between two moments
const quarters = (name, from, to) => report(name, warsawDay(from), warsawDay(to), ` and dtime_utc gt '${utc(from)}' and dtime_utc le '${utc(to + QH)}'`);

// Requests shared between replies and kept for a while (15 minutes unless said otherwise); a failure is not kept
const kept = new Map();
function memo(key, fn, ttl = 15 * 60000) {
  for (const [k, e] of kept) if (Date.now() - e.at >= e.ttl) kept.delete(k);
  let e = kept.get(key);
  if (!e) { e = { at: Date.now(), ttl, p: fn() }; kept.set(key, e); e.p.catch(() => { if (kept.get(key) === e) kept.delete(key); }); }
  return e.p;
}
// Border flows come by whole day: PSE answers that in 5 to 10 s, but a query narrowed by time often takes over 20.
// Today and yesterday are asked again after 3 minutes, older days are kept 6 hours.
async function flowDays(from, to) {
  const days = [...new Set([warsawDay(from), warsawDay(to)])];
  return (await Promise.all(days.map(d => memo('flows|' + d, () => report('przeplywy-mocy', d, d), d < warsawDay(Date.now() - DAY) ? 6 * H : 3 * 60000)))).flat();
}
function rates(fromDay, toDay) {   // NBP table A, euro, from some days before the window; the bank refuses future dates
  const first = warsawDay(Date.parse(fromDay) - 12 * DAY), today = warsawDay(Date.now()), last = toDay < today ? toDay : today;
  return memo(`nbp|${first}|${last}`, async () => (await getJson(`${NBP}${first}/${last}/?format=json`)).rates);
}
// A złoty price report as [[start, €/MWh], ...] over the window
async function euroPrices(name, column, from, to) {
  const fromDay = warsawDay(from), toDay = warsawDay(to);
  const [rows, table] = await Promise.all([memo(`${name}|${fromDay}|${toDay}`, () => report(name, fromDay, toDay)), rates(fromDay, toDay)]);
  const out = [];
  for (const r of rows) {
    const rate = table.filter(x => x.effectiveDate < r.business_date).at(-1)?.mid, v = num(r[column]);
    if (rate && v !== null) out.push([startOf(r), Math.round(v / rate * 100) / 100]);
  }
  return out.sort((a, b) => a[0] - b[0]);
}
// an extra that must not hold up the reply
function optional(p, failed, ms = 22000) {
  let timer;
  const late = new Promise((_, no) => { timer = setTimeout(no, ms, new Error('a price request took too long')); });
  return Promise.race([p, late]).catch(e => { failed.push(e.message); return []; }).finally(() => clearTimeout(timer));
}

async function build(asked) {
  const failed = [], base = Math.floor(asked / QH) * QH, from = base - 3 * H;
  const pricesP = optional(euroPrices('csdac-pln', 'csdac_pln', base - 53 * H, base + 26 * H), failed);
  const imbalanceP = optional(euroPrices('crb-rozl', 'cen_cost', base - 53 * H, base + 26 * H), failed);
  const [totals, flowRows, unitRows] = await Promise.all([
    quarters('his-wlk-cal', from, base), flowDays(from, base),
    quarters('gen-jw', from, base).catch(e => { failed.push(e.message); return []; }),
  ]);

  const national = new Map([...byTime(totals)].map(([t, r]) => [t, r[0]]).filter(([, r]) => ['demand', 'jg', 'jnwrb', 'wi', 'pv'].every(k => num(r[k]) !== null)));
  // a section is listed once for each direction, e.g. DE-PL and PL-DE (Ukraine's second line was once UA_DOB)
  const neighbour = r => r.section_code.split('-').find(c => c !== 'PL').slice(0, 2);
  const flows = byTime(flowRows.filter(r => num(r.value) !== null));
  const generating = byTime(unitRows.filter(r => num(r.value) !== null && r.operating_mode_eng === 'Generation'));
  const full = Math.max(0, ...[...generating.values()].map(r => r.length));
  const usable = [...national.keys()].filter(t => t >= from && t <= base && NEIGHBOURS.every(c => (flows.get(t) || []).filter(r => neighbour(r) === c).length >= 2)).sort((a, b) => b - a);
  const withUnits = usable.find(t => (generating.get(t)?.length || 0) >= 0.9 * full && full > 0);
  const t = withUnits ?? usable[0];
  if (t === undefined) throw bad('no PSE demand and border flows in the three hours before ' + iso(asked));
  const n = national.get(t);

  // positive = into Poland, and the two directions of a section add up to its net flow
  const borders = NEIGHBOURS.map(to => ({ zone: '_PL', to, mw: Math.round(sum(flows.get(t).filter(r => neighbour(r) === to).map(r => r.value))), kind: 'metered' }));
  const netImport = sum(borders.map(b => b.mw));

  // ---------- stations: PSE's units added up by plant
  const { pse, fuel } = stations(), perStation = new Map(), unknown = new Map();
  for (const r of (withUnits !== undefined ? generating.get(t) : [])) {
    const id = pse[r.power_plant], v = Math.max(0, r.value);
    if (id) perStation.set(id, (perStation.get(id) || 0) + v);
    else if (v > 0.5) unknown.set(r.power_plant, (unknown.get(r.power_plant) || 0) + v);
  }
  const units = Object.fromEntries([...perStation].map(([id, v]) => [id, Math.round(v)]));
  // Baltic Power, Poland's first offshore wind farm, sent its first power in mid-2026. Before PSE lists it, it gets no share.
  if (withUnits !== undefined && t < Date.parse('2026-07-01T00:00:00Z')) units[BALTIC_POWER] ??= 0;
  const metered = f => sum(Object.entries(units).filter(([id]) => fuel.get(id) === f).map(([, v]) => v));

  // ---------- generation by fuel. PSE's total is jg (units scheduled in the balancing market) + jnwrb (everything else).
  const total = n.jg + n.jnwrb;
  const gen = { Coal: metered('Coal'), Gas: metered('Gas'), Biomass: metered('Biomass'), Hydro: metered('Hydro'), Wind: Math.round(n.wi), Solar: Math.round(n.pv) };
  gen.Storage = Math.max(0, Math.round((n.jgm1 || 0) + (n.jgm2 || 0) - gen.Hydro));   // storage units' output beyond the pumped stations: batteries and the like
  const rest = Math.round(total - sum(Object.values(gen)));
  gen.Other = Math.max(0, rest);
  for (const f of Object.keys(gen)) if (!gen[f] && ['Biomass', 'Hydro', 'Storage', 'Coal', 'Gas'].includes(f)) delete gen[f];
  const charge = Math.max(0, Math.round(-(n.jgm || 0))), demand = Math.round(n.demand);

  const notes = [];
  if (withUnits !== undefined) {
    notes.push("Coal, gas, biomass and pumped-storage hydro are the output of the units PSE dispatches centrally, added up by station. Wind, solar, demand and total generation are PSE's national figures.");
    notes.push(`Other (${gen.Other} MW) is the rest of PSE's total generation: plants it does not report one by one, mostly combined heat and power on coal and gas, also industrial plants, biomass, biogas and run-of-river hydro.`);
  } else notes.push("PSE's output by unit is missing for the three hours before this time (not published, or the request failed), so coal, gas, biomass and pumped hydro are inside Other and Storage.");
  if (unknown.size) notes.push(`PSE reports plants the map has no station for: ${[...unknown].map(([p, v]) => `${p} ${Math.round(v)} MW`).join(', ')}. Their output is in the national figures (wind, solar or Other).`);
  if (rest < -50) notes.push(`These figures do not balance: PSE's units and its wind and solar totals exceed its total generation by ${-rest} MW.`);
  const gap = Math.round(sum(Object.values(gen)) - charge - demand + netImport);
  if (Math.abs(gap) > 0.05 * demand) notes.push(`These figures do not balance: supply less demand is ${gap} MW (${(100 * gap / demand).toFixed(1)}% of demand), as published by PSE.`);

  const window = rows => rows.filter(r => r[0] >= t - 50 * H && r[0] <= t + 26 * H);
  const prices = window(await pricesP), imbalances = window(await imbalanceP).map(([s, p]) => [s, p, p]);   // one imbalance price, long or short
  if (prices.length || imbalances.length) notes.push("Prices are PSE's złoty prices in euros at the National Bank of Poland's rate of the last working day before delivery. The imbalance price is published the day after.");

  const reply = {
    t, source: 'PSE (raporty.pse.pl); exchange rate: National Bank of Poland',
    zones: { _PL: { demand, gen, charge } },
    national: { demand, gen, netImport, co2: null },
    borders,
    prices: prices.length ? { _PL: prices } : {},
    imbalances: imbalances.length ? { _PL: imbalances } : {},
    units, unitsAt: withUnits !== undefined ? t : null,
    notes,
  };
  return { reply, partial: failed };
}

// Past times are kept 6 hours, live and recent ones 4 minutes. A reply with any failed request in it is not kept.
const cache = new Map();
let lastLive = null;
export function respond(t) {
  const now = Date.now(), live = t == null, key = live ? 'live' : Math.floor(t / QH) * QH;
  for (const [k, e] of cache) if (e.done && now - e.at >= e.ttl) cache.delete(k);
  let e = cache.get(key);
  if (!e) {
    e = { at: now, ttl: !live && key < now - 3 * H ? 6 * H : 4 * 60000, done: false };
    const entry = e, drop = () => { if (cache.get(key) === entry) cache.delete(key); };
    e.p = build(live ? now : t).then(({ reply, partial }) => {
      entry.done = true;
      if (partial.length) { console.warn('pl:', [...new Set(partial)].join('; ')); drop(); }
      if (live) lastLive = reply;
      return reply;
    }, err => { drop(); throw bad(err.message); });
    cache.set(key, e);
  }
  if (!live || e.done || !lastLive || now - lastLive.t > 3 * H) return e.p;
  // refreshing the live figures: after 4 s, or if it fails, answer with the last good ones
  const last = lastLive;
  let timer;
  return Promise.race([e.p, new Promise(r => { timer = setTimeout(r, 4000, last); })]).catch(() => last).finally(() => clearTimeout(timer));
}
