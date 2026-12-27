// Limits for node test/na/check.mjs us.
export default {
  // MW per zone. PJM, the largest, peaks near 150 GW and MISO near 125 GW. Zero is real: a few small balancing
  // authorities (for example Southwestern Power Administration) report next to no load.
  maxAgeHours: 32, // EIA fuel and net generation follow demand, typically overnight
  demand: [0, 170000],
  check(d) {
    const out = [], zones = Object.values(d.zones), load = zones.reduce((s, q) => s + (q.demand || 0), 0);
    if (!d.flowsAt || d.flowsAt > d.t || d.t - d.flowsAt > 48*3600000) out.push('missing or stale interchange time');
    if (zones.filter(q=>q.netImport!=null).length < 25) out.push('insufficient hourly net interchange coverage');
    if (d.recentDemand && (d.recentDemand.t<=d.t || d.recentDemand.mw < 250000)) out.push('invalid latest demand');
    if (zones.length < 45) out.push(`only ${zones.length} zones have figures`);
    if (!(load > 250000 && load < 800000)) out.push(`lower-48 demand ${Math.round(load)} MW is implausible`);
    if ((d.internal || []).length < 80) out.push(`only ${(d.internal || []).length} flows between balancing authorities`);
    for (const z of ['_PJM', '_MISO', '_ERCO', '_SWPP', '_CISO']) if (!d.zones[z]?.gen || !(d.zones[z].demand > 5000)) out.push(`${z} has no demand or generation`);
    return out;
  },
};
