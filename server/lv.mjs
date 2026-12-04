// Latvia's live figures (docs/COUNTRY.md), served at /api/lv. One zone, _LV.
//   Production, consumption   Statnett, the Norwegian operator's Nordic and Baltic overview (driftsdata.statnett.no; no
//                             licence statement found). Used instead of a feed from the Latvian operator, AST.
//   Flows to EE and LT        Statnett's physical flow map, the same site
//   Day-ahead prices          Elering, the Estonian operator (dashboard.elering.ee; no licence statement found)
//   Imbalance prices          Baltic Transparency Dashboard, run by Elering, AST and Litgrid
//                             (api-baltic.transparency-dashboard.eu; licence not checked)
// No past times: Statnett's overview and flow map give only the latest values (its map's time parameter is not a usable
// history, docs/COUNTRY.md). So a past time is answered with 502.

const STATNETT = 'https://driftsdata.statnett.no/restapi';
const ELERING = 'https://dashboard.elering.ee/api/nps/price';
const BALTIC = 'https://api-baltic.transparency-dashboard.eu/api/v1/export';
const NEIGHBOURS = ['EE', 'LT'];   // Statnett has no pair for the Russian border
const MIN = 60000, QH = 15 * MIN, H = 60 * MIN;

const sleep = ms => new Promise(r => setTimeout(r, ms));
const sum = a => a.reduce((s, v) => s + v, 0);
const bad = msg => Object.assign(new Error(msg), { code: 502 });
const iso = ms => new Date(ms).toISOString();
const clock = ms => iso(ms).slice(11, 16) + ' UTC';

async function get(url) {   // one retry; both tries fit inside the page's 30 s
  let why;
  for (let i = 0; i < 2; i++) {
    if (i) await sleep(1000);
    try {
      const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (power-flow map)', Accept: 'application/json' }, signal: AbortSignal.timeout(12000) });
      if (r.ok) return await r.json();
      why = 'HTTP ' + r.status;
    } catch (e) { why = e.message; }
  }
  throw new Error(`${new URL(url).host}: ${why}`);
}

// ---------- Statnett's overview. Numbers are strings with (non-breaking) spaces, "1 248"; "-" means none. Production by type
// is for a quarter-hour, consumption for an hour; each carries the start of its period.
async function overview() {
  const j = await get(`${STATNETT}/ProductionConsumption/GetLatestDetailedOverview`);
  const cell = k => (j[k] || []).find(c => c.countryCode === 'LV');
  const val = k => { const s = String(cell(k)?.value ?? '').replace(/−/g, '-').replace(/[^\d-]/g, ''); return /\d/.test(s) ? Number(s) : null; };
  const o = {
    genAt: Date.parse(cell('HydroData')?.measuredAt), demandAt: Date.parse(cell('ConsumptionData')?.measuredAt),
    demand: val('ConsumptionData'), hydro: val('HydroData'), thermal: val('ThermalData'), wind: val('WindData'),
    other: val('NotSpecifiedData'), total: val('ProductionData'), netExchange: val('NetExchangeData'),
  };
  if (!Number.isFinite(o.genAt) || !Number.isFinite(o.demandAt) || !(o.demand > 0) || [o.hydro, o.thermal, o.wind].includes(null))
    throw new Error('Statnett overview has no complete Latvian figures');
  return o;
}

// ---------- Statnett's flow map: every pair of areas, now. Value is positive from OutArea to InArea.
async function flows() {
  const rows = await get(`${STATNETT}/Physicalflowmap/GetFlow`);
  if (!Array.isArray(rows)) throw new Error('Statnett flows: unexpected reply');
  let at = Infinity;
  const into = NEIGHBOURS.map(n => {
    const r = rows.find(r => (r.OutAreaElspotId === 'LV' && r.InAreaElspotId === n) || (r.OutAreaElspotId === n && r.InAreaElspotId === 'LV'));
    if (!r || !Number.isFinite(r.Value) || !(Date.now() - r.MeasureDate < 3 * H)) throw new Error(`Statnett has no current flow for LV–${n}`);
    at = Math.min(at, r.MeasureDate);
    return Math.round(r.InAreaElspotId === 'LV' ? r.Value : -r.Value);   // MW into Latvia
  });
  return { at, into };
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
// Day-ahead, Latvia, €/MWh
const dayAhead = table(20 * MIN, async () => {
  const now = Date.now(), j = await get(`${ELERING}?start=${iso(now - 54 * H)}&end=${iso(now + 28 * H)}`);
  if (!j?.data?.lv?.length) throw new Error('Elering gave no Latvian day-ahead prices');
  return j.data.lv.filter(r => Number.isFinite(r.price)).map(r => [r.timestamp * 1000, r.price]);
});
// Imbalance price by quarter-hour: the final figure where there is one, else the preliminary. Latvia has a single price,
// the same whether a party is long or short.
const imbalance = table(5 * MIN, async () => {
  const now = Date.now(), stamp = t => iso(t).slice(0, 16);
  const d = (await get(`${BALTIC}?id=imbalance_prices&start_date=${stamp(now - 54 * H)}&end_date=${stamp(now + H)}&output_time_zone=UTC&output_format=json`))?.data;
  const col = label => d?.columns?.find(c => c.group_level_0 === 'Latvia' && c.label === label)?.index;
  const final = col('Final'), early = col('Preliminary');
  if (final === undefined || early === undefined) throw new Error('Baltic dashboard: no Latvian imbalance columns');
  return d.timeseries.map(r => [Date.parse(r.from), r.values[final] ?? r.values[early]]).filter(r => Number.isFinite(r[1])).map(([t, v]) => [t, v, v]);
});

// ---------- one reply
async function latvia() {
  const failed = [];
  const [flow, nat, price, imb] = await Promise.all([flows(), overview(), dayAhead(failed), imbalance(failed)]);
  const t = Math.floor(flow.at / QH) * QH, zoneT = Math.min(nat.genAt, nat.demandAt);
  if (t - zoneT > 3 * H) throw new Error('Statnett national figures for Latvia are more than three hours old');

  const gen = { Hydro: nat.hydro, Gas: nat.thermal, Wind: nat.wind, Other: nat.other ?? 0 };
  const negative = Object.keys(gen).filter(f => gen[f] < 0);
  for (const f of negative) gen[f] = 0;
  const borders = NEIGHBOURS.map((n, i) => ({ zone: '_LV', to: '_' + n, mw: flow.into[i], kind: 'metered' }));
  const netImport = sum(flow.into);

  const notes = [
    "Latvia's production, consumption and flows are Statnett's (the Norwegian grid operator's) figures, not taken from the Latvian operator AST.",
    `Production is for the quarter-hour from ${clock(nat.genAt)} and consumption for the hour from ${clock(nat.demandAt)}; the flows to Estonia and Lithuania are a snapshot at ${clock(flow.at)}.`,
    "Statnett's \"thermal\" is shown as Gas; it is not split, so it also holds any biomass and biogas plants.",
    'Other is what Statnett lists as not specified. Solar is not given separately, and nor is battery charging.',
    'Statnett gives no flow for the Russian border (the Baltic grids left the Russian system in February 2025), so it is not in the borders or the net import.',
  ];
  if (negative.length) notes.push(`Statnett's figure for ${negative.join(' and ')} is below zero and is shown as zero.`);
  const parts = nat.hydro + nat.thermal + nat.wind + (nat.other ?? 0);
  if (nat.total !== null && Math.abs(parts - nat.total) > 5) notes.push(`Statnett's production by type adds to ${parts} MW, but its total is ${nat.total} MW.`);
  const gap = sum(Object.values(gen)) - nat.demand + netImport;
  if (Math.abs(gap) > 0.05 * nat.demand) notes.push(`These figures do not balance: production less consumption plus imports is ${gap} MW (${(100 * gap / nat.demand).toFixed(1)}% of demand). `
    + `The three are for different times${nat.netExchange === null ? '' : `; Statnett's own net exchange beside its production and consumption is ${nat.netExchange} MW (positive is import)`}.`);
  if (!price.length) notes.push('Day-ahead prices could not be fetched from Elering.');
  if (!imb.length) notes.push('Imbalance prices could not be fetched from the Baltic Transparency Dashboard.');

  const within = (rows, ahead) => rows.filter(r => r[0] >= t - 50 * H && r[0] <= t + ahead).sort((a, b) => a[0] - b[0]);
  const prices = within(price, 26 * H), imbalances = within(imb, 0);
  if (failed.length) console.warn('lv:', failed.join('; '));
  return {
    partial: failed.length > 0,
    reply: {
      t, source: 'Statnett; Elering; Baltic Transparency Dashboard',
      zones: { _LV: { demand: nat.demand, gen, charge: 0, ...(zoneT < t ? { t: zoneT } : {}) } },
      national: { demand: nat.demand, gen, netImport, co2: null },
      borders,
      prices: prices.length ? { _LV: prices } : {},
      imbalances: imbalances.length ? { _LV: imbalances } : {},
      units: {}, unitsAt: null, notes,
    },
  };
}

// ---------- the reply cache: 4 minutes (1 if a price table failed); concurrent callers share one fetch; failures not kept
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

export function respond(t) {
  if (t == null) return live();
  const past = () => bad('No past figures for Latvia: Statnett publishes only the latest values.');
  if (t < Math.floor(Date.now() / QH) * QH - QH) return Promise.reject(past());
  return live().then(r => { if (r.t > t || t - r.t > 3 * H) throw past(); return r; });
}
