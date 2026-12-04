// Metropolitan France: data loading (RTE éCO2mix via the local server) and zone balances. Pure compute half; browser and node.
(function (root) {
  const REG = { 11: '_FR11', 24: '_FR24', 27: '_FR27', 28: '_FR28', 32: '_FR32', 44: '_FR44', 52: '_FR52', 53: '_FR53', 75: '_FR75', 76: '_FR76', 84: '_FR84', 93: '_FR93' };
  const ZONES = Object.values(REG), ALL = [...ZONES, '_FR94'];   // Corsica is not in RTE's regional real-time data
  // Indicative paths; weight ~ rough transfer capability (GW), used as susceptance, as for Britain and Ireland
  const LINKS = [
    ['_FR32', '_FR11', 6, 'Nord – Paris 400 kV'], ['_FR32', '_FR28', 3, 'Picardie – Normandie 400 kV'], ['_FR32', '_FR44', 3, 'Ardennes – Champagne 400 kV'],
    ['_FR28', '_FR11', 6, 'Normandie – Paris 400 kV (Paluel, Penly, Flamanville)'], ['_FR28', '_FR53', 2.5, 'Cotentin – Bretagne 400 kV'], ['_FR28', '_FR52', 2, 'Normandie – Maine 400 kV'],
    ['_FR28', '_FR24', 2, 'Normandie – Centre'], ['_FR53', '_FR52', 3, 'Bretagne – Pays de la Loire 400 kV'], ['_FR52', '_FR24', 3, 'Anjou – Touraine 400 kV'],
    ['_FR52', '_FR75', 3, 'Pays de la Loire – Poitou 400 kV'], ['_FR24', '_FR11', 6, 'Loire valley – Paris 400 kV'], ['_FR24', '_FR75', 4, 'Centre – Nouvelle-Aquitaine 400 kV'],
    ['_FR24', '_FR27', 2, 'Centre – Bourgogne'], ['_FR24', '_FR84', 3, 'Centre – Auvergne 400 kV'], ['_FR11', '_FR44', 4, 'Paris – Champagne 400 kV'],
    ['_FR11', '_FR27', 3, 'Paris – Bourgogne 400 kV'], ['_FR44', '_FR27', 4, 'Lorraine – Franche-Comté 400 kV'], ['_FR27', '_FR84', 5, 'Bourgogne – Rhône 400 kV'],
    ['_FR75', '_FR76', 4, 'Aquitaine – Midi-Pyrénées 400 kV'], ['_FR75', '_FR84', 2, 'Limousin – Auvergne'], ['_FR76', '_FR84', 4, 'Languedoc – Rhône 400 kV'],
    ['_FR76', '_FR93', 3, 'Languedoc – Provence 400 kV'], ['_FR84', '_FR93', 5, 'Rhône valley – Provence 400 kV']];
  // RTE's regional figure for each class of station, and the fuel undrawn output of that class is counted as
  const FIELD = { nuclear: 'nuclear', thermal: 'thermal', wind: 'wind', solar: 'solar', hydro: 'hydro', bio: 'bio', battery: 'battDischarge' };
  const UNDRAWN = { nuclear: 'Nuclear', thermal: 'Gas', wind: 'Wind', solar: 'Solar', hydro: 'Hydro', bio: 'Biomass', battery: 'Storage' };
  const emptyZone = nodata => ({ gen: 0, charge: 0, ic: 0, embW: 0, embS: 0, demand: 0, net: 0, src: {}, fuel: {}, nodata });
  const pos = v => (v > 0 ? v : 0);

  // fr: the /api/fr reply. ics: geo.ics with mw (+ = into GB). Returns zone balances, estimated station outputs and border flows.
  function compute(geo, fr, ics) {
    const Z = {}; for (const z of ZONES) Z[z] = emptyZone(false); Z._FR94 = emptyZone(true);
    const add = (z, fuel, mw, kind) => { if (!(mw > 0)) return; const q = Z[z]; q[kind || 'gen'] += mw; q.src[z] = (q.src[z] || 0) + mw; q.fuel[fuel] = (q.fuel[fuel] || 0) + mw; };
    const N = fr.national || {}, units = [];
    // How hard each kind of station is running nationally, so that, say, coal gets nothing when France burns no coal,
    // and offshore wind its own load factor. Capacity is the register's; output RTE's national figure.
    const capBy = {}; for (const u of geo.frUnits) { const k = u[4] + (u[8] != null ? '-off' : ''); capBy[k] = (capBy[k] || 0) + u[6]; }
    const lf = (fuel, off) => {
      if (fuel === 'Gas' || fuel === 'Oil' || fuel === 'Coal') { const v = N[{ Gas: 'gas', Oil: 'oil', Coal: 'coal' }[fuel]]; return v == null ? 1 : pos(v) / (capBy[fuel] || 1); }
      if (fuel === 'Wind' && N.wind != null && N.windOffshore != null) return off ? pos(N.windOffshore) / (capBy['Wind-off'] || 1) : pos(N.wind - N.windOffshore) / Math.max(1, (capBy.Wind || 1));
      return 1; };
    const byZone = {}; for (const u of geo.frUnits) (byZone[u[3]] ||= []).push(u);
    // RTE's metered output for the hour, per unit, added up per station in the register (several units can share one entry)
    const meas = {}; for (const [eic, mw] of Object.entries(fr.units || {})) { const id = geo.frRte && geo.frRte[eic]; if (id) meas[id] = (meas[id] || 0) + mw; }
    for (const [code, z] of Object.entries(REG)) {
      const R = fr.regions && fr.regions[code];
      if (!R || R.demand == null) { Z[z] = emptyZone(true); continue; }
      const cap = (geo.frCap && geo.frCap[z]) || {}, list = byZone[z] || [];
      for (const [cls, field] of Object.entries(FIELD)) {
        const total = pos(R[field]); if (!total) continue;
        const all = list.filter(u => u[7] === cls), metered = all.filter(u => meas[u[0]] != null), mine = all.filter(u => meas[u[0]] == null).map(u => ({ u, w: u[6] * lf(u[4], u[8] != null) }));
        const unit = (u, mw, raw, est) => { units.push({ u: u[0], v: raw, mw, z, x: u[1], y: u[2], lx: u[8] ?? undefined, ly: u[9] ?? undefined, land: u[10], fuel: u[4], name: u[5], cap: u[6], fr: 1, est, rte: est ? 0 : 1, hour: fr.unitsAt }); add(z, u[4], mw); };
        // RTE's metered units first: their hourly output, scaled down only if together they exceed the region's 15-minute total
        const sumM = metered.reduce((s, u) => s + pos(meas[u[0]]), 0), k = sumM > total ? total / sumM : 1;
        for (const u of metered) if (meas[u[0]] > 0.05) unit(u, meas[u[0]] * k, meas[u[0]], 0);
        // what is left is shared between the other stations by capacity, weighted by how hard their kind of plant runs nationally
        const left = total - sumM * k;
        const drawnCap = mine.reduce((s, x) => s + x.u[6], 0), undrawnW = Math.max(0, (cap[cls] || 0) - drawnCap - metered.reduce((s, u) => s + u[6], 0)) * (cls === 'thermal' ? lf('Gas') : 1);
        const W = mine.reduce((s, x) => s + x.w, 0) + undrawnW;
        let given = sumM * k;
        for (const { u, w } of mine) {
          const mw = W > 0 ? left * w / W : left / mine.length; if (!(mw > 0.05)) continue; given += mw;
          unit(u, mw, mw, 1);
        }
        const rest = total - given;
        if (rest > 0.5) add(z, UNDRAWN[cls], rest, cls === 'wind' ? 'embW' : cls === 'solar' ? 'embS' : 'gen');
      }
      Z[z].charge += Math.abs(Math.min(0, R.pumping || 0)) + Math.abs(R.battCharge || 0);
      Z[z].demand = R.demand; Z[z].rte = R.exchange;
    }
    // Borders. Britain's links are metered by Elexon; for the others RTE gives one scheduled exchange per border, which is
    // nudged so that all borders add up to France's metered net import, and shared between regions by geo.frBorders.
    const gb = ics.filter(c => c.farSys === 'fr'), gbIn = -gb.reduce((s, c) => s + c.mw, 0);   // + = into France
    for (const c of gb) { if (!Z[c.far] || Z[c.far].nodata) continue; if (c.mw > 0) Z[c.far].charge += c.mw; else Z[c.far].ic -= c.mw; }
    const sched = Object.fromEntries(['ES', 'IT', 'CH', 'DE_BE'].map(k => [k, (N.borders && N.borders[k]) ?? 0]));
    const phys = N.exchange ?? null, sumS = Object.values(sched).reduce((a, b) => a + b, 0);
    if (phys != null) { const diff = phys - gbIn - sumS, w = Object.values(sched).reduce((a, b) => a + Math.abs(b), 0);
      for (const k in sched) sched[k] += w > 0 ? diff * Math.abs(sched[k]) / w : diff / 4; }
    const borders = (geo.frBorders || []).map(b => ({ ...b, mw: sched[b.key] * b.share }));
    for (const b of borders) { const q = Z[b.zone]; if (!q || q.nodata) continue;
      if (b.mw > 0) { q.ic += b.mw; q.src['XFR_' + b.key] = (q.src['XFR_' + b.key] || 0) + b.mw; q.fuel.Imports = (q.fuel.Imports || 0) + b.mw; } else q.charge += -b.mw; }
    let demand = 0;
    for (const z of ZONES) { const q = Z[z]; if (q.nodata) continue; q.net = q.gen + q.embW + q.embS + q.ic - q.charge - q.demand; demand += q.demand; }
    // National supply by fuel, from RTE's national figures where there are any
    const nat = {};
    const put = (f, v) => { if (v > 0) nat[f] = (nat[f] || 0) + v; };
    if (fr.national) { put('Nuclear', N.nuclear); put('Gas', N.gas); put('Oil', N.oil); put('Coal', N.coal); put('Wind', N.wind); put('Solar', N.solar); put('Hydro', N.hydro); put('Biomass', N.bio); put('Storage', N.battDischarge); }
    else for (const z of ZONES) for (const [f, v] of Object.entries(Z[z].fuel)) if (f !== 'Imports') put(f, v);
    const missing = Object.keys(REG).filter(c => !(fr.regions && fr.regions[c] && fr.regions[c].demand != null)).map(c => REG[c]);
    const late = Object.keys(REG).filter(c => fr.regions && fr.regions[c] && fr.regions[c].t).map(c => [REG[c], fr.regions[c].t]);   // regions reporting late: their latest figures
    return { zones: Z, units, nat, demand: N.demand ?? demand, icNet: phys ?? gbIn + sumS, gbIn, borders, sched, co2: N.co2 ?? null, t: fr.t, missing, late,
      metered: units.filter(u => u.rte).length, unitsAt: fr.unitsAt || null };
  }

  // ---------- loading (browser): one request to the local server, which fetches and caches RTE and Nord Pool
  // quarter-hour start (ms) -> €/MWh: day-ahead; imbalance for those short of their contracts, and for those long
  const DA = new Map(), IMB = new Map(), IMBL = new Map();
  async function load(t, live) {
    const r = await fetch(live ? 'api/fr' : `api/fr?t=${Math.round(t)}`, { signal: AbortSignal.timeout ? AbortSignal.timeout(30000) : undefined });
    if (!r.ok) throw new Error(r.status + ' api/fr');
    const d = await r.json();
    for (const [s, p] of d.prices || []) DA.set(s, p);
    for (const [s, long, short] of d.imbalances || []) { if (short != null) IMB.set(s, short); if (long != null) IMBL.set(s, long); }
    return d;
  }
  const halfHour = (m, t) => { const v = [m.get(t), m.get(t + 900000)].filter(x => x != null); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null; };   // from two quarters
  const priceAt = t => halfHour(DA, t), imbAt = t => halfHour(IMB, t), imbLongAt = t => halfHour(IMBL, t);
  const api = { REG, ZONES, ALL, LINKS, compute, emptyZone, load, DA, IMB, priceAt, imbAt, imbLongAt };
  if (typeof module !== 'undefined') module.exports = api; else root.FRGrid = api;
})(this);
