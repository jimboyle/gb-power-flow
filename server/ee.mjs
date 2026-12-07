// Estonia's live figures (docs/COUNTRY.md), served at /api/ee. One zone, _EE.
// Sources
//   Elering, the Estonian transmission system operator, dashboard API (https://dashboard.elering.ee, spec at
//     /v3/api-docs; keyless; no licence statement found): production, consumption, renewable and solar output and the
//     solar forecast (15 minutes), and physical border flows (5 minutes).
//   ENTSO-E Transparency Platform, through server/entsoe.mjs (reuse allowed with the source named): the day-ahead price
//     (12.1.D) and the output of the large oil-shale units (16.1.A, about an hour behind).
//   Statnett, the Norwegian TSO (https://driftsdata.statnett.no; no licence statement found): Estonia's latest wind and
//     hydro output, which Elering does not give separately. A snapshot only, with no history, and part estimated.
//   Baltic Transparency Dashboard, run by Elering, AST and Litgrid (https://api-baltic.transparency-dashboard.eu;
//     licence not checked): Estonia's imbalance price.
// Observed lags: Elering system figures and flows about 1 hour (up to 80 minutes), measured solar about a day,
// imbalance price (preliminary) about 2 hours. Past times work, but without Statnett's wind and hydro split.

import fs from 'node:fs';
import { dayAhead as entsoePrices, series, latest, EIC } from './entsoe.mjs';

const ELERING = 'https://dashboard.elering.ee/api';
const STATNETT = 'https://driftsdata.statnett.no/restapi/ProductionConsumption/GetLatestDetailedOverview';
const BALTIC = 'https://api-baltic.transparency-dashboard.eu/api/v1/export';
const QH = 900000, H = 3600000;

const iso = ms => new Date(ms).toISOString();
const clock = ms => iso(ms).slice(11, 16) + ' UTC';
const num = v => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const sum = a => a.reduce((s, v) => s + v, 0);
const bad = msg => Object.assign(new Error(msg), { code: 502 });
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function get(url) {   // one retry
  for (let i = 0; ; i++) {
    try {
      const r = await fetch(url, { headers: { Accept: 'application/json', 'User-Agent': 'power-flow map' }, signal: AbortSignal.timeout(12000) });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return await r.json();
    } catch (e) { if (i) throw new Error(`${new URL(url).host}: ${e.message}`); await sleep(1000); }
  }
}
async function elering(what, from, to) {
  const j = await get(`${ELERING}/${what}?start=${iso(from)}&end=${iso(to)}`);
  if (!j?.success || !j.data) throw new Error(`Elering ${what}: unexpected reply`);
  return j.data;
}

// Quarter-hour start -> Elering's figures, for every quarter-hour that is complete: production and consumption, and all
// three 5-minute readings of the flows from Finland and Latvia. Elering counts a flow as positive when it LEAVES Estonia;
// here it is turned round to mean MW into Estonia.
const LINKS = ['finland', 'latvia', 'estlink_1', 'estlink_2', 'russia_narva', 'russia_pihkva'];
function quarters(system, flows) {
  const five = new Map(flows.map(r => [r.timestamp * 1000, r]));
  const plan = new Map((system.plan || []).map(r => [r.timestamp * 1000, r]));
  const out = new Map();
  for (const r of system.real || []) {
    const t = r.timestamp * 1000;
    if (t % QH || !(r.production > 0) || !(r.consumption > 0) || t + QH > Date.now()) continue;
    const rows = [0, 1, 2].map(i => five.get(t + i * 300000));
    if (!rows.every(f => f && num(f.finland) !== null && num(f.latvia) !== null)) continue;
    if (rows.every(f => f.finland === 0 && f.latvia === 0)) continue;   // empty placeholders in old years
    const into = {};
    for (const k of LINKS) { const v = rows.map(f => num(f[k])).filter(v => v !== null); into[k] = v.length ? -sum(v) / v.length : null; }
    out.set(t, { real: r, plan: plan.get(t), into });
  }
  return out;
}

// Statnett's Estonian figures, now. Numbers are strings with spaces ("1 097").
async function statnett() {
  const j = await get(STATNETT);
  const cell = k => (j[k] || []).find(c => c.countryCode === 'EE');
  const val = k => { const s = String(cell(k)?.value ?? '').replace(/−/g, '-').replace(/\s/g, ''); return /^-?\d+$/.test(s) ? Number(s) : null; };
  const at = Date.parse(cell('WindData')?.measuredAt);
  const o = { t: Math.floor(at / QH) * QH, wind: val('WindData'), hydro: val('HydroData'), production: val('ProductionData') };
  if (!Number.isFinite(at) || o.wind === null || o.hydro === null) throw new Error('Statnett overview has no Estonian wind and hydro');
  return o;
}

// ---------- per-station output: ENTSO-E Transparency Platform, 16.1.A (document A73), generating units of 100 MW and over.
// Estonia's are about an hour behind, so live replies have them.
// Station name in data/geo-ee.json -> the EICs of its generating units, matched by the unit names ENTSO-E gives.
export const UNITS = {
  'Eesti power plant, Narva (oil shale)': ['38W-MT--EEJG3--D', '38W-MT--EEJG4--9', '38W-MT--EEJG5--5', '38W-MT--EEJG6--1', '38W-MT--EEJG8--U'],   // Eesti Elektrijaam TG3-6, TG8
  'Balti power plant, Narva (oil shale)': ['38W-MT--BEJG11-2'],                // Balti Elektrijaam TG11
  'Auvere power plant (oil shale and biomass)': ['38W-KTJ-AUV-G1-8'],          // Auvere EJ G1
};
let ids = null;
const idOf = name => (ids ||= Object.fromEntries(JSON.parse(fs.readFileSync(new URL('../data/geo-ee.json', import.meta.url), 'utf8')).units.map(u => [u[5], u[0]])))[name];
// series() is read directly: entsoe.units() also takes in the consumption series (pumping), at the same times as output.
// A station counts only when every one of its units has a figure in the two hours up to t.
async function metered(t) {
  const day = 864e5, stamp = ms => new Date(ms).toISOString().replace(/[-:T]/g, '').slice(0, 12);
  const none = { units: {}, unitsAt: null };
  const days = [...new Set([t - 2 * 36e5, t].map(x => Math.floor(x / day) * day))];
  const all = (await Promise.all(days.map(d => series(`documentType=A73&processType=A16&in_Domain=${EIC._EE}&periodStart=${stamp(d)}&periodEnd=${stamp(d + day)}`,
    d + day < Date.now() - 6 * 36e5 ? 6 * 36e5 : 5 * 60000)))).flat();
  const now = new Map();   // unit EIC -> [start, MW]
  for (const s of all) {
    if (!s.unit || !s.in) continue;
    const p = latest(s.points, t);
    if (p && t - p[0] < 2 * 36e5 && !(now.get(s.unit)?.[0] > p[0])) now.set(s.unit, p);
  }
  for (const [name, eics] of Object.entries(UNITS)) {
    const id = idOf(name);
    if (!id || !eics.every(e => now.has(e))) continue;
    none.units[id] = Math.round(eics.reduce((s, e) => s + now.get(e)[1], 0));
    none.unitsAt = Math.max(none.unitsAt ?? 0, ...eics.map(e => now.get(e)[0]));
  }
  return none;
}
// ENTSO-E can take over 10 s, or queue behind other countries' requests: wait at most 18 s, inside the page's 30 s. A late
// fetch still lands in the client's cache for the next reply.
function soon(p) {
  let timer;
  return Promise.race([p, new Promise((_, no) => { timer = setTimeout(no, 18000, new Error('ENTSO-E took over 18 s')); })]).finally(() => clearTimeout(timer));
}
const dayAhead = base => entsoePrices(EIC._EE, base - 53 * H, base + 26 * H);
// The Baltic imbalance price is a single price, the same for a long and a short party. The final figure is used where
// there is one, otherwise the preliminary.
async function imbalance(base) {
  const stamp = ms => iso(ms).slice(0, 16);
  const j = await get(`${BALTIC}?` + new URLSearchParams({ id: 'imbalance_prices', start_date: stamp(base - 53 * H), end_date: stamp(base + 2 * H), output_time_zone: 'UTC', output_format: 'json' }));
  const col = label => j?.data?.columns?.find(c => c.group_level_0 === 'Estonia' && c.label === label)?.index;
  const final = col('Final'), prelim = col('Preliminary');
  if (final === undefined || prelim === undefined) throw new Error('Baltic dashboard: unexpected reply');
  return j.data.timeseries.map(r => { const v = num(r.values[final]) ?? num(r.values[prelim]); return [Date.parse(r.from), v, v]; }).filter(r => r[1] !== null);
}

async function build(asked) {
  const base = Math.floor(asked / QH) * QH, recent = Date.now() - asked < 3 * H, failed = [];
  const optional = p => p.catch(e => { failed.push(e.message); return null; });
  metered(base - H).catch(() => {});   // start ENTSO-E's per-unit document early: the station figures below share the fetch
  const [system, flows, nat, priceRows, imbRows] = await Promise.all([
    elering('system/with-plan', base - 3 * H, base + QH - 1000),
    elering('transmission/cross-border', base - 3 * H, base + QH - 1000),
    recent ? optional(statnett()) : null,
    optional(soon(dayAhead(base))),
    optional(imbalance(base)),
  ]);
  const have = quarters(system, flows);
  const times = [...have.keys()].filter(k => k <= asked && k >= base - 3 * H).sort((a, b) => b - a);
  if (!times.length) throw bad('no complete Elering figures in the three hours before ' + iso(asked));
  // Statnett's quarter-hour is preferred if Elering has it and it is at most half an hour behind Elering's newest
  const t = nat && times.includes(nat.t) && times[0] - nat.t <= 2 * QH ? nat.t : times[0];
  const { real, plan, into } = have.get(t);
  // Statnett is often fresher than Elering, so its wind and hydro may be up to an hour and a half from t; the note says so
  const split = nat && Math.abs(nat.t - t) <= 1.5 * H ? nat : null;

  const station = (await optional(soon(metered(t)))) || { units: {}, unitsAt: null };

  const production = real.production, demand = Math.round(real.consumption);
  const notes = [];
  let est = false;

  // Solar: Elering's measured figure where it is out, otherwise its forecast
  let solar = num(real.solar_energy_production), forecast = false;
  if (solar === null && num(plan?.solar_energy_forecast) !== null) {
    solar = plan.solar_energy_forecast_operator === 0 ? 0 : plan.solar_energy_forecast;   // the second forecast reads zero in the dark; the first does not quite
    forecast = true; est = true;
  }
  const wind = split ? split.wind : 0, hydro = split ? split.hydro : 0;
  if (solar !== null) solar = Math.max(0, forecast ? Math.min(solar, production - wind - hydro) : solar);
  const rest = production - wind - hydro - (solar || 0);

  const gen = {};
  if (split) { gen.Wind = Math.round(wind); gen.Hydro = Math.round(hydro); est = true; }
  if (solar !== null) gen.Solar = Math.round(solar);
  gen.Other = Math.max(0, Math.round(rest));

  if (split) {
    notes.push(`Elering gives Estonia's total production (${Math.round(production)} MW) but no split by fuel. Wind and hydro are Statnett's figures${split.t === t ? '' : ` for ${clock(split.t)}`}, which Statnett says are partly estimated. Other is what remains of Elering's total: oil shale, biomass, peat, gas, waste and anything not specified. Thermal plants on the map without a metered figure share it by capacity.`);
    if (split.t === t && split.production !== null && Math.abs(split.production - production) > 0.03 * production) notes.push(`Statnett's own total production for this time is ${split.production} MW; Elering's is used.`);
  } else {
    notes.push(`Elering gives Estonia's total production (${Math.round(production)} MW) but no split by fuel, and no wind or hydro history is published. Other holds everything but solar, wind included${num(real.production_renewable) !== null ? ` (Elering counts ${Math.round(real.production_renewable)} MW of the total as renewable, without saying which fuels)` : ''}.`);
  }
  if (forecast) notes.push("Solar is Elering's forecast: its measured solar figure appears about a day later.");
  else if (solar === null) notes.push('Elering gives neither a measured nor a forecast solar figure for this time, so any solar is within Other.');
  if (rest < -0.5) notes.push(`Wind, hydro and solar together exceed Elering's total production by ${Math.round(-rest)} MW.`);

  const russia = into.russia_narva === null && into.russia_pihkva === null ? null : (into.russia_narva || 0) + (into.russia_pihkva || 0);
  const borders = [['FI', into.finland], ['LV', into.latvia], ['RU', russia]].filter(b => b[1] !== null)
    .map(([to, mw]) => ({ zone: '_EE', to, mw: Math.round(mw), kind: 'metered' }));
  const netImport = sum(borders.map(b => b.mw));
  if (into.estlink_1 !== null && into.estlink_2 !== null) notes.push(`From Finland (negative is export): EstLink 1 ${Math.round(into.estlink_1)} MW, EstLink 2 ${Math.round(into.estlink_2)} MW.`);
  if (russia === null) notes.push('Elering publishes no flow to or from Russia (the Baltic grids left the Russian system in February 2025); the lines are shown without one.');
  notes.push("Demand is Elering's consumption, which equals production plus net import, so network losses are in it. No pumping or battery charging is published.");

  const gap = sum(Object.values(gen)) - demand + netImport;
  if (Math.abs(gap) > 0.05 * demand) notes.push(`These figures do not balance: production + net import − consumption = ${gap} MW (${(100 * gap / demand).toFixed(1)}% of consumption).`);

  const window = rows => (rows || []).filter(r => r[0] >= t - 50 * H && r[0] <= t + 26 * H).sort((a, b) => a[0] - b[0]);
  const prices = window(priceRows), imbalances = window(imbRows);
  if (!prices.length) notes.push('No day-ahead price from ENTSO-E for this time.');
  notes.push(station.unitsAt ? `The Eesti, Balti and Auvere plants are their units' metered output (ENTSO-E) for ${clock(station.unitsAt)}.` : 'ENTSO-E has no per-station output for this time.');
  if (!imbalances.length) notes.push('No imbalance price from the Baltic Transparency Dashboard for this time.');

  const zone = { demand, gen, charge: 0, ...(est ? { est: true } : {}) };
  const reply = {
    t, source: split ? 'Elering; ENTSO-E Transparency Platform; Statnett (wind, hydro); Baltic Transparency Dashboard' : 'Elering; ENTSO-E Transparency Platform; Baltic Transparency Dashboard',
    zones: { _EE: zone },
    national: { demand, gen, netImport, co2: null },
    borders,
    prices: prices.length ? { _EE: prices } : {},
    imbalances: imbalances.length ? { _EE: imbalances } : {},
    ...station,
    notes,
  };
  return { reply, partial: failed };
}

// Past times are kept 6 hours, live and recent ones 4 minutes. A reply with any failed request in it is not kept.
const cache = new Map();
let lastLive = null;
export function respond(t) {
  const now = Date.now(), live = t == null, key = live ? 'live' : Math.floor(t / QH) * QH;
  for (const [k, e] of cache) if (now - e.at >= e.ttl) cache.delete(k);
  let e = cache.get(key);
  if (!e) {
    e = { at: now, ttl: !live && key < now - 3 * H ? 6 * H : 4 * 60000, done: false };
    const entry = e, drop = () => { if (cache.get(key) === entry) cache.delete(key); };
    e.p = build(live ? now : key).then(({ reply, partial }) => {
      entry.done = true;
      if (partial.length) { console.warn('ee:', [...new Set(partial)].join('; ')); drop(); }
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
