// GB zonal power-flow model. Pure functions; works in browser and node.
(function (root) {
  const IE = typeof module !== 'undefined' ? require('./ireland.js') : root.IEGrid;
  const FR = typeof module !== 'undefined' ? require('./france.js') : root.FRGrid;
  const CT = typeof module !== 'undefined' ? require('./countries.js') : root.Countries;
  const ZONES = ['_P','_N','_F','_G','_M','_D','_E','_B','_A','_K','_L','_H','_C','_J'];
  // Indicative inter-zone transfer paths. Weight ~ rough transfer capability (GW), used as susceptance.
  const LINKS = [
    ['_P','_N',4.5,'B4 (SSEN–SPT)'], ['_N','_F',3.4,'B6 east (Eccles–Stella)'], ['_N','_G',3.4,'B6 west (Gretna–Harker)'],
    ['_N','_D',2.2,'Western HVDC Link'], ['_F','_G',1.5,'Cumbria–Tyne'], ['_F','_M',6,'Teesside–Yorkshire'],
    ['_G','_M',4,'Pennine crossings'], ['_G','_D',6,'Cheshire / Merseyside'], ['_G','_E',4,'North West–Midlands'],
    ['_D','_E',3,'N Wales–Midlands'], ['_M','_B',8,'Trent valley'], ['_B','_E',6,'East–West Midlands'],
    ['_B','_A',4,'East Midlands–East Anglia'], ['_E','_H',3,'Midlands–Thames valley'], ['_E','_L',2,'Midlands–South West'],
    ['_E','_K',1.5,'Midlands–South Wales'], ['_K','_L',3,'Severn crossings'], ['_L','_H',3,'Wessex'],
    ['_H','_C',4,'West London'], ['_H','_J',3,'South coast'], ['_J','_C',4,'South London'],
    ['_A','_C',6,'North & East London'], ['_A','_J',3,'Thames estuary']];
  // Indicative share of GB electricity demand by DNO area (~TWh/yr, sub-national consumption statistics, rounded).
  const DEMAND = {_A:30,_B:23,_C:36,_D:12,_E:23,_F:12,_G:19,_H:27,_J:20,_K:10,_L:13,_M:23,_N:15,_P:7};
  // Indicative share of embedded (distribution-connected) capacity by area.
  const EMB_SOLAR = {_A:15,_B:10,_C:1.5,_D:4,_E:7,_F:2.5,_G:4,_H:13,_J:7,_K:7,_L:16,_M:5,_N:4,_P:2};
  const EMB_WIND  = {_A:6,_B:4,_C:0,_D:6,_E:2,_F:7,_G:5,_H:1,_J:1,_K:6,_L:5,_M:7,_N:25,_P:25};
  const norm = o => { const s = Object.values(o).reduce((a,b)=>a+b,0); const r={}; for (const k in o) r[k]=o[k]/s; return r; };
  const DS = norm(DEMAND), ES = norm(EMB_SOLAR), EW = norm(EMB_WIND);

  function fuelGroup(f, name) {
    const n = (name||'').toLowerCase();
    if (/bess|battery|storage/.test(n)) return 'Storage';
    if (/solar/.test(n)) return 'Solar';
    switch (f) {
      case 'BATTERY': return 'Storage';
      case 'SOLAR': return 'Solar';
      case 'WIND': return 'Wind';
      case 'CCGT': case 'OCGT': return 'Gas';
      case 'NUCLEAR': return 'Nuclear';
      case 'BIOMASS': return 'Biomass';
      case 'PS': case 'NPSHYD': return 'Hydro';
    }
    if (/ wf|wind|offshore/.test(n)) return 'Wind';
    return 'Other';
  }

  // Level of a piecewise-linear notification at time t (ms).
  function levelAt(recs, t) {
    for (const r of recs) {
      const a = Date.parse(r.timeFrom), b = Date.parse(r.timeTo);
      if (t >= a && t <= b) return b > a ? r.levelFrom + (r.levelTo - r.levelFrom) * (t - a) / (b - a) : r.levelTo;
    }
    return null;
  }

  // B theta = P on a connected set of zones, slack = last zone
  function dcFlow(zones, links, Z) {
    const n = zones.length, idx = Object.fromEntries(zones.map((z, i) => [z, i]));
    const Bm = Array.from({ length: n }, () => new Array(n).fill(0));
    for (const [a, b, w] of links) { const i = idx[a], j = idx[b]; Bm[i][i] += w; Bm[j][j] += w; Bm[i][j] -= w; Bm[j][i] -= w; }
    const m = n - 1, A = Bm.slice(0, m).map((r, i) => [...r.slice(0, m), Z[zones[i]].net]);
    for (let c = 0; c < m; c++) {
      let p = c; for (let r = c + 1; r < m; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r;
      [A[c], A[p]] = [A[p], A[c]];
      for (let r = 0; r < m; r++) if (r !== c) { const f = A[r][c] / A[c][c]; for (let k = c; k <= m; k++) A[r][k] -= f * A[c][k]; }
    }
    const theta = zones.map((z, i) => i < m ? A[i][m] / A[i][i] : 0);
    return { theta, flows: links.map(([a, b, w, label]) => ({ a, b, label, mw: w * (theta[idx[a]] - theta[idx[b]]) })) };
  }

  // Inputs: geo (precomputed), fuelinst (latest 5-min records), pn, boa (arrays), emb {wind, solar}, t (ms)
  function compute(geo, d) {
    const t = d.t;
    const pn = d.pn || [], boa = d.boa || [], fuelinst = d.fuelinst || [];
    const emb = d.emb || {wind:0, solar:0};
    const plants = {}; for (const p of geo.plants) plants[p[0]] = p;
    const byUnit = {}; for (const r of pn) (byUnit[r.bmUnit] ||= []).push(r);
    const acc = {}; for (const r of boa) (acc[r.bmUnit] ||= []).push(r);
    const units = [];
    let posSum = 0, unlocated = 0; const supDem = {};
    for (const u in byUnit) {
      if (u.startsWith('I_')) continue;              // interconnectors taken from FUELINST
      let v = levelAt(byUnit[u], t);
      const a = (acc[u] || []).filter(r => t >= Date.parse(r.timeFrom) && t <= Date.parse(r.timeTo));
      if (a.length) { const r = a.reduce((x, y) => y.acceptanceNumber > x.acceptanceNumber ? y : x); const lv = levelAt([r], t); if (lv != null) v = lv; }
      if (v == null || v === 0) continue;
      const p = plants[u], z = p ? p[3] : geo.gsp[u];
      if (!z) { if (v > 0) unlocated += v; continue; }
      if (!p && v < 0) { supDem[z] = (supDem[z]||0) - v; continue; }   // supplier demand BMUs: regional demand shape
      units.push({ u, v, z, x: p && p[1], y: p && p[2], lx: p && p[6], ly: p && p[7], land: p && p[8], fuel: fuelGroup(p ? p[4] : '', p ? p[5] : ''), name: p ? p[5] : u });
      if (v > 0) posSum += v;
    }
    // National totals from FUELINST (metered, 5-min). If it is missing, use unscaled PN levels and omit ICs.
    const fi = {}; for (const r of fuelinst) fi[r.fuelType] = r.generation;
    const hasFi = fuelinst.length > 0;
    let genTotal = 0, icNet = 0;
    for (const k in fi) { if (k.startsWith('INT')) icNet += fi[k]; else genTotal += fi[k]; }
    if (!hasFi) genTotal = posSum + unlocated;
    const scale = (hasFi && posSum > 0) ? genTotal / (posSum + unlocated) : 1;
    // Zone balances
    const Z = {}; for (const z of ZONES) Z[z] = { gen: 0, charge: 0, ic: 0, embW: 0, embS: 0, demand: 0, src: {}, fuel: {} };
    const addSrc = (zz, key, fuel, mw) => { zz.src[key] = (zz.src[key]||0) + mw; zz.fuel[fuel] = (zz.fuel[fuel]||0) + mw; };
    for (const x of units) {
      if (x.v > 0) { x.mw = x.v * scale; Z[x.z].gen += x.mw; addSrc(Z[x.z], x.z, x.fuel, x.mw); }
      else { x.mw = x.v; Z[x.z].charge += -x.v; }
    }
    // spread unlocated output pro rata to located generation
    if (unlocated > 0) { const tot = ZONES.reduce((s,z)=>s+Z[z].gen,0); for (const z of ZONES) { const add = unlocated*scale*Z[z].gen/tot; Z[z].gen += add; addSrc(Z[z], z, 'Other', add); } }
    const ics = geo.ics.map(c => ({ ...c, mw: fi[c.key] || 0 }));
    // a link whose far end is on the map, with data for that half-hour: its imports are traced through to their source below
    const farLive = c => !!c.far && (c.farSys === 'ie' ? !!d.ie : c.farSys === 'fr' ? !!d.fr : !!(d.cty && d.cty[c.farSys]));
    for (const c of ics) { if (c.mw > 0) { Z[c.zone].ic += c.mw; if (!farLive(c)) addSrc(Z[c.zone], c.key, 'Imports', c.mw); } else Z[c.zone].charge += -c.mw; }
    for (const z of ZONES) {
      Z[z].embW = emb.wind * EW[z]; Z[z].embS = emb.solar * ES[z];
      if (Z[z].embW) addSrc(Z[z], z, 'Wind', Z[z].embW);
      if (Z[z].embS) addSrc(Z[z], z, 'Solar', Z[z].embS);
    }
    // Demand: everything produced or imported is consumed somewhere (losses folded in), spread by indicative shares
    const supply = ZONES.reduce((s, z) => s + Z[z].gen + Z[z].ic + Z[z].embW + Z[z].embS, 0);
    const sinks  = ZONES.reduce((s, z) => s + Z[z].charge, 0);   // storage charging + exports
    const demand = supply - sinks;
    const sd = Object.values(supDem).reduce((a,b)=>a+b,0);
    const shares = sd > 5000 ? norm(Object.fromEntries(ZONES.map(z => [z, supDem[z]||0]))) : DS;
    for (const z of ZONES) { Z[z].demand = demand * shares[z]; Z[z].net = Z[z].gen + Z[z].ic + Z[z].embW + Z[z].embS - Z[z].charge - Z[z].demand; }
    // DC power flow: Britain and the island of Ireland are separate AC systems, joined only by the (metered) DC links
    const { theta, flows } = dcFlow(ZONES, LINKS, Z);
    let ie = null;
    if (d.ie) {
      ie = IE.compute(geo, d.ie, ics);
      Object.assign(Z, ie.zones); units.push(...ie.units);
      const f = dcFlow(IE.ZONES, IE.LINKS, Z); ie.flows = f.flows; flows.push(...f.flows.map(x => ({ ...x, ie: 1 })));
      ie.northSouth = f.flows.filter(x => x.a === '_NI').reduce((s, x) => s + x.mw, 0);
    } else for (const z of IE.ZONES) Z[z] = IE.emptyZone(true);
    // France and the countries under docs/COUNTRY.md: each country's own balances first, then every border at once
    const C = {}, GC = geo.cty || {};
    if (d.fr) { C.fr = FR.compute(geo, d.fr, ics); C.fr.links = FR.LINKS; }
    for (const [cc, data] of Object.entries(d.cty || {})) if (data && GC[cc]) { C[cc] = CT.compute(cc, GC[cc], data); C[cc].links = GC[cc].links || []; }
    for (const cc in C) { Object.assign(Z, C[cc].zones); units.push(...C[cc].units); }
    if (!C.fr) for (const z of FR.ALL) Z[z] = FR.emptyZone(true);   // no data this half-hour: drawn, but empty
    for (const cc in GC) if (!C[cc]) for (const z in GC[cc].zones) Z[z] = CT.emptyZone(true);
    const zoneCty = {}; for (const z of FR.ALL) zoneCty[z] = 'fr'; for (const cc in GC) for (const z in GC[cc].zones) zoneCty[z] = cc;
    // Britain's links that end in one of these countries (Elexon meters them)
    for (const c of ics) if (c.far && c.farSys !== 'ie' && C[c.farSys] && !Z[c.far].nodata) { if (c.mw > 0) Z[c.far].charge += c.mw; else Z[c.far].ic -= c.mw; }
    // every other border, from whichever side publishes the better figure; lines between two countries on the map are
    // the ones listed by the country that comes first alphabetically
    const onMap = cc => cc === 'fr' || !!GC[cc];
    // A line that names a country on the map rather than one of its zones (its builder could not know the zone keys) is
    // joined to that country's zone whose label point is nearest the line's far end
    const near = (cc, x, y) => { const zs = Object.keys(zoneCty).filter(z => zoneCty[z] === cc && geo.zones[z] && !geo.zones[z].island);
      return zs.reduce((b, z) => { const d = (geo.zones[z].cx - x) ** 2 + (geo.zones[z].cy - y) ** 2; return !b || d < b[1] ? [z, d] : b; }, null)?.[0]; };
    const lines = [...(geo.frLines || []), ...Object.entries(GC).flatMap(([cc, g]) => (g.lines || []).map(l => ({ ...l, cty: cc })))]
      .map(l => { if (l.to.startsWith('_')) return l; const o = l.to.toLowerCase(); const z = o !== l.cty && onMap(o) ? near(o, l.x2, l.y2) : null; return z ? { ...l, to: z } : l; })
      .filter(l => { const o = l.to.startsWith('_') ? zoneCty[l.to] : l.to.toLowerCase(); return !(o && onMap(o) && o < l.cty); });
    const xflows = CT.resolve(C, lines, ics, zoneCty), xpipes = CT.apply(xflows, Z);
    for (const cc in C) {
      const res = C[cc], own = Object.keys(res.zones), live = own.filter(z => !Z[z].nodata);
      // A country's published figures need not add up (Elia's total load, for one, counts local generation its by-fuel
      // figures leave out). Close the gap as Britain's model does: a shortfall is generation not in the figures, counted as
      // Other; a surplus is use not in them (losses, unmetered demand). Shared between zones by demand.
      const gap = live.reduce((s, z) => { const q = Z[z]; return s + q.gen + q.embW + q.embS + q.ic - q.charge - q.demand; }, 0), dem = live.reduce((s, z) => s + Z[z].demand, 0);
      if (dem > 0 && Math.abs(gap) > 1) {
        for (const z of live) { const q = Z[z], k = q.demand / dem;
          if (gap < 0) { q.gen += -gap * k; q.src[z] = (q.src[z] || 0) - gap * k; q.fuel.Other = (q.fuel.Other || 0) - gap * k; } else q.demand += gap * k; }
        if (gap < 0) res.nat.Other = (res.nat.Other || 0) - gap;
        if (Math.abs(gap) > 0.02 * dem && !(res.notes || []).some(n => /balance/i.test(n))) (res.notes ||= []).push(gap < 0 ? `The published figures leave ${Math.round(-gap)} MW of supply unexplained; the map counts it as other generation not in the figures.` : `Supply exceeds the published demand by ${Math.round(gap)} MW; the map counts it as demand not in the figures (losses, unmetered use).`);
      }
      for (const z of live) { const q = Z[z]; q.net = q.gen + q.embW + q.embS + q.ic - q.charge - q.demand; }
      // flows between a country's own zones: measured where the publisher gives them, otherwise the DC approximation
      const name = z => (GC[cc] && GC[cc].zones[z] ? GC[cc].zones[z].name : z);
      if (res.internal) res.flows = res.internal.filter(([a, b]) => live.includes(a) && live.includes(b)).map(([a, b, mw]) => ({ a, b, mw, label: `${name(a)} – ${name(b)} (metered)`, measured: 1 }));
      else { const links = res.links.filter(l => live.includes(l[0]) && live.includes(l[1])); res.flows = live.length > 1 && links.length ? dcFlow(live, links, Z).flows : []; }
      flows.push(...res.flows.map(x => ({ ...x, cty: cc, ...(cc === 'fr' ? { fr: 1 } : {}) })));
    }
    const fr = C.fr || null;
    // Proportional-sharing flow tracing, across every system and the links between them
    const pipes = flows.map(f => f.mw >= 0 ? [f.a, f.b, f.mw] : [f.b, f.a, -f.mw]);
    for (const c of ics) if (farLive(c) && c.mw && !Z[c.far].nodata) pipes.push(c.mw > 0 ? [c.far, c.zone, c.mw] : [c.zone, c.far, -c.mw]);
    pipes.push(...xpipes);
    const all = Object.keys(Z), into = Object.fromEntries(all.map(z => [z, pipes.filter(p => p[1] === z)]));
    const trace = key => { let m = Object.fromEntries(all.map(z => [z, {}]));   // fixed point: converges fast, and copes with loops through the DC links
      for (let n = 0; n < 80; n++) for (const z of all) { const o = { ...Z[z][key] };
        for (const [from, , mw] of into[z]) for (const k in m[from]) o[k] = (o[k] || 0) + mw * m[from][k];
        const s = Object.values(o).reduce((a, b) => a + b, 0) || 1; for (const k in o) o[k] /= s; m[z] = o; }
      return m; };
    const mix = trace('src'), fmix = trace('fuel');
    // National fuel mix from FUELINST, or from located units if FUELINST is missing
    const nat = {};
    const G = { WIND:'Wind', CCGT:'Gas', OCGT:'Gas', NUCLEAR:'Nuclear', BIOMASS:'Biomass', PS:'Hydro', NPSHYD:'Hydro', COAL:'Other', OIL:'Other', OTHER:'Other' };
    if (hasFi) {
      for (const k in fi) { if (k.startsWith('INT')) continue; const g = G[k] || 'Other'; nat[g] = (nat[g]||0) + fi[k]; }
    } else {
      for (const x of units) if (x.mw > 0) nat[x.fuel] = (nat[x.fuel]||0) + x.mw;
      if (unlocated > 0) nat.Other = (nat.Other||0) + unlocated * scale;
    }
    nat.Wind = (nat.Wind||0) + emb.wind; nat.Solar = (nat.Solar||0) + emb.solar;
    return { ie, fr, cty: C, xflows, lines, demandSource: sd > 5000 ? 'live' : 'static', zones: Z, flows, ics, units, theta, mix, fmix, nat, demand, icNet, genTotal, scale, unlocated };
  }
  const api = { ZONES, LINKS, compute, fuelGroup };
  if (typeof module !== 'undefined') module.exports = api; else root.GBFlow = api;
})(this);
