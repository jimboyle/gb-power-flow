// Mexico's limits for test/na/check.mjs.
export default {
  demand: [150, 20000],   // MW per region: Baja California Sur at night to the Noreste or Occidente on a summer afternoon
  noBalance: 'CENACE publishes no live flows between its regions: Central makes a quarter of what it uses, Noreste twice',
  check(reply, geo) {
    const out = [], z = Object.entries(reply.zones), sum = a => a.reduce((s, v) => s + v, 0);
    if (z.length < 9) out.push(`only ${z.length} of 9 regions`);
    const demand = reply.national.demand, gen = sum(Object.values(reply.national.gen));
    if (!(demand > 20000 && demand < 65000)) out.push(`national demand ${demand} MW`);
    if (!(Math.abs(gen / demand - 1) < 0.05)) out.push(`national generation ${gen} MW against demand ${demand} MW`);
    for (const [k, q] of z) for (const [f, v] of Object.entries(q.gen)) if (v > (geo.cap[k]?.[f] || 0) * 1.3 + 100) out.push(`${k} ${f} ${v} MW against ${geo.cap[k]?.[f] || 0} MW installed`);
    if (Object.keys(reply.prices).length < 9) out.push(`prices for only ${Object.keys(reply.prices).length} regions`);
    return out;
  },
};
