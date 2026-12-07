// What Sweden, Norway and Finland read alike (server/se.mjs, no.mjs, fi.mjs). Not a country module itself.
//   Statnett, the Norwegian TSO (driftsdata.statnett.no; no licence statement found): the latest national figures and
//     the physical flow between areas, a snapshot of now.
//   eSett, the Nordic imbalance settlement company (api.opendata.esett.com, EXP14): imbalance prices.
//   ENTSO-E Transparency Platform (server/entsoe.mjs): each zone's load and generation by type (6.1.A, 16.1.B&C).
// Each module asks through its own `get` and `memo`, so no request is shared between countries.
import { EIC, load, generation } from './entsoe.mjs';
import { sum, iso } from './util.mjs';

const STATNETT = 'https://driftsdata.statnett.no/restapi', ESETT = 'https://api.opendata.esett.com/EXP14/Prices';
const QUARTER = 9e5, HOUR = 36e5, DAY = 864e5;

// A cache for the requests behind a reply: concurrent callers share one fetch, a failure is not kept, and the last good
// value (if any) is returned instead of a failure. One per module: cc names it in the log; past `size` entries, those
// older than 6 hours are dropped.
export function lastGoodMemo(cc, size) {
  const store = new Map();
  return function memo(key, ttl, fn) {
    let e = store.get(key);
    if (e && (e.busy || Date.now() - e.at < ttl)) return e.p;
    const last = e?.value;
    e = { busy: true, at: Date.now(), value: last };
    store.set(key, e);
    e.p = fn().then(v => { e.busy = false; e.at = Date.now(); e.value = v; return v; }, err => {
      if (last !== undefined) { e.busy = false; e.at = Date.now() - ttl + 60000; console.warn(`${cc}:`, err.message); return last; }   // try again in a minute
      store.delete(key); throw err;
    });
    if (store.size > size) for (const [k, v] of store) if (!v.busy && Date.now() - v.at > 6 * HOUR) store.delete(k);
    return e.p;
  };
}

// Statnett's latest national figures for one country: { at, val }, val(name) a figure or null. Numbers come as text with
// spaces ("12 133"); "-" means none.
export async function statnett(get, cc) {
  const j = await get(`${STATNETT}/ProductionConsumption/GetLatestDetailedOverview`);
  const cell = k => (j[k] || []).find(c => c.countryCode === cc);
  const val = k => { const s = String(cell(k)?.value ?? '').replace(/−/g, '-').replace(/[^\d-]/g, ''); return /\d/.test(s) ? Number(s) : null; };
  return { at: Date.parse(cell('ConsumptionData')?.measuredAt), val };
}

// Statnett: physical flow on each pair of areas, now: { t, mw: Map("A-B" -> MW from A to B) }. The feed's value is positive
// from OutArea to InArea, except on the pairs in `reversed`. Every pair must be there, or a net import would be wrong.
export async function flows(get, pairs, reversed = new Set()) {
  const rows = await get(`${STATNETT}/Physicalflowmap/GetFlow`);
  if (!Array.isArray(rows)) throw new Error('Statnett flows: unexpected reply');
  const mw = new Map(); let at = Infinity;
  for (const [a, b] of pairs) {
    const r = rows.find(r => (r.OutAreaElspotId === a && r.InAreaElspotId === b) || (r.OutAreaElspotId === b && r.InAreaElspotId === a));
    if (!r || !Number.isFinite(r.Value) || !(Date.now() - r.MeasureDate < 3 * HOUR)) throw new Error(`Statnett has no current flow for ${a}–${b}`);
    mw.set(`${a}-${b}`, (r.OutAreaElspotId === a ? r.Value : -r.Value) * (reversed.has(`${a}-${b}`) ? -1 : 1));
    at = Math.min(at, r.MeasureDate);
  }
  return { t: Math.floor(at / QUARTER) * QUARTER, mw };
}

// eSett's imbalance prices for one area over whole UTC days ("2026-12-04"): [start, € paid for a surplus (long), € charged
// for a shortfall (short)]
export const esett = (get, mba, from, to) => get(`${ESETT}?start=${from}T00:00:00.000Z&end=${to}T00:00:00.000Z&mba=${mba}`)
  .then(j => j.filter(r => r.imblSalesPrice != null || r.imblPurchasePrice != null).map(r => [Date.parse(r.timestampUTC), r.imblSalesPrice, r.imblPurchasePrice]));
// The same for a reply's window around t, through the module's memo (kept 15 minutes); [] if eSett fails
export async function zoneImbalance(memo, get, cc, z, mba, t) {
  const from = iso(t - 50 * HOUR).slice(0, 10), to = iso(t + 50 * HOUR).slice(0, 10);
  const rows = await memo(`imb|${z}|${from}|${to}`, 15 * 60000, () => esett(get, mba, from, to))
    .catch(e => { console.warn(`${cc}: imbalance ${z}:`, e.message); return []; });
  return rows.filter(r => r[0] >= t - 50 * HOUR && r[0] <= t + 26 * HOUR).sort((a, b) => a[0] - b[0]);
}

// ---------- ENTSO-E: each zone's measured load and generation by type, for a live reply. Whole UTC days are asked for.
export async function zoneDocs(zones, now) {
  const from = Math.floor((now - 4 * HOUR) / DAY) * DAY, to = Math.floor(now / DAY) * DAY + DAY;
  const [loads, gens] = await Promise.all([Promise.all(zones.map(z => load(EIC[z], from, to))), Promise.all(zones.map(z => generation(EIC[z], from, to)))]);
  return { loads, gens };
}
// The newest quarter-hour, at most three hours before t, at which every zone has both and they agree with the flows: summed
// over the zones, production − pumping − consumption differs from the zone's net export by no more than 20% of consumption.
// A generation row that has lost a fuel it had an hour before is still filling in. netExport: MW out of each zone, at t.
export function newest(zones, { loads, gens }, t, netExport) {
  const demandAt = loads.map(rows => new Map(rows));
  for (let q = Math.floor(t / QUARTER) * QUARTER; q >= t - 3 * HOUR; q -= QUARTER) {
    if (!zones.every((z, i) => demandAt[i].get(q) > 0 && gens[i].get(q))) continue;
    if (gens.some(g => g.get(q - HOUR) && Object.keys(g.get(q - HOUR).gen).some(f => !(f in g.get(q).gen)))) continue;
    const off = sum(zones.map((z, i) => Math.abs(sum(Object.values(gens[i].get(q).gen)) - gens[i].get(q).charge - demandAt[i].get(q) - netExport[z])));
    if (off > 0.2 * sum(demandAt.map(m => m.get(q)))) continue;
    const out = {}, gen = {}, apart = [];
    zones.forEach((z, i) => {
      const row = gens[i].get(q), mine = {};
      for (const [f, v] of Object.entries(row.gen)) if (v >= 0.5) { mine[f] = Math.round(v); gen[f] = (gen[f] || 0) + mine[f]; }
      out[z] = { demand: Math.round(demandAt[i].get(q)), gen: mine, charge: Math.round(row.charge), ...(q < t ? { t: q } : {}) };
      const gap = sum(Object.values(mine)) - out[z].charge - out[z].demand - netExport[z];
      if (Math.abs(gap) > 0.05 * out[z].demand) apart.push(`${z.slice(1)} ${gap > 0 ? '+' : '−'}${Math.abs(Math.round(gap))} MW (${Math.round(100 * Math.abs(gap) / out[z].demand)}%)`);
    });
    return { q, zones: out, gen, demand: sum(zones.map(z => out[z].demand)), apart };
  }
  return null;
}
