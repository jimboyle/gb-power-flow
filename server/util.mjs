// Helpers shared by the country modules (docs/COUNTRY.md). Not a country module itself: server.mjs only routes two-letter
// file names.
const H = 3600000;

export const bad = msg => Object.assign(new Error(msg), { code: 502 });   // what a module throws: the page shows the message
export const nap = ms => new Promise(r => setTimeout(r, ms));
export const sum = a => a.reduce((s, v) => s + v, 0);

// UTC times as text, in the three forms the modules use. Some go into publishers' URLs, so one is not swapped for another.
export const isoMin = ms => new Date(ms).toISOString().slice(0, 16) + 'Z';   // 2026-12-04T21:45Z
export const isoSec = ms => new Date(ms).toISOString().slice(0, 19) + 'Z';   // 2026-12-04T21:45:00Z
export const iso = ms => new Date(ms).toISOString();                        // 2026-12-04T21:45:00.000Z

// A figure, or null. num() takes only a number (as JSON sends one); numeric() also reads a number written as text, and
// reads '' and null as null. (cz and si keep a third kind of their own, which reads null as 0.)
export const num = v => (typeof v === 'number' && Number.isFinite(v) ? v : null);
export const numeric = v => (v === '' || v == null || !Number.isFinite(+v) ? null : +v);

// One request, tried again `wait` ms after a failure, `tries` times in all. `as`: 'json' or 'text', which need an OK
// status, or a function given the response that reads it and decides what is a failure (it is tried again too). The error
// says "<why> from <label>", the label being the URL without its query unless given; a function label writes the message.
export async function fetchRetry(url, { as = 'json', timeout = 12000, tries = 2, wait = 1000, headers, init, label } = {}) {
  for (let i = 1; ; i++) {
    try {
      const r = await fetch(url, { ...init, headers: { 'User-Agent': 'power-flow map', ...headers }, signal: AbortSignal.timeout(timeout) });
      if (typeof as === 'function') return await as(r);
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return await (as === 'json' ? r.json() : r.text());
    } catch (e) {
      if (i >= tries) throw new Error(typeof label === 'function' ? label(e.message) : `${e.message} from ${label ?? url.split('?')[0]}`);
      await nap(wait);
    }
  }
}

// ENTSO-E can take over 10 s, or queue behind other countries' requests: wait at most 18 s, inside the page's 30 s. A late
// fetch still lands in the client's cache for the next reply.
export function soon(p, ms = 18000) {
  let timer;
  return Promise.race([p, new Promise((_, no) => { timer = setTimeout(no, ms, new Error(`ENTSO-E took over ${ms / 1000} s`)); })]).finally(() => clearTimeout(timer));
}

// The page gives up after 30 s and ENTSO-E can take 20 s for one document, so a request the reply can do without is
// dropped at the deadline (a moment, in ms). It carries on into the client's cache for the next reply, and this one is not
// kept.
export function optionalBy(p, deadline, failed, empty) {
  let timer;
  const late = new Promise((_, no) => { timer = setTimeout(no, Math.max(0, deadline - Date.now()), new Error('an ENTSO-E request took too long')); });
  return Promise.race([p, late]).catch(e => { failed.push(e.message); return empty; }).finally(() => clearTimeout(timer));
}

// Requests shared and kept for `ttl` ms; a failure is not kept. One table for every module, so each key starts with
// something of the module's own. (server/nordic.mjs has one that answers with the last good value instead of a failure.)
const kept = new Map();
export function memo(key, ttl, fn) {
  for (const [k, e] of kept) if (Date.now() - e.at >= e.ttl) kept.delete(k);
  let e = kept.get(key);
  if (!e) { e = { at: Date.now(), ttl, p: fn() }; kept.set(key, e); e.p.catch(() => { if (kept.get(key) === e) kept.delete(key); }); }
  return e.p;
}

// the value of the period (quarter-hour or hour) that contains t, or undefined
export function covering(points, t) {
  let i = points.length - 1;
  while (i >= 0 && points[i][0] > t) i--;
  if (i < 0) return undefined;
  const near = points[i - 1] || points[i + 1], step = near ? Math.min(H, Math.abs(points[i][0] - near[0])) : H;
  return t - points[i][0] < step ? points[i][1] : undefined;
}
