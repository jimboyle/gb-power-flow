// Records what test/run.mjs replays, from the live sources: test/fixtures/<cc>.json.gz.
//   node test/record.mjs [cc …]          (default: every country; needs the ENTSO-E token, see server/entsoe.mjs)
// Re-record only when a source or a server module's requests change on purpose: the new replies become the truth, so read
// the problems it prints before keeping them.
import fs from 'node:fs';
import zlib from 'node:zlib';
import { isDeepStrictEqual } from 'node:util';
import { runCase } from './harness.mjs';
import { COUNTRIES, GAS, checkGeo, checkReply } from './lib.mjs';

const H = 3600000, QH = 900000, DAY = 24 * H;
const AUTUMN = Date.parse('2026-10-25T12:30:00Z');   // the 25-hour day
const SPECIAL = { cz: ['dst'], fi: ['dst'], pt: ['dst'], si: ['dst'], gas: ['scheduled'] };
const ONLY = { 'gas-prices': ['live'] };   // prices have no past
const ENERGINET = ['dk', 'no', 'se', 'gas-prices'];   // Energinet allows about one call a minute per address

const key = () => {
  if (process.env.ENTSOE_TOKEN) return process.env.ENTSOE_TOKEN.trim();
  try { return fs.readFileSync(new URL('../entsoe.key', import.meta.url), 'utf8').trim(); } catch { return null; }
};
const token = key();
if (!token) throw new Error('no ENTSO-E token (entsoe.key or ENTSOE_TOKEN)');
const holdsToken = s => s.includes(token) || s.includes(encodeURIComponent(token));
const clean = s => s.split(token).join('***').split(encodeURIComponent(token)).join('***');

// a request that failed and then worked is not worth keeping: only the answer that worked is replayed
function prune(requests) {
  const keyOf = r => `${r.method} ${r.url} ${r.body || ''}`, good = r => r.status >= 200 && r.status < 300;
  return requests.filter((r, i) => good(r) || !requests.slice(i + 1).some(x => keyOf(x) === keyOf(r) && good(x)));
}

const wanted = process.argv.slice(2).length ? process.argv.slice(2) : [...COUNTRIES, ...GAS];
let lastEnerginet = 0, problems = 0;
fs.mkdirSync(new URL('./fixtures/', import.meta.url), { recursive: true });
for (const cc of wanted) {
  const cases = [];
  for (const name of ONLY[cc] || ['live', 'past', 'old', ...(SPECIAL[cc] || [])]) {
    if (ENERGINET.includes(cc)) { await new Promise(r => setTimeout(r, Math.max(0, lastEnerginet + 70000 - Date.now()))); }
    const now = Date.now(), floor = t => Math.floor(t / QH) * QH;
    // 'old' is a week back: station output is published days late
    const t = { live: null, scheduled: null, past: floor(now - 30 * H), old: floor(now - 7 * DAY), dst: AUTUMN }[name];
    const job = { cc, name, t, now };
    const got = await runCase({ ...job, mode: 'record' });
    if (ENERGINET.includes(cc)) lastEnerginet = Date.now();
    const say = m => { problems++; console.log(clean(`  ${cc} ${name}: ${m}`)); };
    if (got.crash || got.error) { say(got.crash || `${got.error.code} ${got.error.message}`); if (got.log) console.log(clean(got.log)); if (got.crash) continue; }
    const requests = prune(got.requests);
    const entry = { name, t, now, ...(got.error ? { error: got.error } : { reply: JSON.parse(JSON.stringify(got.reply)) }), requests };
    // replay at once: it must give the same reply with the network cut
    const again = await runCase({ ...job, mode: 'replay', requests, stale: name === 'live' });
    if (again.crash) say('replay crashed: ' + again.crash);
    if (again.misses?.length) say(`replay asked for ${again.misses.length} unrecorded request(s): ${again.misses[0]}`);
    if (!isDeepStrictEqual(entry.reply, again.reply && JSON.parse(JSON.stringify(again.reply)))) say('replay does not give the recorded reply' + (again.error ? `: ${again.error.message}` : ''));
    if (again.stale) entry.stale = again.stale;
    if (got.reply) for (const m of [...checkReply(cc, got.reply, { asked: t ?? now, offline: true, name }), ...(got.problems || [])]) say(m);
    cases.push(entry);
    console.log(`${cc} ${name}: ${requests.length} requests, ${got.reply ? `figures for ${new Date(got.reply.t).toISOString().slice(0, 16)}Z` : 'error'}${entry.stale ? `, stale: ${entry.stale}` : ''}`);
  }
  for (const m of checkGeo(cc)) { problems++; console.log(`  ${cc}: ${m}`); }
  const text = JSON.stringify({ cc, cases });
  // never write the token: not in the JSON, and not inside a zipped or base64 body
  const inside = cases.flatMap(c => c.requests).filter(r => r.b64).some(r => holdsToken(Buffer.from(r.b64, 'base64').toString('latin1')));
  if (holdsToken(text) || inside) throw new Error(`${cc}: the ENTSO-E token is in the recording; nothing written`);
  fs.writeFileSync(new URL(`./fixtures/${cc}.json.gz`, import.meta.url), zlib.gzipSync(text, { level: 9 }));
}
console.log(problems ? `\n${problems} problem(s) to look at` : '\nrecorded cleanly');
