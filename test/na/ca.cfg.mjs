export default {
  // 20 MW: Yukon's small isolated grid runs well under 100 MW for much of the year
  demand: [20,65000],
  check(reply) {
    const out=[];
    if (!Object.keys(reply.zones).length) out.push('no reporting provinces');
    if (reply.zones._ON && !reply.prices._ON?.length) out.push('no Ontario price');
    if (!reply.prices._AB?.length) out.push('no Alberta pool price');
    if (reply.zones._AB && !reply.internal.some(([a,b])=>a==='_AB'&&b==='_BC')) out.push('missing Alberta intertie');
    return out;
  }
};
