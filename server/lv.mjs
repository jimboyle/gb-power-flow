// Latvia's figures, live and past (docs/COUNTRY.md), served at /api/lv. One zone, _LV.
//   Production, consumption,  AST (Augstsprieguma tikls), the Latvian transmission system operator, the JSON behind the
//   net exchange, flows       charts on www.ast.lv, no key. No licence statement found; the pages say "(c) Augstsprieguma
//                             tikls AS" and that the information is for informational and educational purposes only.
//     live    ajax/charts/energosystem (state of the system now) and ajax/charts/imports-exports (EE, LT, RU now)
//     past    ajax/charts/consumptions-daily and generations-daily: a day at a time, hourly (10-minute for today)
//   Day-ahead prices,         ENTSO-E Transparency Platform (12.1.D and 16.1.A), through server/entsoe.mjs; reuse allowed
//   per-station output        with the source named. Per-station output comes about half a day late: past times only.
//   Imbalance prices          Baltic Transparency Dashboard, run by Elering, AST and Litgrid
//                             (api-baltic.transparency-dashboard.eu; licence not checked)
// AST also has ajax/charts/production and consumption (?countryCode=LV). They are not used: they are hourly, were more
// than an hour behind when compared, and the daily series above are fresher.
// AST publishes no history of the flow on each border, so a past reply has the net exchange but no borders.
import https from 'node:https';
import fs from 'node:fs';
import { dayAhead as entsoePrices, series, latest, EIC } from './entsoe.mjs';

const AST = 'https://www.ast.lv/en/ajax/charts';
const BALTIC = 'https://api-baltic.transparency-dashboard.eu/api/v1/export';
const NEIGHBOURS = [['estonia', '_EE', true], ['lithuania', '_LT', true], ['russia', 'RU', false]];   // [AST's name, to, required]
const MIN = 60000, TEN = 10 * MIN, QH = 15 * MIN, H = 60 * MIN;

const sleep = ms => new Promise(r => setTimeout(r, ms));
const sum = a => a.reduce((s, v) => s + v, 0);
const bad = msg => Object.assign(new Error(msg), { code: 502 });
const iso = ms => new Date(ms).toISOString();
const clock = ms => iso(ms).slice(11, 16) + ' UTC';
const HEADERS = { 'User-Agent': 'Mozilla/5.0 (power-flow map)', Accept: 'application/json' };

// AST's front end (Cloudflare) answered 403 to Node's fetch() and 200 to node:https with the same headers, so AST is
// read with node:https
const plain = url => new Promise((resolve, reject) => {
  https.get(url, { headers: HEADERS, signal: AbortSignal.timeout(12000) }, r => {
    let body = '';
    r.setEncoding('utf8');
    r.on('data', c => { body += c; }).on('error', reject).on('end', () => {
      if (r.statusCode !== 200) return reject(new Error('HTTP ' + r.statusCode));
      try { resolve(JSON.parse(body)); } catch (e) { reject(e); }
    });
  }).on('error', reject);
});
const web = async url => {
  const r = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(12000) });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
};
async function get(url, read = web) {   // one retry; both tries fit inside the page's 30 s
  let why;
  for (let i = 0; i < 2; i++) {
    if (i) await sleep(1000);
    try { return await read(url); } catch (e) { why = e.message; }
  }
  throw new Error(`${new URL(url).host}: ${why}`);
}

// ---------- AST's clock is Latvian local time
const riga = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Riga', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
const wall = ms => Date.parse(riga.format(ms).replace(' ', 'T') + 'Z');
const localDay = ms => riga.format(ms).slice(0, 10);
function fromLocal(text) {   // "05/12/2026 02:18:01"
  const m = /^(\d\d)\/(\d\d)\/(\d{4}) (\d\d:\d\d:\d\d)$/.exec(text || ''), as = m ? Date.parse(`${m[3]}-${m[2]}-${m[1]}T${m[4]}Z`) : NaN;
  if (!Number.isFinite(as)) return NaN;
  const first = as - (wall(as) - as);
  return as - (wall(first) - first);
}

const number = v => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
// the figures a moment needs, by AST's English names. "net" is net exchange, positive for export.
const NEEDED = ['demand', 'total', 'hydro', 'thermal', 'wind', 'small'];
const complete = r => NEEDED.every(k => r[k] !== null && r[k] !== undefined) && r.demand > 0;

// ---------- live: AST's state of the system, and its flows with each neighbour. The flows carry no time of their own; the
// page shows them under the system state's "Updated" time.
async function snapshot() {
  const [state, map] = await Promise.all([get(`${AST}/energosystem`, plain), get(`${AST}/imports-exports`, plain)]);
  if (!Array.isArray(state)) throw new Error('AST system state: unexpected reply');
  const row = label => state.find(r => r.label?.trim() === label);
  const val = label => number(row(label)?.value);
  const r = {
    at: fromLocal(row('Consumption')?.updated), demand: val('Consumption'), total: val('Generation'), net: val('Balance'),
    hydro: val('Hydro'), thermal: val('Thermo'), wind: val('Wind'), small: val('Other'), solarForecast: val('Solar Power Forecast - BRP'),
  };
  if (!complete(r) || !(Date.now() - r.at < 3 * H)) throw new Error('AST has no current, complete system state');
  const borders = [];
  for (const [name, to, required] of NEIGHBOURS) {
    const f = map?.[name], mw = number(f?.value), out = String(f?.is_export).toUpperCase();
    if (mw === null || (out !== 'TRUE' && out !== 'FALSE')) {
      if (required) throw new Error(`AST has no current flow for ${name}`);
      continue;
    }
    borders.push({ zone: '_LV', to, mw: Math.round(out === 'TRUE' ? -Math.abs(mw) : Math.abs(mw)) || 0, kind: 'metered' });   // MW into Latvia
  }
  return { ...r, borders };
}

// ---------- past: AST's series for one Latvian calendar day, as {time: figures}
async function fetchDay(date) {
  const url = kind => `${AST}/${kind}-daily?${kind}Date=${date}&${kind}DateTo=${date}`;
  const [use, make] = await Promise.all([get(url('consumptions'), plain), get(url('generations'), plain)]);
  if (!Array.isArray(use) || !Array.isArray(make)) throw new Error('AST daily series: unexpected reply');
  const rows = new Map();
  const take = (list, names) => {
    for (const series of list) {
      const key = names[series.name?.trim()];
      if (!key) continue;
      for (const p of series.data || []) {
        if (!rows.has(p.x)) rows.set(p.x, { at: p.x });
        rows.get(p.x)[key] = number(p.y);
      }
    }
  };
  take(use, { Consumption: 'demand', Generation: 'total', 'Net exchange': 'net' });
  take(make, { Hydro: 'hydro', Thermal: 'thermal', Wind: 'wind', Other: 'small', 'Solar Power Forecast - BRP': 'solarForecast' });
  return [...rows.values()].filter(complete);
}
// A finished day is kept for good: it ended over three hours ago with at least 23 readings, or over two days ago with
// any. Other days are kept 4 minutes. Concurrent callers share one fetch; failures are not kept.
const days = new Map();
function day(date) {
  const held = days.get(date);
  if (held && (held.final || Date.now() - held.at < 4 * MIN)) return held.p;
  const entry = { at: Date.now(), final: false };
  days.set(date, entry);
  return (entry.p = fetchDay(date).then(rows => {
    const over = n => localDay(Date.now() - n * H) > date;
    entry.final = (over(3) && rows.length >= 23) || (over(48) && rows.length > 0);
    return rows;
  }, e => { if (days.get(date) === entry) days.delete(date); throw e; }));
}

// ---------- prices. Each table is fetched no more often than `ttl`; if a refresh fails, the last good table is used and
// the failure is noted in `failed`.
function table(ttl, load) {
  let at = 0, rows = null, busy = null;
  return failed => {
    if (rows && Date.now() - at < ttl) return Promise.resolve(rows);
    busy ||= load().then(v => { rows = v; at = Date.now(); return v; }).finally(() => { busy = null; });
    return busy.catch(e => { failed.push(e.message); return rows || []; });
  };
}
// Day-ahead, Latvia, €/MWh, around the time `at`
async function dayAheadAround(at) {
  const rows = await soon(entsoePrices(EIC._LV, at - 54 * H, at + 28 * H));
  if (!rows.length) throw new Error('ENTSO-E gave no Latvian day-ahead prices');
  return rows;
}
// ---------- per-station output: ENTSO-E Transparency Platform, 16.1.A (document A73), generating units of 100 MW and over.
// Pļaviņas is left out: ENTSO-E has only one of its generators (92 of 894 MW).
// Station name in data/geo-lv.json -> the EICs of its generating units, matched by the unit names ENTSO-E gives.
export const UNITS = {
  'Riga TEC-2, block 1': ['43W-RTEC-2-GG1-B', '43W-RTEC-2-TG1-K'],   // "Block-1, Gas Turbine, RTEC2" and its steam turbine
  'Riga TEC-2, block 2': ['43W-RTEC-2-GG2-8', '43W-RTEC-2-TG2-H'],
};
let ids = null;
const idOf = name => (ids ||= Object.fromEntries(JSON.parse(fs.readFileSync(new URL('../data/geo-lv.json', import.meta.url), 'utf8')).units.map(u => [u[5], u[0]])))[name];
// series() is read directly: entsoe.units() also takes in the consumption series (pumping), at the same times as output.
// A station counts only when every one of its units has a figure in the two hours up to t.
async function metered(t) {
  const day = 864e5, stamp = ms => new Date(ms).toISOString().replace(/[-:T]/g, '').slice(0, 12);
  const none = { units: {}, unitsAt: null };
  if (t > Date.now() - 6 * 36e5) return none;   // published the day after
  const days = [...new Set([t - 2 * 36e5, t].map(x => Math.floor(x / day) * day))];
  const all = (await Promise.all(days.map(d => series(`documentType=A73&processType=A16&in_Domain=${EIC._LV}&periodStart=${stamp(d)}&periodEnd=${stamp(d + day)}`,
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
// Imbalance price by quarter-hour: the final figure where there is one, else the preliminary. Latvia has a single price,
// the same whether a party is long or short.
async function imbalanceAround(at) {
  const stamp = t => iso(t).slice(0, 16);
  const d = (await get(`${BALTIC}?id=imbalance_prices&start_date=${stamp(at - 54 * H)}&end_date=${stamp(at + H)}&output_time_zone=UTC&output_format=json`))?.data;
  const col = label => d?.columns?.find(c => c.group_level_0 === 'Latvia' && c.label === label)?.index;
  const final = col('Final'), early = col('Preliminary');
  if (final === undefined || early === undefined) throw new Error('Baltic dashboard: no Latvian imbalance columns');
  return d.timeseries.map(r => [Date.parse(r.from), r.values[final] ?? r.values[early]]).filter(r => Number.isFinite(r[1])).map(([t, v]) => [t, v, v]);
}
const dayAhead = table(20 * MIN, () => dayAheadAround(Date.now()));
const imbalance = table(5 * MIN, () => imbalanceAround(Date.now()));

// ---------- one reply, from a reading of AST's figures: the live snapshot (with borders) or a moment of a day's series
function build(r, price, imb, failed, station = { units: {}, unitsAt: null }) {
  const t = Math.floor(r.at / QH) * QH;
  // AST's total can be more than its four types add to. The remainder is real output under no type, so it goes in Other.
  const rest = r.total - (r.hydro + r.thermal + r.wind + r.small);
  const raw = { Hydro: r.hydro, Gas: r.thermal, Wind: r.wind, Other: r.small + Math.max(0, rest) };
  const negative = Object.keys(raw).filter(f => Math.round(raw[f]) < 0);
  const gen = Object.fromEntries(Object.entries(raw).map(([f, v]) => [f, Math.max(0, Math.round(v))]));
  const demand = Math.round(r.demand), made = sum(Object.values(gen));
  const borders = r.borders || [];
  const netImport = r.borders ? sum(borders.map(b => b.mw)) : r.net === null || r.net === undefined ? null : Math.round(-r.net) || 0;

  const notes = [
    r.borders
      ? `Production, consumption and flows are the Latvian grid operator AST's real-time readings at ${clock(r.at)}. The flows carry no time of their own.`
      : `Production, consumption and net exchange are the Latvian grid operator AST's reading at ${clock(r.at)}, from its daily series (hourly for past days).`,
    "AST's \"thermal\" is shown as Gas; it is not split by fuel.",
    `Other is AST's figure for small power stations (${Math.round(r.small)} MW)` + (rest >= 0.5
      ? ` and ${Math.round(rest)} MW that AST counts in total generation but under no type. It appears to be mostly solar: AST publishes only forecasts for solar${r.solarForecast === null || r.solarForecast === undefined ? '' : ` (${Math.round(r.solarForecast)} MW for this time from balance responsible parties)`}.`
      : '. AST publishes only forecasts for solar, none measured.'),
    'AST gives no figure for battery charging.',
  ];
  if (rest <= -5) notes.push(`AST's generation by type adds to ${Math.round(-rest)} MW more than its total.`);
  if (negative.length) notes.push(`AST's figure for ${negative.join(' and ')} is below zero and is shown as zero.`);
  if (!r.borders) notes.push(`AST publishes no past flow for each border, so none is listed and these figures do not balance by themselves: production less consumption is ${made - demand} MW`
    + (netImport === null ? '.' : `, against AST's net exchange of ${Math.abs(netImport)} MW ${netImport > 0 ? 'import' : 'export'} over all borders together.`));
  const gap = made - demand + (netImport ?? demand - made);
  if (Math.abs(gap) > 0.05 * demand) notes.push(`AST's figures do not balance: production less consumption plus net import is ${gap} MW (${(100 * gap / demand).toFixed(1)}% of demand).`);
  if (!price.length) notes.push('Day-ahead prices could not be fetched from ENTSO-E.');
  notes.push(station.unitsAt ? `Riga TEC-2's two blocks are their units' metered output (ENTSO-E) for ${clock(station.unitsAt)}; other stations share AST's totals by capacity.`
    : 'ENTSO-E publishes per-station output about half a day late, so none is shown for this time.');
  if (!imb.length) notes.push('Imbalance prices could not be fetched from the Baltic Transparency Dashboard.');

  const within = (rows, ahead) => rows.filter(p => p[0] >= t - 50 * H && p[0] <= t + ahead).sort((a, b) => a[0] - b[0]);
  const prices = within(price, 26 * H), imbalances = within(imb, 0);
  if (failed.length) console.warn('lv:', failed.join('; '));
  return {
    partial: failed.length > 0,
    reply: {
      t, source: 'AST; ENTSO-E Transparency Platform; Baltic Transparency Dashboard',
      zones: { _LV: { demand, gen, charge: 0 } },
      national: { demand, gen, netImport, co2: null },
      borders,
      prices: prices.length ? { _LV: prices } : {},
      imbalances: imbalances.length ? { _LV: imbalances } : {},
      ...station, notes,
    },
  };
}

async function latvia() {
  const failed = [];
  const [now, price, imb] = await Promise.all([snapshot(), dayAhead(failed), imbalance(failed)]);
  return build(now, price, imb, failed);
}

// the latest reading in AST's daily series at or before `at`, at most three hours before it
async function history(at) {
  const dates = [...new Set([localDay(at - 3 * H), localDay(at)])];
  const rows = (await Promise.all(dates.map(day))).flat();
  const r = rows.filter(r => r.at <= at && r.at >= at - 3 * H && r.at <= Date.now()).sort((a, b) => b.at - a.at)[0];
  if (!r) throw new Error('AST has no complete Latvian figures in the three hours before ' + iso(at));
  const failed = [];
  const optional = p => p.catch(e => { failed.push(e.message); return []; });
  const [price, imb, station] = await Promise.all([optional(dayAheadAround(r.at)), optional(imbalanceAround(r.at)),
    soon(metered(Math.floor(r.at / QH) * QH)).catch(e => { failed.push(e.message); })]);
  return build(r, price, imb, failed, station);
}

// ---------- the live reply cache: 4 minutes (1 if a price table failed); concurrent callers share one fetch; failures not kept
let current = null, lastGood = null;
function live() {
  if (current && Date.now() - current.at < 4 * MIN) return current.p;
  const entry = current = { at: Date.now() };
  const p = latvia().then(({ reply, partial }) => {
    if (partial) entry.at -= 3 * MIN;
    entry.p = Promise.resolve(reply);   // once fresh, later callers get it directly
    return (lastGood = reply);
  }, err => { if (current === entry) current = null; throw bad(err.message); });
  const old = lastGood;
  if (!old || Date.now() - old.t > 3 * H) return (entry.p = p);
  // a slow or failed refresh answers with the last good figures and finishes behind
  let timer;
  return (entry.p = Promise.race([p, new Promise(r => { timer = setTimeout(r, 4000, old); })]).catch(() => old).finally(() => clearTimeout(timer)));
}

// ---------- past replies: kept 6 hours (4 minutes if within three hours of now, 1 if a price source failed)
const pasts = new Map();
function past(t) {
  const now = Date.now(), key = Math.floor(t / TEN) * TEN;   // AST's readings fall on ten-minute marks
  for (const [k, e] of pasts) if (now - e.at >= e.ttl) pasts.delete(k);
  let entry = pasts.get(key);
  if (entry) return entry.p;
  pasts.set(key, entry = { at: now, ttl: key < now - 3 * H ? 6 * H : 4 * MIN });
  return (entry.p = history(key).then(({ reply, partial }) => {
    if (partial) entry.ttl = MIN;
    return reply;
  }, err => { if (pasts.get(key) === entry) pasts.delete(key); throw bad(err.message); }));
}

export function respond(t) {
  if (t == null) return live();
  if (!Number.isFinite(t)) return Promise.reject(bad('not a time'));
  if (t < Math.floor(Date.now() / QH) * QH - QH) return past(t);
  // a time that is practically now gets the live reply, which has the borders, if that is not later than the time asked
  return live().then(r => (r.t <= t && t - r.t <= 3 * H ? r : past(t)), () => past(t));
}
