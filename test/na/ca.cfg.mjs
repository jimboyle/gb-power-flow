export default {
  demand: [100,65000],
  check(reply) {
    const out=[];
    if (!Object.keys(reply.zones).length) out.push('no reporting provinces');
    if (reply.zones._ON && !reply.prices._ON?.length) out.push('no Ontario price');
    if (reply.zones._AB && !reply.internal.some(([a,b])=>a==='_AB'&&b==='_BC')) out.push('missing Alberta intertie');
    return out;
  }
};
