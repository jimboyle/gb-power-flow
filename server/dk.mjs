// Denmark's live figures (docs/COUNTRY.md), all from Energinet, the transmission system operator, through Energi Data
// Service (api.energidataservice.dk). Licence CC BY 4.0, credit "Source: Energinet".
//   ElectricityProdex5MinRealtime  production by type and exchange per border, DK1 and DK2, 5 minutes, a few minutes behind
//   GenerationProdTypeExchange     production by fuel, DK1 and DK2, hourly, 1 to 2.5 hours behind
//   PowerSystemRightNow            Energinet's national CO2 figure, 1 minute
//   DayAheadPrices                 day-ahead prices, 15 minutes
//   ImbalancePrice                 imbalance price (one price, whether long or short), 15 minutes, about an hour behind
// The API answers with an empty 200 to a request carrying a foreign Origin header (Node's fetch sends none), and allows
// about one call per dataset per update interval (429 otherwise). So each dataset is held here as one table covering
// every moment the map can ask for, and only its recent end is fetched again.
// Output per station: ENTSO-E Transparency Platform (below).

import fs from 'node:fs';
import { hasToken, series, latest } from './entsoe.mjs';

// ENTSO-E files Denmark's generating units under the control area, not under DK1 and DK2
const DK_CONTROL_AREA = '10Y1001A1001A796';
const EDS = 'https://api.energidataservice.dk/dataset/';
const MIN = 60000, QH = 15 * MIN, HOUR = 60 * MIN, DAY = 24 * HOUR;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const r1 = v => Math.round(v * 10) / 10;
const num = v => typeof v === 'number' && Number.isFinite(v) ? v : null;
const utc = ms => new Date(ms).toISOString().slice(0, 16);
const rowTime = s => Date.parse(s + 'Z');

async function records(path) {
  for (let i = 0; ; i++) {
    const r = await fetch(EDS + path, { headers: { 'User-Agent': 'power-flow-map', Accept: 'application/json' }, signal: AbortSignal.timeout(30000) });
    const wait = Number(r.headers.get('retry-after')) || 60;
    if (r.status === 429 && i < 2 && wait <= 65) { await r.text(); await sleep((wait + 1) * 1000); continue; }
    if (!r.ok) throw new Error(`Energinet answered ${r.status} for ${path.split('?')[0]}`);
    const body = await r.text(); if (!body) throw new Error(`Energinet sent an empty reply for ${path.split('?')[0]}`);
    return JSON.parse(body).records || [];
  }
}

// ---------- one table per dataset. days: how far back a full fetch goes (the map asks up to 8 days back, prices reach
// 50 hours further). ttl: how long before the recent end is fetched again.
const SETS = {
  five: { name: 'ElectricityProdex5MinRealtime', time: 'Minutes5UTC', days: 9, ttl: 3.5 * MIN, query: '' },
  hourly: { name: 'GenerationProdTypeExchange', time: 'TimeUTC', days: 10, ttl: 10 * MIN, query: '' },
  co2: { name: 'PowerSystemRightNow', time: 'Minutes1UTC', days: 9, ttl: 3.5 * MIN, query: '&columns=Minutes1UTC,CO2Emission' },
  dayAhead: { name: 'DayAheadPrices', time: 'TimeUTC', days: 11, ttl: 20 * MIN, query: `&columns=TimeUTC,PriceArea,DayAheadPriceEUR&filter=${encodeURIComponent('{"PriceArea":["DK1","DK2","NO2","SE3","SE4"]}')}` },
  imbalance: { name: 'ImbalancePrice', time: 'TimeUTC', days: 11, ttl: 5 * MIN, query: '&columns=TimeUTC,PriceArea,ImbalancePriceEUR' },
};
const tables = {};
async function refresh(t, set, needFrom) {
  const now = Date.now(), whole = !(t.from <= needFrom) || now - t.fullAt > 6 * HOUR;
  const from = whole ? Math.min(needFrom, now - set.days * DAY) : t.at - 6 * HOUR;
  const got = await records(`${set.name}?start=${utc(from)}&timezone=UTC&limit=0${set.query}`);
  if (!got.length) throw new Error(`Energinet sent no rows for ${set.name}`);
  const rows = new Map(whole ? [] : t.rows);
  for (const r of got) rows.set(r[set.time] + '|' + (r.PriceArea || ''), r);
  t.rows = rows; t.at = Date.now(); if (whole) { t.fullAt = t.at; t.from = from; }
}
// The rows of a dataset from needFrom on. If a refresh fails and older rows cover the time, they are used and marked stale.
function load(key, needFrom) {
  const set = SETS[key], t = (tables[key] ||= { rows: new Map(), from: Infinity, at: 0, fullAt: 0, p: null, pFrom: Infinity });
  const done = stale => ({ rows: [...t.rows.values()], stale });
  if (t.from <= needFrom && Date.now() - t.at < set.ttl) return Promise.resolve(done(false));
  if (!t.p || t.pFrom > needFrom) {   // callers share a fetch that is already running
    t.pFrom = needFrom;
    const p = t.p = refresh(t, set, needFrom).finally(() => { if (t.p === p) t.p = null; });
  }
  return t.p.then(() => done(false), e => { if (t.from <= needFrom && t.rows.size) { console.warn('dk:', e.message); return done(true); } throw e; });
}

// ---------- the 5-minute balance
const ZONES = { _DK1: 'DK1', _DK2: 'DK2' };
const PRODUCTION = ['ProductionLt100MW', 'ProductionGe100MW', 'OffshoreWindPower', 'OnshoreWindPower', 'SolarPower'];
const EXCHANGE = {   // positive = into the zone
  DK1: ['ExchangeGreatBelt', 'ExchangeGermany', 'ExchangeNetherlands', 'ExchangeGreatBritain', 'ExchangeNorway', 'ExchangeSweden'],
  DK2: ['ExchangeGreatBelt', 'ExchangeGermany', 'ExchangeSweden', 'BornholmSE4'],   // Bornholm's cable to Sweden is a column of its own
};
// The newest quarter-hour starting at or before `want` (at most three hours before it) for which all three 5-minute
// samples of both zones are complete, as the mean of the three
function latestQuarter(rows, want) {
  const at = new Map(rows.map(r => [rowTime(r.Minutes5UTC) + '|' + r.PriceArea, r]));
  for (let q = Math.floor(want / QH) * QH; q >= want - 3 * HOUR; q -= QH) {
    const mean = {};
    const complete = Object.values(ZONES).every(area => {
      const s = [0, 1, 2].map(i => at.get(q + i * 5 * MIN + '|' + area)), fields = [...PRODUCTION, ...EXCHANGE[area]];
      if (!s.every(r => r && fields.every(f => num(r[f]) != null))) return false;
      mean[area] = Object.fromEntries(fields.map(f => [f, (s[0][f] + s[1][f] + s[2][f]) / 3]));
      return true;
    });
    if (complete) return { t: q, mean };
  }
  return null;
}
// The hourly fuel mix used to divide the 5-minute thermal figure. Waste is counted as Other, biogas as Biomass.
const FUEL_COLUMNS = { Gas: ['FossilGas'], Coal: ['FossilHardCoal'], Oil: ['FossilOil'], Biomass: ['Biomass', 'Biogas'], Other: ['Waste'], Hydro: ['HydroPower'] };
function fuelShares(rows, area, t) {
  const mine = rows.filter(r => r.PriceArea === area && rowTime(r.TimeUTC) <= t && t - rowTime(r.TimeUTC) <= DAY).sort((a, b) => rowTime(b.TimeUTC) - rowTime(a.TimeUTC));
  for (const r of mine) {
    const mw = Object.entries(FUEL_COLUMNS).map(([fuel, cols]) => [fuel, cols.reduce((s, c) => s + Math.max(0, num(r[c]) || 0), 0)]);
    const total = mw.reduce((s, [, v]) => s + v, 0);
    if (total > 0) return { at: rowTime(r.TimeUTC), shares: mw.map(([f, v]) => [f, v / total]) };
  }
  return null;
}

// ---------- output per station: ENTSO-E Transparency Platform, 16.1.A (Energinet's own publication; reuse allowed with the source
// named), generating units of 100 MW or more, published about a day after the event, so only past moments have it. geo.a73
// (scripts/build_dk.mjs) names the station for a unit whose EIC code is not itself a station's id. Not entsoe.units():
// that adds a pumped-storage unit's consumption series to its output.
let places = null;
async function stationOutput(t, failed) {
  const none = { units: {}, unitsAt: null };
  if (!hasToken() || Date.now() - t < 6 * HOUR) return none;
  places ||= (g => ({ ids: new Set(g.units.map(u => u[0])), a73: g.a73 || {} }))(JSON.parse(fs.readFileSync(new URL('../data/geo-dk.json', import.meta.url), 'utf8')));
  const day = Math.floor(t / (24 * HOUR)) * 24 * HOUR, stamp = ms => new Date(ms).toISOString().replace(/[-:T]/g, '').slice(0, 12);
  const got = series(`documentType=A73&processType=A16&in_Domain=${DK_CONTROL_AREA}&periodStart=${stamp(day)}&periodEnd=${stamp(day + 24 * HOUR)}`, Date.now() - t > 6 * 24 * HOUR ? 6 * HOUR : HOUR);
  let timer, all;
  try {   // a slow reply is left to finish behind: the client keeps it for the next request
    all = await Promise.race([got, new Promise((_, no) => { timer = setTimeout(no, 15000, new Error('ENTSO-E unit output is slow')); })]);
  } catch (e) { failed.push(e.message); got.catch(() => {}); return none; } finally { clearTimeout(timer); }
  const units = {};
  let unitsAt = null;
  for (const s of all) {
    const id = places.a73[s.unit] || s.unit, p = s.in && places.ids.has(id) ? latest(s.points, t) : null;   // no "in" side: consumption
    if (!p || t - p[0] >= s.step) continue;
    units[id] = (units[id] || 0) + Math.max(0, p[1]);
    unitsAt = unitsAt === null ? p[0] : Math.min(unitsAt, p[0]);
  }
  for (const id in units) units[id] = Math.round(units[id]);
  return { units, unitsAt };
}

async function denmark(want) {
  const now = Date.now(), t0 = want ?? now, base = Math.floor(t0 / QH) * QH;
  const five = await load('five', base - 3 * HOUR);
  const q = latestQuarter(five.rows, t0);
  if (!q) throw Object.assign(new Error('no Danish data near that time'), { code: 502 });
  let partial = five.stale;
  // the other datasets add to the balance; a failure leaves their part out and the reply is not kept
  const extra = (key, from) => load(key, from).then(x => { partial ||= x.stale; return x.rows; }, e => { console.warn('dk:', e.message); partial = true; return []; });
  const [hourly, co2Rows, daRows, imbRows] = await Promise.all([
    extra('hourly', q.t - DAY), extra('co2', q.t), extra('dayAhead', q.t - 50 * HOUR), extra('imbalance', q.t - 50 * HOUR)]);

  const zones = {}, natGen = {}, splitAt = [];
  let natDemand = 0, noSplit = false;
  for (const [z, area] of Object.entries(ZONES)) {
    const m = q.mean[area], pos = f => Math.max(0, m[f]);
    const demand = [...PRODUCTION, ...EXCHANGE[area]].reduce((s, f) => s + m[f], 0);
    const thermal = pos('ProductionLt100MW') + pos('ProductionGe100MW');
    const gen = { Wind: pos('OffshoreWindPower') + pos('OnshoreWindPower'), Solar: pos('SolarPower') };
    const split = fuelShares(hourly, area, q.t);
    if (split) { splitAt.push(split.at); for (const [fuel, share] of split.shares) if (share > 0) gen[fuel] = thermal * share; }
    else { noSplit = true; gen.Other = thermal; }
    for (const f in gen) { natGen[f] = (natGen[f] || 0) + gen[f]; gen[f] = r1(gen[f]); }
    natDemand += demand;
    zones[z] = { demand: r1(demand), gen, charge: 0, est: true };
  }
  for (const f in natGen) natGen[f] = r1(natGen[f]);

  const dk1 = q.mean.DK1, dk2 = q.mean.DK2;
  const border = (zone, to, mw) => ({ zone, to, mw: r1(mw), kind: 'metered' });
  const borders = [
    border('_DK1', 'DE', dk1.ExchangeGermany), border('_DK1', 'NL', dk1.ExchangeNetherlands), border('_DK1', 'NO', dk1.ExchangeNorway), border('_DK1', 'SE', dk1.ExchangeSweden),
    border('_DK2', 'DE', dk2.ExchangeGermany), border('_DK2', 'SE', dk2.ExchangeSweden + dk2.BornholmSE4),
  ];
  const viking = dk1.ExchangeGreatBritain;   // not a border here: the map has Viking Link from Elexon
  const netImport = r1(borders.reduce((s, b) => s + b.mw, 0));   // every border but Viking Link, which Elexon meters (docs/COUNTRY.md)
  const co2 = co2Rows.filter(r => { const t = rowTime(r.Minutes1UTC); return t >= q.t && t < q.t + QH && num(r.CO2Emission) != null; }).map(r => r.CO2Emission);

  const series = (rows, field, row) => Object.fromEntries(Object.entries(ZONES).map(([z, area]) => [z,
    rows.filter(r => r.PriceArea === area && num(r[field]) != null && rowTime(r.TimeUTC) >= q.t - 50 * HOUR && rowTime(r.TimeUTC) <= q.t + 26 * HOUR)
      .map(r => row(rowTime(r.TimeUTC), r[field])).sort((a, b) => a[0] - b[0])]).filter(([, list]) => list.length));

  const clock = ms => new Date(ms).toISOString().slice(11, 16) + ' UTC';
  const notes = ['Zone demand is worked out from Energinet\'s 5-minute balance (production plus net imports, including grid losses), averaged over the quarter-hour.'];
  if (splitAt.length) notes.push(`The 5-minute data gives power station output as one figure; it is divided into fuels by Energinet's hourly mix for the hour from ${clock(Math.min(...splitAt))} (estimated). Waste is shown as Other, biogas as Biomass.`);
  if (noSplit) notes.push('No hourly fuel mix is available for part of Denmark, so power station output there is shown as Other.');
  notes.push(`Viking Link: DK1 ${viking >= 0 ? 'imported' : 'exported'} ${Math.round(Math.abs(viking))} MW ${viking >= 0 ? 'from' : 'to'} Britain. It counts in DK1's demand but not in Denmark's net import or borders here, as the map takes that cable from Elexon.`);

  const failed = [], stations = await stationOutput(q.t, failed), metered = Object.keys(stations.units).length > 0;
  if (failed.length) { console.warn('dk:', failed[0]); partial = true; }
  if (metered) notes.push('Output per station is metered for units of 100 MW or more (ENTSO-E); smaller ones share what is left by capacity.');

  const reply = {
    t: q.t, source: 'Energinet (www.energidataservice.dk), CC BY 4.0' + (metered ? '; ENTSO-E Transparency Platform' : ''), zones,
    national: { demand: r1(natDemand), gen: natGen, netImport, co2: co2.length ? Math.round(co2.reduce((s, v) => s + v, 0) / co2.length) : null },
    borders,
    internal: [['_DK1', '_DK2', r1(dk2.ExchangeGreatBelt)]],   // Great Belt link
    prices: series(daRows, 'DayAheadPriceEUR', (t, p) => [t, p]),
    imbalances: series(imbRows, 'ImbalancePriceEUR', (t, p) => [t, p, p]),
    ...stations, notes,
  };
  return { reply, partial };
}

// ---------- replies: past moments kept 6 hours, live and recent ones 4 minutes; failures and partial replies not kept
const cache = new Map();
let lastLive = null;
export async function respond(t) {
  const key = t == null ? 'live' : String(Math.floor(t / QH) * QH), now = Date.now();
  for (const [k, e] of cache) if (now - e.at >= e.ttl) cache.delete(k);
  let e = cache.get(key);
  if (!e) {
    const ttl = key !== 'live' && Number(key) < now - 3 * HOUR ? 6 * HOUR : 4 * MIN;
    e = { at: now, ttl };
    e.p = denmark(t == null ? null : Number(key)).then(
      x => { if (x.partial) cache.delete(key); if (key === 'live') lastLive = x.reply; return x.reply; },
      err => { cache.delete(key); throw Object.assign(new Error(err.message), { code: 502 }); });
    cache.set(key, e);
  }
  if (key !== 'live' || !lastLive) return e.p;
  // a slow or failed refresh of the live figures: answer with the last good ones and let the refresh finish behind
  const last = lastLive;
  let timer; const slow = new Promise(r => { timer = setTimeout(r, 4000, last); });
  return Promise.race([e.p, slow]).catch(() => last).finally(() => clearTimeout(timer));
}

// Day-ahead prices for another area Energinet publishes beside Denmark's (NO2, for server/no.mjs): from this module's own
// table, so the rate-limited service is asked once for both countries. [start ms, €/MWh], from..to.
export async function dayAheadFor(area, from, to) {
  const { rows } = await load('dayAhead', from);
  return rows.filter(r => r.PriceArea === area && num(r.DayAheadPriceEUR) != null).map(r => [rowTime(r.TimeUTC), Math.round(r.DayAheadPriceEUR * 100) / 100])
    .filter(r => r[0] >= from && r[0] <= to).sort((x, y) => x[0] - y[0]);
}
