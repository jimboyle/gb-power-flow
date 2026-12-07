// The all-island (SEM) half of the model: data loading from SEMO / SEMOpx / EirGrid, and zone balances.
// Works in the browser and in node (the compute half is pure).
(function (root) {
  const ZONES = ['_NI', '_IBO', '_IWE', '_IMW', '_ISW', '_ISE', '_IME', '_IMI', '_IDU'];
  const ROI = ZONES.slice(1);
  // Indicative paths; weight ~ rough transfer capability (GW).
  const LINKS = [
    ['_NI', '_IME', 1.2, 'North–South tie (Tandragee–Louth 275 kV)'], ['_NI', '_IBO', 0.2, 'Strabane–Letterkenny, Enniskillen–Corraclassy 110 kV'],
    ['_IBO', '_IWE', 0.5, 'Srananagh–Flagford 220 kV'], ['_IBO', '_IME', 0.4, 'Border–Louth 110/220 kV'], ['_IBO', '_IMI', 0.2, 'Border–Midlands 110 kV'],
    ['_IWE', '_IMI', 0.6, 'Cashla / Flagford–Shannonbridge'], ['_IWE', '_IME', 1.2, 'Oldstreet–Woodland 400 kV'], ['_IWE', '_IMW', 1.2, 'Moneypoint–Oldstreet 400 kV'],
    ['_IMW', '_IME', 1.2, 'Moneypoint–Dunstown 400 kV'], ['_IMW', '_IMI', 0.4, 'Killonan–Shannonbridge 220 kV'], ['_IMW', '_ISW', 1.2, 'Cross-Shannon 400 kV, Tarbert and Knockraha 220 kV'],
    ['_IMW', '_ISE', 0.3, 'Tipperary–Kilkenny 110 kV'], ['_ISW', '_ISE', 0.5, 'Knockraha–Cullenagh 220 kV'], ['_ISE', '_IME', 0.9, 'Great Island / Lodgewood–Dunstown / Arklow 220 kV'],
    ['_IMI', '_IME', 0.8, 'Shannonbridge–Maynooth 220 kV'], ['_IME', '_IDU', 3, 'Woodland / Maynooth–Dublin']];
  // Demand within the Republic: 2022 census population for 78%, data centres (about 22% of metered demand, mostly Dublin) for the rest.
  const POP = { _IBO: .420, _IWE: .486, _IMW: .506, _ISW: .741, _ISE: .458, _IME: .764, _IMI: .317, _IDU: 1.458 };
  const DC = { _IDU: .78, _IME: .17, _ISW: .02, _IMW: .01, _ISE: .01, _IWE: .01, _IBO: 0, _IMI: 0 };
  // Indicative shares of small / unlocated wind and solar within the Republic.
  const EW = { _IBO: 17, _IWE: 14, _IMW: 18, _ISW: 30, _ISE: 11, _IME: 4, _IMI: 6, _IDU: 0 };
  const ES = { _IBO: 3, _IWE: 4, _IMW: 8, _ISW: 14, _ISE: 28, _IME: 30, _IMI: 8, _IDU: 5 };
  const norm = o => { const s = Object.values(o).reduce((a, b) => a + b, 0) || 1; return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, v / s])); };
  const PS = norm(POP), EWS = norm(EW), ESS = norm(ES);
  const DS = norm(Object.fromEntries(ROI.map(z => [z, .78 * PS[z] + .22 * DC[z]])));
  const emptyZone = nodata => ({ gen: 0, charge: 0, ic: 0, embW: 0, embS: 0, demand: 0, net: 0, src: {}, fuel: {}, nodata });

  // ie: { units:{id:MW}, load:{ROI,NI}|null, eg:{ROI:{demand,gen,wind,solar},NI:{...}}|null }; ics: geo.ics with mw (+ = into GB)
  function compute(geo, ie, ics) {
    const Z = {}; for (const z of ZONES) Z[z] = emptyZone(false);
    const add = (z, fuel, mw, kind) => { if (!mw) return; const q = Z[z]; q[kind || 'gen'] += mw; q.src[z] = (q.src[z] || 0) + mw; q.fuel[fuel] = (q.fuel[fuel] || 0) + mw; };
    const spread = (j, fuel, mw, kind) => { if (!(mw > 0)) return; if (j === 'NI') return add('_NI', fuel, mw, kind);
      const sh = fuel === 'Wind' ? EWS : fuel === 'Solar' ? ESS : DS; for (const z of ROI) add(z, fuel, mw * sh[z], kind); };
    const units = [], nat = {}, natBy = { ROI: {}, NI: {} };
    const cls = f => f === 'Wind' ? 'wind' : f === 'Solar' ? 'solar' : 'conv';
    const byId = Object.fromEntries(geo.ieUnits.map(u => [u[0], u]));
    let scheduled = 0;
    for (const j of ['ROI', 'NI']) {
      const list = [], sum = { wind: 0, solar: 0, conv: 0 };
      for (const id in ie.units) {
        if ((id.startsWith('GU_5') ? 'NI' : 'ROI') !== j) continue;
        const v = ie.units[id], g = byId[id] || [id, null, null, j === 'NI' ? '_NI' : null, 'Other', id];
        if (!v || Math.abs(v) < 0.05) continue;
        list.push({ u: id, v, z: g[3], x: g[1] ?? undefined, y: g[2] ?? undefined, fuel: g[4], name: g[5], ie: 1 });
        if (v > 0) { sum[cls(g[4])] += v; scheduled += v; }
      }
      // metered totals where EirGrid gives them; otherwise the schedule itself
      const e = (ie.eg && ie.eg[j]) || {}, tot = { wind: e.wind ?? sum.wind, solar: e.solar ?? sum.solar };
      tot.conv = e.gen != null ? Math.max(0, e.gen - tot.wind - tot.solar) : sum.conv;
      const k = {}, rest = {};
      for (const c of ['wind', 'solar']) { k[c] = sum[c] > tot[c] && sum[c] > 0 ? tot[c] / sum[c] : 1; rest[c] = Math.max(0, tot[c] - sum[c]); }
      k.conv = sum.conv > 0 ? Math.min(1.5, tot.conv / sum.conv) : 1; rest.conv = Math.max(0, tot.conv - sum.conv * k.conv);
      for (const x of list) {
        if (x.v < 0) { x.mw = x.v; if (x.z) Z[x.z].charge -= x.v; else for (const z of ROI) Z[z].charge -= x.v * DS[z]; units.push(x); continue; }
        x.mw = x.v * k[cls(x.fuel)];
        if (x.z) add(x.z, x.fuel, x.mw); else spread(j, x.fuel, x.mw);
        natBy[j][x.fuel] = (natBy[j][x.fuel] || 0) + x.mw; units.push(x);
      }
      for (const [c, f, kind] of [['wind', 'Wind', 'embW'], ['solar', 'Solar', 'embS'], ['conv', 'Other', 'gen']])
        if (rest[c] > 0) { spread(j, f, rest[c], kind); natBy[j][f] = (natBy[j][f] || 0) + rest[c]; }
    }
    for (const c of ics) { if (c.farSys !== 'ie') continue; if (c.mw > 0) Z[c.far].charge += c.mw; else Z[c.far].ic -= c.mw; }
    const tot = () => ZONES.reduce((s, z) => s + Z[z].gen + Z[z].embW + Z[z].embS + Z[z].ic - Z[z].charge, 0);
    // no metered totals: make up the small unscheduled generation to the load forecast, as wind (most of it is)
    if (ie.eg?.ROI?.gen == null && ie.eg?.NI?.gen == null && ie.load) { const gap = ie.load.ROI + ie.load.NI - tot();
      if (gap > 0) { const fN = ie.load.NI / (ie.load.ROI + ie.load.NI); spread('NI', 'Wind', gap * fN, 'embW'); spread('ROI', 'Wind', gap * (1 - fN), 'embW');
        natBy.NI.Wind = (natBy.NI.Wind || 0) + gap * fN; natBy.ROI.Wind = (natBy.ROI.Wind || 0) + gap * (1 - fN); } }
    // demand = everything made or imported, less charging and exports; split north/south by metered demand
    const demand = tot(), eg = ie.eg || {}, L = eg.ROI?.demand && eg.NI?.demand ? { ROI: eg.ROI.demand, NI: eg.NI.demand } : ie.load || { ROI: .83, NI: .17 };
    const dNI = demand * L.NI / (L.ROI + L.NI);
    for (const z of ZONES) { const q = Z[z]; q.demand = z === '_NI' ? dNI : (demand - dNI) * DS[z]; q.net = q.gen + q.embW + q.embS + q.ic - q.charge - q.demand; }
    for (const j in natBy) for (const f in natBy[j]) nat[f] = (nat[f] || 0) + natBy[j][f];
    return { zones: Z, units, nat, natBy, demand, demandNI: dNI, demandROI: demand - dNI, scheduled,
      icNet: -ics.filter(c => c.farSys === 'ie').reduce((s, c) => s + c.mw, 0), metered: eg.ROI?.gen != null && eg.NI?.gen != null,
      egMissing: ie.eg ? eg.missing || [] : null, egTime: eg.t || null, snsp: eg.snsp ?? null, co2: eg.co2 ?? null };
  }

  // ---------- loading (browser)
  const SEMO = 'https://reports.sem-o.com', PX = 'https://reports.semopx.com';
  const get = async (url, ms = 20000) => { const r = await fetch(url, { signal: AbortSignal.timeout ? AbortSignal.timeout(ms) : undefined }); if (!r.ok) throw new Error(r.status + ' ' + url.split('?')[0]); return r; };
  const stampUTC = t => new Date(t).toISOString().slice(0, 16).replace(/[-T:]/g, '');
  const Q = 15 * 60000;
  async function schedule(t) { // 15-minute operational schedule (BM-163); each file starts at the quarter-hour in its name (UTC)
    const q = Math.floor(t / Q) * Q; let last;
    for (let i = 0; i < 4; i++) {
      try {
        const x = await (await get(`${SEMO}/documents/PUB_RTCOperationalSchedule_${stampUTC(q - i * Q)}.xml`)).text();
        const iso = new Date(q).toISOString().slice(0, 19), out = {};
        for (const m of x.matchAll(/<PUB_RTCOperationalSchedule ([^>]*)>/g)) {
          if (!m[1].includes(`StartTime="${iso}"`)) continue;
          const id = /ResourceName="(GU_\d+)"/.exec(m[1]), v = /ScheduledQuantity="([^"]+)"/.exec(m[1]);
          if (id && v) out[id[1]] = Number(v[1]);
        }
        if (Object.keys(out).length > 50) return out;
        last = new Error('schedule file has no rows for ' + iso);
      } catch (e) { last = e; }
    }
    throw last;
  }
  const london = t => new Date(t).toLocaleDateString('sv-SE', { timeZone: 'Europe/London' });
  async function eirgrid(t) { // metered totals via the local server; not available when the page is hosted statically
    const d = await (await get(`api/eirgrid?date=${london(t)}`, 25000)).json(), out = { t: 0 };
    const at = rows => { let b = null; for (const r of rows || []) if (r[0] <= t && t - r[0] <= 75 * 60000) b = r; if (b) out.t = Math.max(out.t, b[0]); return b ? b[1] : null; };
    for (const j of ['ROI', 'NI']) { const s = d[j] || {}; out[j] = { demand: at(s.SYSTEM_DEMAND), gen: at(s.GEN_EXP), wind: at(s.WIND_ACTUAL), solar: at(s.SOLAR_ACTUAL) }; }
    out.snsp = at(d.ALL?.SNSP_ALL); out.co2 = at(d.ALL?.CO2_INTENSITY);
    // any one series can be missing: use what there is, and say which jurisdictions lack metered generation
    if (['ROI', 'NI'].every(j => Object.values(out[j]).every(v => v == null))) throw new Error('no EirGrid figures for that time');
    out.missing = ['ROI', 'NI'].flatMap(j => ['demand', 'gen', 'wind'].filter(k => out[j][k] == null).map(k => j + ' ' + k));
    return out;
  }
  async function loadForecast(t) { // BM-010, only needed without EirGrid
    const l = await (await get(`${SEMO}/api/v1/documents/static-reports?page_size=1&DPuG_ID=BM-010&Date=${london(t)}&sort_by=PublishTime&order_by=DESC`)).json();
    const x = await (await get(`${SEMO}/documents/${l.items[0].ResourceName}`)).text(), iso = new Date(Math.floor(t / 1800000) * 1800000).toISOString().slice(0, 19);
    const m = new RegExp(`<StartTime>${iso}</StartTime>[\\s\\S]*?<LoadForecastROI>(\\d+)[\\s\\S]*?<LoadForecastNI>(\\d+)`).exec(x);
    return m ? { ROI: +m[1], NI: +m[2] } : null;
  }
  // SEMO sends its files uncompressed (about 7 MB a visit), so server.mjs reads them and passes on only what is used.
  // Hosted statically there is no such relay, and the browser reads SEMO itself.
  async function step(t) { // what server.mjs answers at /api/ie
    const [units, load] = await Promise.all([schedule(t), loadForecast(t).catch(() => null)]);
    return { units, load };
  }
  async function load(t) {
    const [sem, eg] = await Promise.all([get(`api/ie?t=${Math.floor(t / Q) * Q}`, 25000).then(r => r.json()).catch(() => null), eirgrid(t).catch(() => null)]);
    const units = sem ? sem.units : await schedule(t);
    const full = eg && eg.ROI.demand != null && eg.NI.demand != null && eg.ROI.gen != null && eg.NI.gen != null;
    return { units, eg, load: full ? null : sem?.load || await loadForecast(t).catch(() => null) };
  }
  // Prices, in euro. SEMOpx lists day-ahead results about a day late; SEMO publishes one imbalance price report per half-hour.
  const num = s => s == null || s.trim() === '' ? null : Number(s.replace(',', '.'));
  const DA = new Map(), IMB = new Map(), doneFiles = new Set(), reports = new Map();   // DA, IMB: half-hour start -> €/MWh
  let daBusy = null, listBusy = null, imbList = [], imbAt = 0;
  let relayAt = 0, relayBusy = null;
  function relayed() { // fills DA, IMB and the report list from the server's copy; false if there is none
    if (Date.now() - relayAt < 4 * 60000) return Promise.resolve(true);
    return relayBusy ||= (async () => {
      const d = await (await get('api/ie-prices', 25000)).json();
      for (const [t, p] of d.da) DA.set(t, p);
      for (const [name, t, eur] of d.imb) { reports.set(name, Promise.resolve({ t, eur })); IMB.set(t, eur); }
      imbList = d.imb.map(r => r[0]); relayAt = imbAt = Date.now(); return true;
    })().catch(() => false).finally(() => { relayBusy = null; });
  }
  function dayAhead(now) { // one run at a time, however many callers
    return daBusy ||= (async () => {
      if (await relayed()) return;
      const d = k => new Date(now - k * 864e5).toISOString().slice(0, 10);
      const l = await (await get(`${PX}/api/v1/documents/static-reports?DPuG_ID=EA-001&page_size=20&ResourceName=MarketResult_SEM-DA&Date=${encodeURIComponent(`>=${d(4)}<=${d(-1)}`)}`)).json();
      await Promise.all(l.items.map(x => x.ResourceName).filter(n => /SEM-DA_PWR-MRC-D\+1_\d+_\d+\.csv$/.test(n) && !doneFiles.has(n)).map(async n => {
        const L = (await (await get(`${PX}/documents/${n}`)).text()).split(/\r?\n/);
        for (let i = 0; i < L.length; i++) {
          const m = /^Index prices;(\d+);EUR$/.exec(L[i]); if (!m) continue;
          const T = L[i + 1].split(';').filter(Boolean), P = L[i + 2].split(';'), step = +m[1] * 60000;
          T.forEach((s, k) => { const p = num(P[k]); if (p == null) return;
            for (let x = Date.parse(s); x < Date.parse(s) + step; x += 1800000) DA.set(x, p); });
        }
        doneFiles.add(n);
      }));
    })().finally(() => { daBusy = null; });
  }
  function listImbalance() { // the latest 100 half-hour reports (about 50 hours), listed again after 4 minutes
    if (Date.now() - imbAt < 4 * 60000) return Promise.resolve(imbList);
    return listBusy ||= (async () => {
      if (await relayed()) return imbList;
      const l = await (await get(`${SEMO}/api/v1/documents/static-reports?page_size=100&DPuG_ID=BM-026&sort_by=PublishTime&order_by=DESC`)).json();
      imbList = l.items.map(i => i.ResourceName); imbAt = Date.now(); return imbList;
    })().finally(() => { listBusy = null; });
  }
  const stampOf = n => /_(\d{12})\.xml$/.exec(n)?.[1];
  function report(name) { // { t, eur }; each report is fetched once, and again only if that failed
    if (!reports.has(name)) reports.set(name, (async () => {
      const x = await (await get(`${SEMO}/documents/${name}`)).text();
      const s = /StartTime="([^"]+)"/.exec(x), p = /ImbalanceSettlementPrice="([^"]+)"/.exec(x);
      if (!s || !p) throw new Error('no price in ' + name);
      const r = { t: Date.parse(s[1] + 'Z'), eur: Number(p[1]) }; IMB.set(r.t, r.eur); return r;
    })().catch(e => { reports.delete(name); throw e; }));
    return reports.get(name);
  }
  async function imbalance(t) { // latest published half-hour at or before t
    const key = stampUTC(t), name = (await listImbalance()).filter(n => stampOf(n) <= key).sort().pop(); if (!name) return null;
    const r = await report(name); return t - r.t <= 3 * 3600000 ? r : null;
  }
  async function history(since) { // fills DA and IMB from `since` on, for the price chart
    const imbalances = async () => {
      const key = stampUTC(since), todo = (await listImbalance()).filter(n => stampOf(n) >= key);
      await Promise.all(Array.from({ length: 8 }, async () => { for (let n; (n = todo.pop());) await report(n).catch(() => {}); }));
    };
    for (const r of await Promise.allSettled([dayAhead(Date.now()), imbalances()])) if (r.status === 'rejected') console.warn('Irish price history', r.reason);
  }
  async function priceRows() { // what server.mjs answers at /api/ie-prices
    for (const t of DA.keys()) if (t < Date.now() - 9 * 864e5) DA.delete(t);   // a server runs for weeks
    await dayAhead(Date.now());
    await history(Date.now() - 4 * 864e5);
    const names = await listImbalance();
    for (const n of reports.keys()) if (!names.includes(n)) reports.delete(n);
    const imb = (await Promise.all(names.map(n => report(n).then(r => [n, r.t, r.eur], () => null)))).filter(Boolean);
    if (!DA.size || !imb.length) throw Object.assign(new Error('no Irish prices'), { code: 502 });
    return { da: [...DA], imb };
  }
  async function prices(t) {
    await dayAhead(Date.now()).catch(e => console.warn('SEM day-ahead', e));
    const slot = Math.floor(t / 1800000) * 1800000, imb = await imbalance(t).catch(() => null), da = DA.has(slot) ? { eur: DA.get(slot) } : null;
    let prev = null;   // results appear a day late: the same time of day on the latest day listed
    for (let k = 1; k <= 4 && !da && !prev; k++) { const x = slot - k * 864e5; if (DA.has(x)) prev = { eur: DA.get(x), t: x }; }
    return { da, prev, imb };
  }
  const api = { ZONES, LINKS, compute, emptyZone, load, prices, history, DA, IMB, eirgrid, schedule, step, priceRows };
  if (typeof module !== 'undefined') module.exports = api; else root.IEGrid = api;
})(this);
