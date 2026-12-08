// node test/run.mjs [cc …]          offline: replay test/fixtures, compare each reply exactly, check it (test/lib.mjs)
// node test/run.mjs --live [cc …]   respond(null) against the real sources, checks only
import fs from 'node:fs';
import os from 'node:os';
import zlib from 'node:zlib';
import { runCase } from './harness.mjs';
import { COUNTRIES, COUNTRY, GAS, REGRESSIONS, checkGeo, checkReply } from './lib.mjs';

const started = performance.now();
const args = process.argv.slice(2), live = args.includes('--live');
const wanted = args.filter(a => !a.startsWith('--'));
const countries = wanted.length ? wanted : [...COUNTRIES, ...GAS];
const stamp = t => new Date(t).toISOString().slice(0, 16) + 'Z';
const plain = v => (v === undefined ? v : JSON.parse(JSON.stringify(v)));

// where two replies differ, a few paths of it
function diff(want, got, at = 'reply', out = []) {
  if (out.length >= 8 || Object.is(want, got)) return out;
  if (want && got && typeof want === 'object' && typeof got === 'object' && Array.isArray(want) === Array.isArray(got)) {
    if (Array.isArray(want) && want.length !== got.length) out.push(`${at}: ${want.length} items recorded, ${got.length} now`);
    for (const k of new Set([...Object.keys(want), ...Object.keys(got)])) diff(want[k], got[k], `${at}.${k}`, out);
  } else out.push(`${at}: recorded ${JSON.stringify(want)?.slice(0, 120)}, now ${JSON.stringify(got)?.slice(0, 120)}`);
  return out;
}

const fixtures = new Map();
function fixture(cc) {
  if (!fixtures.has(cc)) fixtures.set(cc, JSON.parse(zlib.gunzipSync(fs.readFileSync(new URL(`./fixtures/${cc}.json.gz`, import.meta.url)))));
  return fixtures.get(cc);
}

async function liveRun(cc) {
  const now = Date.now(), got = await runCase({ cc, mode: 'live', t: null, now });
  if (got.crash || got.error) return [got.crash || `${got.error.code} ${got.error.message}`];
  const d = got.reply;
  console.log(`${cc}: figures for ${stamp(d.t)}, ${Math.round((Date.now() - d.t) / 60000)} min old, reply in ${((Date.now() - now) / 1000).toFixed(1)} s`);
  for (const m of got.drift || []) console.log(`  drift (not a failure): ${m}`);
  return [...checkGeo(cc), ...checkReply(cc, d, { asked: Date.now(), offline: false, name: 'live' }), ...(got.problems || [])];
}

async function replay(cc, c) {
  const job = { cc, name: c.name, t: c.t, now: c.now, mode: 'replay', requests: c.requests };
  const got = await runCase({ ...job, stale: c.stale !== undefined });
  if (got.crash) return [got.crash];
  const out = got.misses.map(m => 'request not in the fixture: ' + m);
  out.push(...diff({ reply: c.reply, error: c.error }, { reply: plain(got.reply), error: plain(got.error) }, c.name));
  out.push(...diff(plain({ reply: got.reply, error: got.error }), plain(got.second), 'second call at the same time'));
  if (got.twice.length && c.reply) out.push('two calls at once did not share one fetch: ' + got.twice[0]);   // a failed fetch is never cached, so error cases re-fetch
  if (c.stale !== got.stale) out.push(`with the sources hanging, recorded "${c.stale}", now "${got.stale}"`);
  if (got.reply) out.push(...checkReply(cc, got.reply, { asked: c.t ?? c.now, offline: true, name: c.name }), ...(got.problems || []));
  if (out.length && got.log) out.push('module output: ' + got.log.trim().split('\n').slice(-3).join(' | '));
  return out;
}

// every source down: the module must answer 502 (or what lib.mjs's table says it does)
async function down(cc) {
  const c = fixture(cc).cases.find(c => c.name === 'past') || fixture(cc).cases.find(c => c.t != null) || fixture(cc).cases[0];
  const got = await runCase({ cc, t: c.t, now: c.now, mode: 'down' });
  const want = COUNTRY[cc]?.down ?? 502;
  return got.error?.code === want ? [] : [`with every source down, want ${want}: ${got.crash || (got.error ? `code ${got.error.code}, ${got.error.message}` : 'got a reply')}`];
}

async function regression(name) {
  const r = REGRESSIONS[name], c = fixture(r.cc).cases.find(c => c.name === r.base);
  const got = await runCase({ cc: r.cc, t: c.t, now: c.now, mode: 'replay', requests: c.requests, regression: name });
  return got.reply ? r.expect(got, c.now) : [got.crash || got.error?.message || 'no reply'];
}

const jobs = live ? countries.map(cc => [cc, () => liveRun(cc)]) : [
  ...countries.flatMap(cc => {
    if (!fs.existsSync(new URL(`./fixtures/${cc}.json.gz`, import.meta.url))) return [[cc, async () => ['no fixture: node test/record.mjs ' + cc]]];
    return [...(GAS.includes(cc) ? [] : [[`${cc} geo`, async () => checkGeo(cc)]]), ...fixture(cc).cases.map(c => [`${cc} ${c.name}`, () => replay(cc, c)]), [`${cc} down`, () => down(cc)]];
  }),
  ...Object.entries(REGRESSIONS).filter(([, r]) => countries.includes(r.cc)).map(([name]) => [name, () => regression(name)]),
];

// a few workers at once offline; one country at a time against the real sources
const results = new Array(jobs.length);
let next = 0;
await Promise.all(Array.from({ length: live ? 1 : Math.max(2, Math.min(8, os.availableParallelism() - 1)) }, async () => {
  while (next < jobs.length) { const i = next++; results[i] = await jobs[i][1](); }
}));

let failed = 0;
jobs.forEach(([label], i) => {
  if (!results[i].length) return;
  failed++;
  console.log(`FAIL ${label}`);
  for (const m of results[i].slice(0, 12)) console.log('  ' + m);
  if (results[i].length > 12) console.log(`  … and ${results[i].length - 12} more`);
});
console.log(`${jobs.length - failed}/${jobs.length} passed (${countries.filter(c => !GAS.includes(c)).length} countries${countries.some(c => GAS.includes(c)) ? ' and gas' : ''}) in ${((performance.now() - started) / 1000).toFixed(1)} s`);
process.exitCode = failed ? 1 : 0;
