// Lithuania's live figures (docs/COUNTRY.md), served at /api/lt. One zone, _LT.
// Sources:
//   Litgrid, the Lithuanian transmission system operator: the chart data behind www.litgrid.eu (generation by type, load,
//     physical border flows). No key. It is undocumented, can change without notice, and no licence is
//     stated for it (Litgrid's separate Open API is CC BY 4.0, but it is not live).
//   Baltic Transparency Dashboard, run jointly by Elering, AST and Litgrid (api-baltic.transparency-dashboard.eu):
//     imbalance prices. No key; no licence statement found.
//   ENTSO-E Transparency Platform, through server/entsoe.mjs (reuse allowed with the source named): the day-ahead price
//     (12.1.D) and per-station output (16.1.A), which comes about a day late, so only past times have it.
// Typical lag: about 35 minutes. Timestamps are Lithuanian local time, taken here as the start of each quarter-hour.
// Past times work back to 30 December 2024, where Litgrid's generation by type begins (older times answer 502). On the
// autumn clock change the repeated local hour appears only once. On many days Litgrid leaves the pumped-storage column
// empty: its hydro figure then exceeds what the run-of-river plants can make, so seems to hold Kruonis output, and no
// pumping is given.

import fs from 'node:fs';
import { dayAhead as entsoePrices, series, latest, EIC } from './entsoe.mjs';

const LITGRID = 'https://www.litgrid.eu/wp-json/litgrid-sd/v1/chart-data';
const BALTIC = 'https://api-baltic.transparency-dashboard.eu/api/v1/export';
const QH = 900000, H = 3600000;
const SPLIT = Date.parse('2025-02-08T00:00:00Z');   // the Baltic grids disconnected from Belarus and Russia

const num = v => (v === '' || v == null || !Number.isFinite(+v) ? null : +v);
const sum = a => a.reduce((s, v) => s + v, 0);
const iso = ms => new Date(ms).toISOString().slice(0, 16) + 'Z';
const nap = ms => new Promise(r => setTimeout(r, ms));
const bad = msg => Object.assign(new Error(msg), { code: 502 });

// "2026-12-04 21:30" in Vilnius for a moment, and back. A local time that the spring clock change skips gives null; one
// that the autumn change repeats is read as the first of the two.
const vilnius = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Vilnius', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
const local = ms => vilnius.format(ms);
function utc(stamp) {
  const s = stamp.slice(0, 16), wall = Date.parse(s.replace(' ', 'T') + ':00Z');
  for (const off of [3 * H, 2 * H]) if (local(wall - off) === s) return wall - off;
  return null;
}

async function getJson(url) {   // one retry
  for (let i = 0; ; i++) {
    try {
      const r = await fetch(url, { headers: { Accept: 'application/json', 'User-Agent': 'power-flow map' }, signal: AbortSignal.timeout(12000) });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return await r.json();
    } catch (e) { if (i) throw bad(`${e.message} from ${url.split('?')[0]}`); await nap(1000); }
  }
}

// One Litgrid chart as a Map: moment -> { name: value or null }. `cols` gives a pattern for each column's heading, so a
// reordered table is still read correctly. The range must span two days or more: for a single past day Litgrid answers
// with a coarser table that can be empty.
async function chart(id, from, to, cols) {
  const first = local(from - 24 * H).slice(0, 10), j = await getJson(`${LITGRID}?category_id=${id}&from=${first}&to=${local(to).slice(0, 10)}`);
  const heads = j?.data?.table_headers, rows = j?.data?.table_rows;
  if (!Array.isArray(heads) || !Array.isArray(rows)) throw bad(`unexpected reply from Litgrid chart ${id}`);
  const at = Object.entries(cols).map(([name, re]) => {
    const i = heads.findIndex(h => re.test(h.name));
    if (i < 0) throw bad(`Litgrid chart ${id} has no ${name} column`);
    return [name, i];
  });
  const out = new Map();
  for (const r of rows) {
    const t = utc(r.date);
    if (t !== null) out.set(t, Object.fromEntries(at.map(([name, i]) => [name, num(r[i])])));
  }
  return out;
}

const GEN = { total: /^Actual national electricity production$/i, wind: /wind power/i, solar: /solar/i, hydro: /national hydroelectric/i,
  pumped: /pumped.storage/i, battery: /production of storage facilities/i, thermal: /thermal power plants/i, other: /other energy sources/i };
const LOAD = { load: /^Actual national electricity load$/i };
const FLOWS = { LV: /Actual flow.*Latvia/i, PL: /Actual flow.*Poland/i, SE: /Actual flow.*Sweden/i };

async function dayAhead(t) {
  const rows = await entsoePrices(EIC._LT, t - 50 * H, t + 26 * H);
  return rows.filter(r => r[0] >= t - 50 * H && r[0] <= t + 26 * H);
}

// ---------- per-station output: ENTSO-E Transparency Platform, 16.1.A (document A73), generating units of 100 MW and over.
// Kaunas hydro is not among them.
// Station name in data/geo-lt.json -> the EICs of its generating units, matched by the unit names ENTSO-E gives.
export const UNITS = {
  'Lietuvos elektrinė 7 (Elektrėnai)': ['41WLE-------TG7K'],        // LE TG-7
  'Lietuvos elektrinė 8 (Elektrėnai)': ['41WLE-------TG8I'],        // LE TG-8
  'Lietuvos elektrinė 9 (Elektrėnai CCGT)': ['41WLE-------TG9G'],   // LE TG-9
  'Kaunas CHP': ['41WKTE------TG2V'],                               // KTE
  'Kruonis pumped storage 1': ['41WKHAE-----HA1Q'],                 // KHAE HA1 to HA4, output only
  'Kruonis pumped storage 2': ['41WKHAE-----HA2O'],
  'Kruonis pumped storage 3': ['41WKHAE-----HA3M'],
  'Kruonis pumped storage 4': ['41WKHAE-----HA4K'],
};
let ids = null;
const idOf = name => (ids ||= Object.fromEntries(JSON.parse(fs.readFileSync(new URL('../data/geo-lt.json', import.meta.url), 'utf8')).units.map(u => [u[5], u[0]])))[name];
// series() is read directly: entsoe.units() also takes in the consumption series (pumping), at the same times as output.
// A station counts only when every one of its units has a figure in the two hours up to t.
async function metered(t) {
  const day = 864e5, stamp = ms => new Date(ms).toISOString().replace(/[-:T]/g, '').slice(0, 12);
  const none = { units: {}, unitsAt: null };
  if (t > Date.now() - 6 * 36e5) return none;   // published about a day late
  const days = [...new Set([t - 2 * 36e5, t].map(x => Math.floor(x / day) * day))];
  const all = (await Promise.all(days.map(d => series(`documentType=A73&processType=A16&in_Domain=${EIC._LT}&periodStart=${stamp(d)}&periodEnd=${stamp(d + day)}`,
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

// Lithuania has one imbalance price: the same whether a party is long or short. The final price where there is one,
// otherwise the preliminary one.
async function imbalance(t) {
  const q = new URLSearchParams({ id: 'imbalance_prices', start_date: iso(t - 50 * H).slice(0, 16), end_date: iso(t + 26 * H).slice(0, 16), output_time_zone: 'UTC', output_format: 'json' });
  const d = (await getJson(`${BALTIC}?${q}`))?.data;
  const col = label => d?.columns?.find(c => c.group_level_0 === 'Lithuania' && c.label === label)?.index;
  const fin = col('Final'), pre = col('Preliminary');
  if (fin === undefined || pre === undefined || !Array.isArray(d.timeseries)) throw bad('unexpected reply from the Baltic dashboard');
  return d.timeseries.map(r => { const at = Date.parse(r.from), p = num(r.values[fin]) ?? num(r.values[pre]); return [at, p, p]; })
    .filter(r => r[1] !== null && r[0] >= t - 50 * H && r[0] <= t + 26 * H).sort((a, b) => a[0] - b[0]);
}

async function build(asked) {
  const failed = [], base = Math.floor(asked / QH) * QH, from = base - 3 * H;
  const [gens, loads, flows] = await Promise.all([chart(8710, from, base, GEN), chart(8708, from, base, LOAD), chart(8714, from, base, FLOWS)]);
  // quarter-hours that have ended and have load, generation and all three border flows, latest first
  const usable = [...gens.keys()].filter(k => {
    const g = gens.get(k), l = loads.get(k), f = flows.get(k);
    return k >= from && k <= base && k + QH <= Date.now() && l?.load > 0 && f && Object.values(f).every(v => v !== null)
      && ['wind', 'solar', 'hydro', 'thermal', 'other'].every(c => g[c] !== null);
  }).sort((a, b) => b - a);
  if (!usable.length) throw bad('no Litgrid load, generation and border flows in the three hours before ' + iso(asked));
  // the newest row can lack the pumped-storage figure while an earlier one in the same hour has it
  const t = usable.find(k => k >= usable[0] - H && gens.get(k).pumped !== null) ?? usable[0];
  const g = gens.get(t), demand = Math.round(loads.get(t).load);

  const pos = v => Math.max(0, v ?? 0), neg = v => Math.max(0, -(v ?? 0));
  const raw = { Wind: pos(g.wind), Solar: pos(g.solar), Hydro: pos(g.hydro) + pos(g.pumped), Gas: pos(g.thermal), Storage: pos(g.battery), Other: pos(g.other) };
  const gen = Object.fromEntries(Object.entries(raw).map(([f, v]) => [f, Math.round(v)]));
  const charge = Math.round(neg(g.pumped) + neg(g.battery));
  // Litgrid counts a positive flow as export from Lithuania (checked against its load and generation, and against
  // PSE's and Svenska kraftnät's figures for the same links); the map counts into the zone
  const borders = Object.entries(flows.get(t)).map(([to, v]) => ({ zone: '_LT', to, mw: Math.round(-v), kind: 'metered' }));
  const netImport = sum(borders.map(b => b.mw));

  const optional = p => p.catch(e => { failed.push(e.message); return []; });
  const [prices, imbalances, station] = await Promise.all([optional(soon(dayAhead(t))), optional(imbalance(t)),
    soon(metered(t)).catch(e => { failed.push(e.message); return { units: {}, unitsAt: null }; })]);

  const notes = [
    "Gas is Litgrid's figure for thermal plants on the transmission grid, which it does not split by fuel; the large ones it lists burn gas. Other is its \"other sources\", whatever the fuel.",
    'Hydro includes Kruonis pumped storage while generating; Storage is batteries while discharging. Pumping and battery charging are counted separately.',
  ];
  notes.push(t < SPLIT
    ? 'Lithuania was then still linked to Belarus and Kaliningrad. Litgrid\'s feed gives no flows over those lines, so borders and net import leave them out.'
    : 'There are no flows with Belarus or Kaliningrad: those lines have been disconnected since February 2025, and Litgrid gives none.');
  notes.push(station.unitsAt ? "The Elektrėnai units, Kaunas CHP and Kruonis are metered output (ENTSO-E); other stations share Litgrid's totals by capacity."
    : 'ENTSO-E publishes per-station output about a day late, so none is shown for this time.');
  if (!prices.length) notes.push('No day-ahead price from ENTSO-E for this time.');
  if (g.pumped === null) notes.push("Litgrid gives no separate pumped-storage figure for this time: any Kruonis output appears to be within its hydro figure, and any pumping is not counted.");
  const supplied = sum(Object.values(gen)), gap = supplied - charge - demand + netImport;
  if (Math.abs(gap) > 0.05 * demand) notes.push(`These figures do not balance: supply less demand is ${gap} MW (${(100 * gap / demand).toFixed(1)}% of demand).`
    + (g.pumped === null && gap > 0 ? ' Pumping at Kruonis, not published for this time, would explain a surplus.' : ''));
  if (g.total !== null) {
    const parts = sum([g.wind, g.solar, g.hydro, g.thermal, g.other, pos(g.pumped), pos(g.battery)]);
    if (Math.abs(g.total - parts) > 0.05 * demand) notes.push(`Litgrid's total production (${Math.round(g.total)} MW) differs from the sum of its figures by type (${Math.round(parts)} MW); the figures by type are shown.`);
  }

  const reply = {
    t, source: 'Litgrid; ENTSO-E Transparency Platform; imbalance prices: Baltic Transparency Dashboard',
    zones: { _LT: { demand, gen, charge } },
    national: { demand, gen, netImport, co2: null },
    borders,
    prices: prices.length ? { _LT: prices } : {},
    imbalances: imbalances.length ? { _LT: imbalances } : {},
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
    e.p = build(live ? now : t).then(({ reply, partial }) => {
      entry.done = true;
      if (partial.length) { console.warn('lt:', [...new Set(partial)].join('; ')); drop(); }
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
