// Countries added under docs/COUNTRY.md (and France, which predates it): zone balances from each publisher's figures, and
// the borders between every country on the map. Pure compute plus a small browser loader; works in node too.
(function (root) {
  const emptyZone = nodata => ({ gen: 0, charge: 0, ic: 0, embW: 0, embS: 0, demand: 0, net: 0, src: {}, fuel: {}, nodata });
  const pos = v => (v > 0 ? v : 0);
  const NAMES = { AT: 'Austria', BE: 'Belgium', CH: 'Switzerland', CZ: 'Czechia', DE: 'Germany', DK: 'Denmark', EE: 'Estonia', ES: 'Spain', FI: 'Finland',
    FR: 'France', GB: 'Great Britain', IE: 'Ireland', IT: 'Italy', LT: 'Lithuania', LU: 'Luxembourg', LV: 'Latvia', NL: 'Netherlands', NO: 'Norway',
    PL: 'Poland', PT: 'Portugal', RU: 'Russia', SE: 'Sweden', HU: 'Hungary', SI: 'Slovenia', SK: 'Slovakia', UA: 'Ukraine', BY: 'Belarus',
    RS: 'Serbia', BA: 'Bosnia and Herzegovina', ME: 'Montenegro', MK: 'North Macedonia', AL: 'Albania', MD: 'Moldova', GR: 'Greece', BG: 'Bulgaria',
    RO: 'Romania', HR: 'Croatia', TR: 'Türkiye', MT: 'Malta', CY: 'Cyprus', MA: 'Morocco', AD: 'Andorra' };
  // Indicative carbon intensity of power arriving from countries not modelled on the map, g/kWh (annual averages, rounded)
  const EF_ABROAD = { AT: 100, BE: 150, CH: 40, CZ: 450, DE: 380, DK: 150, ES: 150, FI: 80, FR: 50, IT: 300, LT: 200, LU: 300, NL: 330, NO: 30, PL: 650, RU: 400, SE: 30, HU: 200, SI: 250, SK: 120, UA: 300, BY: 400, RS: 600, BA: 600, ME: 400, MK: 500, AL: 30, MD: 450, GR: 350, BG: 400, RO: 250, HR: 200, TR: 450, MA: 600, AD: 100 };

  // One country under the contract: g = its geo file, d = its /api/<cc> reply. Borders are applied later, by resolve().
  function compute(cc, g, d) {
    const Z = {}, units = [];
    const add = (z, fuel, mw, kind) => { if (!(mw > 0)) return; const q = Z[z]; q[kind || 'gen'] += mw; q.src[z] = (q.src[z] || 0) + mw; q.fuel[fuel] = (q.fuel[fuel] || 0) + mw; };
    const byZone = {}; for (const u of g.units || []) (byZone[u[3]] ||= []).push(u);
    for (const z of Object.keys(g.zones)) {
      const D = d.zones && d.zones[z];
      if (!D || (D.demand == null && !D.gen)) { Z[z] = emptyZone(true); continue; }
      Z[z] = emptyZone(false);
      const cap = (g.cap && g.cap[z]) || {}, list = byZone[z] || [];
      for (const [fuel, v] of Object.entries(D.gen || {})) {
        const total = pos(v); if (!total) continue;
        const mine = list.filter(u => u[4] === fuel), met = mine.filter(u => d.units && d.units[u[0]] != null), rest = mine.filter(u => !(d.units && d.units[u[0]] != null));
        const unit = (u, mw, est) => { units.push({ u: u[0], v: mw, mw, z, x: u[1], y: u[2], lx: u[7] ?? undefined, ly: u[8] ?? undefined, land: u[9], fuel, name: u[5], cap: u[6], cty: cc, est, met: est ? 0 : 1, hour: d.unitsAt }); add(z, fuel, mw); };
        // metered stations first, scaled down only if together they exceed the zone's total for the fuel
        const sumM = met.reduce((s, u) => s + pos(d.units[u[0]]), 0), k = sumM > total ? total / sumM : 1;
        for (const u of met) if (d.units[u[0]] > 0.05) unit(u, d.units[u[0]] * k, 0);
        // the rest of the zone's output for the fuel, shared by capacity between drawn stations and the undrawn remainder
        const left = total - sumM * k, drawn = rest.reduce((s, u) => s + u[6], 0), undrawn = Math.max(0, (cap[fuel] || 0) - drawn - met.reduce((s, u) => s + u[6], 0));
        let given = sumM * k;
        for (const u of rest) { const mw = drawn + undrawn > 0 ? left * u[6] / (drawn + undrawn) : 0; if (mw > 0.05) { unit(u, mw, 1); given += mw; } }
        if (total - given > 0.5) add(z, fuel, total - given, fuel === 'Wind' ? 'embW' : fuel === 'Solar' ? 'embS' : 'gen');
      }
      Z[z].charge += pos(D.charge); Z[z].demand = D.demand ?? 0;
    }
    const nat = {}, N = d.national || {};
    if (N.gen) for (const [f, v] of Object.entries(N.gen)) { if (v > 0) nat[f] = v; }
    else for (const z in Z) for (const [f, v] of Object.entries(Z[z].fuel)) nat[f] = (nat[f] || 0) + v;
    const live = Object.keys(Z).filter(z => !Z[z].nodata);
    return { cc, zones: Z, units, nat, demand: N.demand ?? live.reduce((s, z) => s + Z[z].demand, 0), netImport: N.netImport ?? null, co2: N.co2 ?? null,
      t: d.t, source: d.source || '', notes: [...(d.notes || [])], items: (d.borders || []).map(b => ({ ...b, cc })), internal: d.internal || null,
      late: live.filter(z => d.zones[z].t).map(z => [z, d.zones[z].t]), est: live.some(z => d.zones[z].est),
      missing: Object.keys(Z).filter(z => Z[z].nodata), metered: units.filter(u => u.met).length, unitsAt: d.unitsAt || null };
  }

  // ---------- borders between countries
  // C: {cc: result} for every country on the map with data, each with `items` (its published border flows, + = into its
  // zone) and, where known, `netImport` (metered national net import). lines: every border line from the geo files, with
  // `cty` (owner). ics: Britain's links (Elexon, metered) with mw (+ = into GB). zoneCty: zone key -> cc.
  // Returns line flows: [{ line, a, A, b, B, mw }], mw + = into zone a (country A) from b (zone on the map) or country B.
  function resolve(C, lines, ics, zoneCty) {
    const up = s => s.toUpperCase(), onMap = cc => !!C[cc];
    const ctyOf = to => to.startsWith('_') ? up(zoneCty[to] || '') : to;   // a zone key or a country code -> country code
    // 1. one figure per pair of countries: metered beats scheduled, a figure naming zones beats one that does not;
    //    otherwise the country listed first alphabetically. Every figure is turned round to mean "into the first country".
    const pairs = new Map(), push = (key, f) => (pairs.get(key) || pairs.set(key, []).get(key)).push(f), groups = [];
    for (const cc in C) for (const it of C[cc].items) {
      if (it.to === 'DE_BE') { groups.push({ ...it, A: up(cc) }); continue; }   // France: Belgium and Germany as one figure, below
      const A = up(cc), B = ctyOf(it.to); if (!B || B === 'GB' || B === A) continue;
      const [P, Q] = [A, B].sort(), flip = A !== P;
      push(P + '-' + Q, { P, Q, p: flip ? (it.to.startsWith('_') ? it.to : null) : it.zone, q: flip ? it.zone : (it.to.startsWith('_') ? it.to : null), mw: flip ? -it.mw : it.mw, kind: it.kind || 'scheduled', by: A });
    }
    // RTE's one figure for Belgium and Germany together. With Belgium's own metered figure, Germany is the rest;
    // without it, each is given half (the map then draws France's own Belgian lines).
    for (const g of groups) {
      const be = (pairs.get('BE-FR') || []).filter(f => f.by === 'BE'), beIntoFR = be.length ? -be.reduce((s, f) => s + f.mw, 0) : null;
      const de = beIntoFR == null ? g.mw / 2 : g.mw - beIntoFR;   // g.mw: into France
      push('DE-FR', { P: 'DE', Q: 'FR', p: null, q: null, mw: -de, kind: 'scheduled', by: 'FR' });
      if (beIntoFR == null) push('BE-FR', { P: 'BE', Q: 'FR', p: null, q: null, mw: -(g.mw - de), kind: 'scheduled', by: 'FR' });
    }
    const chosen = [];
    for (const [key, list] of pairs) {
      if (!list.length) continue;
      // zone detail only counts on a side that has more than one zone (Germany's four control areas, Norway's five zones)
      const many = C2 => Object.values(zoneCty).filter(c => up(c) === C2).length > 1;
      const score = f => (f.kind === 'metered' ? 4 : 0) + ((f.p && many(f.P)) || (f.q && many(f.Q)) ? 2 : 0) + (f.by === f.P ? 1 : 0);
      const best = Math.max(...list.map(score)), pick = list.filter(f => score(f) === best && f.by === list.find(g => score(g) === best).by);
      chosen.push(...pick);
    }
    // 2. scheduled figures are nudged so that each country's borders add up to its metered net import
    const into = (f, cc) => (up(cc) === f.P ? f.mw : -f.mw);
    for (const cc in C) {
      const N = C[cc].netImport; if (N == null) continue;
      const mine = chosen.filter(f => f.P === up(cc) || f.Q === up(cc)), sched = mine.filter(f => f.kind !== 'metered' && f.by === up(cc));
      if (!sched.length) continue;
      const known = mine.reduce((s, f) => s + into(f, cc), 0), diff = N - known, w = sched.reduce((s, f) => s + Math.abs(f.mw), 0);   // N leaves out Britain's links
      for (const f of sched) { const d = w > 0 ? diff * Math.abs(f.mw) / w : diff / sched.length; f.mw += up(cc) === f.P ? d : -d; }
    }
    // 3. each figure shared between its pair's lines
    const out = [];
    for (const f of chosen) {
      // orient every line of this pair as P-side zone -> Q-side (zone, or country if Q is not on the map)
      const all = lines.map(l => { const L = up(l.cty), T = ctyOf(l.to);
        if (L === f.P && T === f.Q) return { line: l, pz: l.zone, qz: l.to.startsWith('_') ? l.to : null };
        if (L === f.Q && T === f.P) return { line: l, pz: l.to.startsWith('_') ? l.to : null, qz: l.zone };
        return null; }).filter(Boolean);
      let ls = all.filter(o => (!f.p || !o.pz || o.pz === f.p) && (!f.q || !o.qz || o.qz === f.q));
      // the figure names a zone no line of this border reaches: draw it on the border's lines, but book it to that zone
      if (!ls.length) ls = all.map(o => ({ ...o, pz: f.p || o.pz, qz: f.q || o.qz }));
      const S = ls.reduce((s, o) => s + (o.line.share ?? 1), 0);
      for (const o of ls) out.push({ line: o.line, a: o.pz, A: f.P, b: o.qz, B: f.Q, mw: f.mw * (o.line.share ?? 1) / (S || 1), kind: f.kind });
    }
    return out;
  }
  // Apply line flows to zone balances. Returns pipes [from, to, MW] between zones on the map, for flow tracing.
  function apply(flows, Z) {
    const pipes = [];
    const into = (z, mw, from) => { const q = Z[z]; if (!q || q.nodata) return; q.ic += mw;
      if (from.startsWith('_')) return; const k = 'X_' + from; q.src[k] = (q.src[k] || 0) + mw; q.fuel.Imports = (q.fuel.Imports || 0) + mw; };
    const out = (z, mw) => { const q = Z[z]; if (q && !q.nodata) q.charge += mw; };
    for (const f of flows) {
      const a = f.a, b = f.b, m = f.mw;   // + = into a
      if (!a && !b) continue;
      if (m > 0) { if (a) into(a, m, b || f.B); if (b) out(b, m); }
      else if (m < 0) { if (a) out(a, -m); if (b) into(b, -m, a || f.A); }
      if (a && b && !Z[a]?.nodata && !Z[b]?.nodata && m) pipes.push(m > 0 ? [b, a, m] : [a, b, -m]);
    }
    return pipes;
  }

  // ---------- loading (browser): /api/<cc> on the local server; prices kept by zone
  const PRICES = {}, IMB = {}, IMBL = {};   // zone -> Map(quarter or hour start -> €/MWh)
  async function load(cc, t, live) {
    const r = await fetch(live ? `api/${cc}` : `api/${cc}?t=${Math.round(t)}`, { signal: AbortSignal.timeout ? AbortSignal.timeout(30000) : undefined });
    if (!r.ok) throw new Error(r.status + ' api/' + cc);
    const d = await r.json();
    for (const [z, rows] of Object.entries(d.prices || {})) { const m = (PRICES[z] ||= new Map()); for (const [s, p] of rows) m.set(s, p); }
    for (const [z, rows] of Object.entries(d.imbalances || {})) { const m = (IMB[z] ||= new Map()), l = (IMBL[z] ||= new Map());
      for (const [s, long, short] of rows) { if (short != null) m.set(s, short); if (long != null) l.set(s, long); } }
    return d;
  }
  // a half-hour's price: the mean of whatever quarter-hours or hour cover it
  const at = (m, t) => { if (!m) return null; const v = [m.get(t), m.get(t + 900000)].filter(x => x != null);
    if (!v.length) { const h = Math.floor(t / 3600000) * 3600000; if (m.get(h) != null) v.push(m.get(h)); }
    return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null; };
  const priceAt = (z, t) => at(PRICES[z], t), imbAt = (z, t) => at(IMB[z], t), imbLongAt = (z, t) => at(IMBL[z], t);
  const api = { compute, resolve, apply, emptyZone, load, priceAt, imbAt, imbLongAt, PRICES, NAMES, EF_ABROAD };
  if (typeof module !== 'undefined') module.exports = api; else root.Countries = api;
})(this);
