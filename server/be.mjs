// Belgium's live figures (docs/COUNTRY.md), served at /api/be. One zone, _BE.
// Source: Elia, the Belgian transmission system operator. Open data under the Elia Open Data Licence (CC BY 4.0),
// https://opendata.elia.be. Day-ahead prices come from the feed behind Elia's own website (griddata.elia.be; no licence
// stated for it). Output per station: ENTSO-E Transparency Platform (below).
// ENTSO-E's load and generation for Belgium are not used: tried in December 2026 over 190 hours they balanced no better
// than Elia's open data (median gap 5.6% of load), and its generation is hourly and about as late.
//
// Elia's "near real-time" datasets hold only the current Belgian day; each has a "historical" twin for earlier days that
// is filled later. Both are asked and merged. Typical lags: load 50 min, borders 25 min, wind 35 min, solar 20 min,
// generation by fuel 2.5 hours (sometimes much longer).

import fs from 'node:fs';
import { hasToken, EIC, series, latest } from './entsoe.mjs';

const ELIA = 'https://opendata.elia.be/api/explore/v2.1/catalog/datasets/';
const DAY_AHEAD = 'https://griddata.elia.be/eliabecontrols.prod/interface/Interconnections/daily/auctionresultsqh/';
const QH = 900000, H = 3600000;
const BORDERS = { France: 'FR', Netherlands: 'NL', Germany: 'DE', Luxembourg: 'LU' };   // Britain (Nemo Link) is Elexon's

const iso = ms => new Date(ms).toISOString().slice(0, 19) + 'Z';
const num = v => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const round = v => Math.round(v);
const brusselsDay = ms => new Date(ms).toLocaleDateString('sv-SE', { timeZone: 'Europe/Brussels' });
const nap = ms => new Promise(r => setTimeout(r, ms));
const bad = msg => Object.assign(new Error(msg), { code: 502 });

async function getJson(url) {   // one retry
  for (let i = 0; ; i++) {
    try {
      const r = await fetch(url, { headers: { Accept: 'application/json', 'User-Agent': 'power-flow map' }, signal: AbortSignal.timeout(20000) });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const j = await r.json();
      if (!Array.isArray(j)) throw new Error('unexpected reply');
      return j;
    } catch (e) { if (i) throw new Error(`${e.message} from ${url.split('?')[0]}`); await nap(1000); }
  }
}

// Rows of a historical dataset and its near real-time twin between two moments, the near real-time row winning.
// sets: [[dataset, value column], ...], historical first. keys: further columns that tell rows of one moment apart.
// A failed request is noted in `failed`; it throws only if both fail.
async function merged(sets, from, to, keys, failed, extra = '') {
  const got = await Promise.allSettled(sets.map(([ds, col]) => getJson(`${ELIA}${ds}/exports/json?` + new URLSearchParams({
    where: `datetime >= date'${iso(from)}' and datetime <= date'${iso(to)}'${extra}`,
    select: ['datetime', ...keys, `${col} as v`].join(',') }))));
  const rows = new Map();
  for (const g of got) {
    if (g.status === 'rejected') { failed.push(g.reason.message); continue; }
    for (const r of g.value) {
      if (num(r.v) === null) continue;
      const t = Date.parse(r.datetime), k = [t, ...keys.map(c => String(r[c]).toLowerCase().replace(/\s/g, ''))].join('|');
      rows.set(k, { ...r, t });
    }
  }
  if (got.every(g => g.status === 'rejected')) throw bad(got[0].reason.message);
  return [...rows.values()];
}
const optional = (p, failed) => p.catch(e => { failed.push(e.message); return []; });
const byTime = rows => { const m = new Map(); for (const r of rows) (m.get(r.t) || m.set(r.t, []).get(r.t)).push(r); return m; };

// Elia's fuel names (the publication name, and ENTSO-E's where that is finer) -> the map's
function fuelName(pub, entsoe) {
  if (entsoe === 'Waste') return 'Biomass';
  if (entsoe === 'Fossil Oil' || /liquid/i.test(pub)) return 'Oil';
  if (pub === 'Natural Gas') return 'Gas';
  if (pub === 'Nuclear') return 'Nuclear';
  if (pub === 'Water') return 'Hydro';
  if (/^Wind/.test(pub)) return 'Wind';
  if (pub === 'Solar') return 'Solar';
  if (pub === 'Biofuels') return 'Biomass';
  if (/storage|batter/i.test(pub)) return 'Storage';
  return 'Other';
}
const CORE = ['Fossil Gas', 'Nuclear', 'Biomass', 'Solar', 'Wind Onshore', 'Wind Offshore'];   // a quarter-hour without all of these is still being written

// Generation by fuel (ods201 holds all history): the latest complete quarter-hour at or before t, up to 36 hours back
async function generation(t, failed) {
  const rows = await optional(getJson(`${ELIA}ods201/exports/json?` + new URLSearchParams({
    where: `datetime >= date'${iso(t - 36 * H)}' and datetime <= date'${iso(t)}'`, select: 'datetime,fueltypeentsoe,fueltypepublication,generatedpower' })), failed);
  const m = byTime(rows.map(r => ({ ...r, t: Date.parse(r.datetime) })));
  const at = [...m.keys()].sort((a, b) => b - a).find(k => CORE.every(f => m.get(k).some(r => r.fueltypeentsoe === f && num(r.generatedpower) !== null)));
  if (at === undefined) return null;
  const gen = {}; let charge = 0;
  for (const r of m.get(at)) {
    const v = num(r.generatedpower); if (v === null) continue;
    const f = fuelName(r.fueltypepublication, r.fueltypeentsoe);
    if (v < 0) { if (f === 'Hydro' || f === 'Storage') charge -= v; continue; }   // pumping or battery charging, if Elia shows it
    gen[f] = (gen[f] || 0) + v;
  }
  return { at, gen, charge };
}

// Wind (all regions, on- and offshore: ods031/ods086) and solar (the national total: ods209/ods210) for one quarter-hour
async function windAndSolar(t, failed) {
  const [w, s] = await Promise.all([
    optional(merged([['ods031', 'measured'], ['ods086', 'realtime']], t, t, ['region', 'offshoreonshore', 'gridconnectiontype'], failed), failed),
    optional(merged([['ods209', 'measured_upscaled'], ['ods210', 'measured']], t, t, ['region', 'gridconnectiontype'], failed, " and region = 'Belgium' and gridconnectiontype = 'Total'"), failed),
  ]);
  return { Wind: w.length >= 5 ? w.reduce((a, r) => a + r.v, 0) : null, Solar: s.length ? s[0].v : null };   // five region/connection rows
}

async function dayAhead(t, failed) {
  const days = new Set(); for (let x = t - 50 * H; x < t + 26 * H; x += 12 * H) days.add(brusselsDay(x)); days.add(brusselsDay(t + 26 * H));
  const got = await Promise.all([...days].map(d => optional(getJson(DAY_AHEAD + d), failed)));   // an unpublished day is an empty list
  return got.flat().filter(r => r.isVisible !== false && num(r.price) !== null).map(r => [Date.parse(r.dateTime), r.price])
    .filter(r => r[0] >= t - 50 * H && r[0] <= t + 26 * H).sort((a, b) => a[0] - b[0]);
}

// ---------- output per station: ENTSO-E Transparency Platform, 16.1.A (Elia's own publication; reuse allowed with the source
// named), generating units of 100 MW or more, published three to five days after the event, so only past moments have it. geo.a73
// (scripts/build_be.mjs) names the station for a unit whose EIC code is not itself a station's id. Not entsoe.units():
// that adds a pumped-storage unit's consumption series to its output.
let places = null;
async function stationOutput(t, failed) {
  const none = { units: {}, unitsAt: null };
  if (!hasToken() || Date.now() - t < 6 * H) return none;
  places ||= (g => ({ ids: new Set(g.units.map(u => u[0])), a73: g.a73 || {} }))(JSON.parse(fs.readFileSync(new URL('../data/geo-be.json', import.meta.url), 'utf8')));
  const day = Math.floor(t / (24 * H)) * 24 * H, stamp = ms => new Date(ms).toISOString().replace(/[-:T]/g, '').slice(0, 12);
  const got = series(`documentType=A73&processType=A16&in_Domain=${EIC._BE}&periodStart=${stamp(day)}&periodEnd=${stamp(day + 24 * H)}`, Date.now() - t > 6 * 24 * H ? 6 * H : H);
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

async function build(asked) {
  const failed = [], base = Math.floor(asked / QH) * QH;
  const [loadRows, flowRows] = await Promise.all([
    merged([['ods001', 'totalload'], ['ods002', 'measured']], base - 3 * H, base, [], failed),
    merged([['ods026', 'physicalflowatborder'], ['ods160', 'physicalflowatborder']], base - 3 * H, base, ['controlarea'], failed),
  ]);
  const load = byTime(loadRows), flows = byTime(flowRows);
  const t = [...load.keys()].sort((a, b) => b - a).find(k => Object.keys(BORDERS).every(c => (flows.get(k) || []).some(r => r.controlarea === c)));
  if (t === undefined) throw bad('no Elia load and border flows in the three hours before ' + iso(asked));

  const demand = load.get(t)[0].v;
  // Elia counts a positive flow as export from Belgium; the map counts into the zone
  const borders = Object.entries(BORDERS).map(([area, to]) => ({ zone: '_BE', to, mw: round(-flows.get(t).find(r => r.controlarea === area).v), kind: 'metered' }));
  const netImport = borders.reduce((s, b) => s + b.mw, 0);
  const gbRow = flows.get(t).find(r => /^united ?kingdom$/i.test(r.controlarea)), gbIn = gbRow ? round(-gbRow.v) : null;

  const [g, prices, imbRows, stations] = await Promise.all([
    generation(t, failed),
    dayAhead(t, failed),
    optional(merged([['ods134', 'imbalanceprice'], ['ods162', 'imbalanceprice']], t - 50 * H, t + 26 * H, [], failed), failed),
    stationOutput(t, failed),
  ]);
  // Belgium has one imbalance price: the same whether a party is long or short
  const imbalances = imbRows.sort((a, b) => a.t - b.t).map(r => [r.t, r.v, r.v]);

  const notes = [], clock = ms => `${iso(ms).slice(11, 16)} UTC${iso(ms).slice(0, 10) === iso(t).slice(0, 10) ? '' : ' on ' + iso(ms).slice(0, 10)}`;
  let gen = null, charge = 0, est = false;
  if (g) {
    gen = { ...g.gen }; charge = g.charge;
    if (g.at < t) {
      est = true;
      const now = await windAndSolar(t, failed), fresh = ['Wind', 'Solar'].filter(f => now[f] !== null), old = ['Wind', 'Solar'].filter(f => now[f] === null);
      for (const f of fresh) gen[f] = now[f];
      notes.push(`${fresh.length ? `${fresh.join(' and ')} ${fresh.length > 1 ? 'are' : 'is'} Elia's regional figures for ${clock(t)}; the other fuels` : 'All fuels'} are from Elia's latest generation-by-fuel figures, at ${clock(g.at)}${old.length && fresh.length ? ` (so is ${old.join(' and ')}, not yet published for ${clock(t)})` : ''}.`);
    }
    for (const f in gen) gen[f] = Math.max(0, round(gen[f]));   // a still wind farm can read a few MW below zero
    charge = round(charge);
  } else notes.push('No generation by fuel from Elia for the 36 hours before this time (not published, or the request failed).');

  if (gbIn !== null) notes.push(`The Nemo Link to Great Britain (${Math.abs(gbIn)} MW ${gbIn >= 0 ? 'into' : 'out of'} Belgium, Elia) is metered by Elexon and is not counted in these borders or in net import.`);
  if (gen) {
    const gap = round(Object.values(gen).reduce((s, v) => s + v, 0) - charge - demand + netImport);
    if (Math.abs(gap) > 0.05 * demand) {
      const rest = gap + (gbIn || 0);
      notes.push(`These figures do not balance: supply less demand is ${gap} MW (${(100 * gap / demand).toFixed(1)}% of demand). ${gbIn !== null ? `Counting the Nemo Link it is ${rest} MW. ` : ''}`
        + (rest < 0 ? "Probably Elia's total load counts local generation that its by-fuel figures do not cover" : 'Probably pumped-storage and battery charging, which Elia does not show in these figures')
        + (est ? ', and the older fuel figures may have changed since.' : '.'));
    }
    if (!charge) notes.push("Elia's generation figures show no pumping or battery charging, so none is given.");
  }

  const metered = Object.keys(stations.units).length > 0;
  if (metered) notes.push('Output per station is metered for units of 100 MW or more (ENTSO-E); smaller ones share what is left by capacity.');

  const reply = {
    t, source: 'Elia (open data, CC BY 4.0)' + (metered ? ', ENTSO-E Transparency Platform' : ''),
    zones: { _BE: { demand: round(demand), gen, charge, ...(est ? { est: true } : {}) } },
    national: { demand: round(demand), gen, netImport, co2: null },
    borders,
    prices: prices.length ? { _BE: prices } : {},
    imbalances: imbalances.length ? { _BE: imbalances } : {},
    ...stations,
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
    e.p = build(live ? now : t).then(({ reply, partial }) => {
      entry.done = true;
      if (partial.length) { console.warn('be:', [...new Set(partial)].join('; ')); drop(); }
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
