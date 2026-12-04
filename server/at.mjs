// Austria's live figures (docs/COUNTRY.md), served at /api/at. One zone, _AT.
// Source: APG (Austrian Power Grid, the transmission system operator), transparency API, no key:
// https://transparency.apg.at/api/v1/…  Load, generation by type, physical border flows, day-ahead and imbalance prices.
//
// TERMS (https://www.apg.at/nutzungsbedingungen/, "Schutzrechte"; the API's own description points there). APG keeps all
// rights, and: "Marken, Design, Bilder, Texte, Textteile und sonstige Inhalte der APG-Webseiten dürfen zu kommerziellen
// Zwecken bzw. ohne vorherige schriftliche Zustimmung von APG (bei persönlichen, nicht öffentlichen und
// nichtkommerziellen Gebrauch) weder verändert, kopiert, vervielfältigt, genutzt, ergänzt oder auf andere Art verwertet
// werden." That bars commercial use without APG's prior written consent; the bracket suggests that only personal,
// non-public, non-commercial use is free of it. This map is non-commercial but public: ask APG (marktinformation@apg.at).
//
// The API gives one local (Vienna) day per request, from 2023 on. Typical lags: border flows 20 min, imbalance price
// 30 min, load and generation about an hour. Day-ahead prices for tomorrow appear in the early afternoon.

const APG = 'https://transparency.apg.at/api/v1/';
const QH = 900000, H = 3600000, DAY = 86400000;
const FLOWS = { DEtoAT: 'DE', CZtoAT: 'CZ', HUtoAT: 'HU', SItoAT: 'SI', ITtoAT: 'IT', CHtoAT: 'CH' };   // positive into Austria
// APG's production types (ENTSO-E codes) -> the map's fuels. B10, pumped storage, is handled apart. Waste is Biomass.
const FUEL = { B01: 'Biomass', B02: 'Coal', B03: 'Gas', B04: 'Gas', B05: 'Coal', B06: 'Oil', B09: 'Other', B11: 'Hydro', B12: 'Hydro', B15: 'Other',
  B16: 'Solar', SolarTotal: 'Solar', B17: 'Biomass', B18: 'Wind', B19: 'Wind', B20: 'Other', B25: 'Storage' };

const bad = msg => Object.assign(new Error(msg), { code: 502 });
const nap = ms => new Promise(r => setTimeout(r, ms));
const iso = ms => new Date(ms).toISOString().slice(0, 16) + 'Z';
const sum = a => a.reduce((s, v) => s + v, 0);

// ---------- Vienna days
const vienna = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Vienna', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
const local = t => vienna.format(new Date(t));   // "2026-12-04 15:00"
const dayOf = t => local(t).slice(0, 10);
const nextDay = day => new Date(Date.parse(day + 'T00:00:00Z') + DAY).toISOString().slice(0, 10);
function midnight(day) {   // the moment a Vienna day starts
  const wall = Date.parse(day + 'T00:00:00Z'), near = wall - 2 * H;
  return wall - (Date.parse(local(near).replace(' ', 'T') + 'Z') - near);
}
function daysBetween(from, to) { const out = []; for (let d = dayOf(from); d <= dayOf(to); d = nextDay(d)) out.push(d); return out; }

// ---------- one dataset for one day: [{ t, v: { column: value or null } }] by quarter-hour
async function fetchDay(kind, day) {
  const url = `${APG}${kind}/Data/English/PT15M/${day}T000000/${nextDay(day)}T000000`;
  for (let i = 0; ; i++) {
    try {
      const r = await fetch(url, { headers: { Accept: 'application/json', 'User-Agent': 'power-flow map' }, signal: AbortSignal.timeout(12000) });
      const j = await r.json().catch(() => null);
      if (!r.ok) throw Object.assign(new Error(`HTTP ${r.status} ${j?.Message || ''}`.trim()), { final: r.status === 400 });
      const d = j?.ResponseData;
      if (!Array.isArray(d?.ValueRows)) throw new Error('unexpected reply');
      // Rows are the day's quarter-hours in order (92 or 100 of them when the clocks change, labelled 2A and 2B in autumn)
      const start = midnight(day), n = Math.round((midnight(nextDay(day)) - start) / QH);
      if (d.ValueRows.length !== n) throw new Error(`${d.ValueRows.length} rows for a day of ${n} quarter-hours`);
      const cols = d.ValueColumns.map(c => c.InternalName);
      // E marks a value in error, M one that is expected but missing
      return d.ValueRows.map((row, q) => ({ t: start + q * QH, v: Object.fromEntries(cols.map((c, k) => { const x = row.V[k]; return [c, x && !x.E && !x.M && Number.isFinite(x.V) ? x.V : null]; })) }));
    } catch (e) {
      if (i || e.final) throw new Error(`APG ${kind} ${day}: ${e.message}`);
      await nap(800);
    }
  }
}

// Days are shared between replies: stepping through past times then costs no new requests. A day that ended two days ago
// is kept 6 hours, a complete day of day-ahead prices too, anything newer under 4 minutes. Failures are not kept.
const days = new Map();
function dayRows(kind, day) {
  const key = kind + ' ' + day, now = Date.now();
  let e = days.get(key);
  if (e && (e.busy || now - e.at < e.ttl)) return e.p;
  e = { busy: true, at: now };
  days.set(key, e);
  e.p = fetchDay(kind, day).then(rows => {
    const settled = midnight(nextDay(day)) < now - 2 * DAY || (kind === 'EXAAD1P' && rows.every(r => r.v.MCAuctionPrice !== null));
    e.busy = false; e.ttl = settled ? 6 * H : 3.5 * 60000;
    return rows;
  }, err => { if (days.get(key) === e) days.delete(key); throw err; });
  for (const [k, x] of days) if (!x.busy && now - x.at >= x.ttl) days.delete(k);
  return e.p;
}
// a dataset between two moments, by quarter-hour
const range = async (kind, from, to) => new Map((await Promise.all(daysBetween(from, to).map(d => dayRows(kind, d)))).flat().map(r => [r.t, r.v]));
// the same for prices, where a day that fails leaves a hole and is noted in `failed`
async function series(kind, column, from, to, failed) {
  const got = await Promise.all(daysBetween(from, to).map(d => dayRows(kind, d).catch(e => { failed.push(e.message); return []; })));
  return got.flat().filter(r => r.t >= from && r.t <= to && r.v[column] != null).map(r => [r.t, Math.round(r.v[column] * 100) / 100]);
}

// generation by fuel and pumping, MW, or null unless every column APG sends is filled
function generation(v) {
  if (!v || !Object.keys(v).length || Object.values(v).some(x => x === null)) return null;
  const gen = {}; let charge = 0;
  const add = (f, mw) => { gen[f] = (gen[f] || 0) + mw; };
  for (const [col, mw] of Object.entries(v)) {
    if (col === 'B10') { if (mw < 0) charge -= mw; add('Hydro', Math.max(0, mw)); continue; }   // published net of pumping
    if (col === 'SolarFeedIn') { if (!('B16' in v)) gen.Solar = Math.max(0, mw); continue; }   // APG's alternative to B16
    if (col === 'SolarTotal' && ('B16' in v || 'SolarFeedIn' in v)) continue;
    const f = FUEL[col] || 'Other';
    if (f === 'Storage' && mw < 0) { charge -= mw; continue; }
    add(f, Math.max(0, mw));
  }
  for (const f in gen) gen[f] = Math.round(gen[f]);
  return { gen, charge: Math.round(charge) };
}

async function build(asked) {
  const base = Math.floor(asked / QH) * QH, from = base - 3 * H;
  const [load, flows, types] = await Promise.all([range('AL', from, base), range('CBPF', from, base), range('AGPT', from, base).catch(e => e)]);
  const failed = types instanceof Error ? [types.message] : [];
  const gens = types instanceof Error ? new Map() : types;
  // the latest quarter-hour with load and all six borders; one that has generation too is preferred
  const usable = [];
  for (let k = base; k >= from; k -= QH) if (load.get(k)?.AL != null && Object.keys(FLOWS).every(c => flows.get(k)?.[c] != null)) usable.push(k);
  const t = usable.find(k => generation(gens.get(k))) ?? usable[0];
  if (t === undefined) throw bad('no APG load and border flows in the three hours before ' + iso(asked));

  const demand = Math.round(load.get(t).AL), g = generation(gens.get(t));
  const borders = Object.entries(FLOWS).map(([col, to]) => ({ zone: '_AT', to, mw: Math.round(flows.get(t)[col]), kind: 'metered' }));
  const netImport = sum(borders.map(b => b.mw));

  const [prices, imb] = await Promise.all([
    series('EXAAD1P', 'MCAuctionPrice', t - 50 * H, t + 26 * H, failed),
    series('AE', 'AEPrice', t - 50 * H, Math.min(t + 26 * H, Math.max(t, Date.now())), failed),
  ]);
  // Austria has one imbalance price: the same whether a party is long or short
  const imbalances = imb.map(([s, p]) => [s, p, p]);

  const notes = [];
  if (g) {
    notes.push('APG publishes pumped storage net: a quarter-hour shows either its output (in Hydro) or its pumping, never both.');
    const gap = sum(Object.values(g.gen)) - g.charge - demand + netImport;
    if (Math.abs(gap) > 0.05 * demand) notes.push(`APG's figures do not balance: generation less pumping plus imports, less load, is ${gap} MW (${(100 * gap / demand).toFixed(1)}% of load). Recent figures may still be revised.`);
  } else notes.push('APG has no complete generation by type for the three hours before this time (not published, or the request failed).');

  const reply = {
    t, source: 'APG (Austrian Power Grid) transparency platform',
    zones: { _AT: { demand, gen: g?.gen ?? null, charge: g?.charge ?? 0 } },
    national: { demand, gen: g?.gen ?? null, netImport, co2: null },
    borders,
    prices: prices.length ? { _AT: prices } : {},
    imbalances: imbalances.length ? { _AT: imbalances } : {},
    units: {}, unitsAt: null,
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
    e = { at: now, ttl: !live && key < now - 6 * H ? 6 * H : 4 * 60000, done: false };
    const entry = e, drop = () => { if (cache.get(key) === entry) cache.delete(key); };
    e.p = build(live ? now : t).then(({ reply, partial }) => {
      entry.done = true;
      if (partial.length) { console.warn('at:', [...new Set(partial)].join('; ')); drop(); }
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
