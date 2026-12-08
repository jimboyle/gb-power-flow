// Runs one country's respond(t) in its own worker thread, so every module (and server/entsoe.mjs's cache with it) is
// fresh. Outbound requests, the clock and the timers are replaced:
//   record  real network, every request and response kept
//   replay  answers only from what was recorded; anything else is a "miss"
//   live    nothing replaced
// Date.now() is frozen. Timers fire only when no request is in flight: in replay at once and in order of delay, in record
// after their real delay. So a "give up after 15 s" deadline never beats a slow publisher, and a recorded reply is the
// same one replay produces.
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import { EventEmitter } from 'node:events';

const MIN = 60000;

export function runCase(job) {
  const offline = job.mode === 'replay';
  const env = { ...process.env, ENTSOE_PER_MIN: offline ? '1000000' : process.env.ENTSOE_PER_MIN || '100' };
  if (offline) { env.ENTSOE_TOKEN = 'offline'; delete env.CREDENTIALS_DIRECTORY; }
  // server.mjs keeps live replies on disk: France gets an empty directory, so nothing is answered from an earlier run
  const state = job.cc === 'fr' ? fs.mkdtempSync(path.join(os.tmpdir(), 'power-flow-test-')) : null;
  if (state) env.STATE_DIRECTORY = path.relative(process.cwd(), state);   // relative: server.mjs splits this on ':', a drive letter's too
  return new Promise(resolve => {
    const w = new Worker(new URL(import.meta.url), { workerData: { harness: job }, env, stdout: true, stderr: true });
    let log = '', out = null;
    for (const s of [w.stdout, w.stderr]) s.on('data', d => { log += d; });
    w.on('message', m => { out = m; w.terminate(); });
    w.on('error', e => { out = { crash: e.stack }; });
    w.on('exit', () => {
      if (state) fs.rmSync(state, { recursive: true, force: true });
      resolve({ ...(out || { crash: 'the worker ended without a reply' }), log });
    });
  });
}

// ---------- inside the worker
const keyOf = r => `${r.method} ${r.url}${r.body ? ' ' + r.body : ''}`;

async function work(job) {
  const real = { fetch: globalThis.fetch, setTimeout: globalThis.setTimeout, https: https.get };
  const state = { mode: job.mode, now: job.now, inflight: 0, vclock: 0 };
  const recorded = [], used = new Map(), misses = [];
  const tape = new Map();
  for (const r of job.requests || []) (tape.get(keyOf(r)) || tape.set(keyOf(r), []).get(keyOf(r))).push(r);

  // ----- timers
  const timers = new Map();
  let seq = 0, armed = false;
  const due = () => (state.mode === 'record' ? performance.now() : state.vclock);
  const arm = () => { if (!armed && timers.size) { armed = true; setImmediate(pump); } };
  function pump() {
    armed = false;
    if (state.inflight) return;   // armed again when the last request ends
    let next = null;
    for (const t of timers.values()) if (!next || t.due < next.due) next = t;
    if (!next) return;
    if (state.mode === 'record' && next.due > performance.now()) { armed = true; real.setTimeout(pump, Math.min(50, next.due - performance.now())); return; }
    state.vclock = next.due;
    timers.delete(next.id);
    next.fn(...next.args);
    arm();
  }

  // ----- requests
  function describe(url, opts = {}) {
    const body = opts.body;
    const text = body == null || body === '' ? undefined : body instanceof FormData ? JSON.stringify([...body]) : String(body);
    return { method: (opts.method || 'GET').toUpperCase(), url: String(url).replace(/([?&])securityToken=[^&]*&?/, '$1'), ...(text ? { body: text } : {}) };
  }
  function pack(buf) {
    const text = buf.toString('utf8');
    return Buffer.from(text, 'utf8').equals(buf) ? { text } : { b64: buf.toString('base64') };
  }
  // One request: { status, headers, body: Buffer }, or throws as the network did
  async function answer(url, opts, send) {
    const req = describe(url, opts), key = keyOf(req);
    if (state.mode === 'down') throw new TypeError('fetch failed');
    if (state.mode === 'hang') return new Promise(() => {});
    state.inflight++;
    try {
      let res;
      if (state.mode === 'record') {
        try {
          const got = await send();
          res = { status: got.status, headers: got.headers, ...pack(got.body) };
        } catch (e) { res = { error: e.message, name: e.name }; }
        recorded.push({ ...req, ...res });
      } else {
        const list = tape.get(key), n = used.get(key) || 0;
        used.set(key, n + 1);
        if (job.patch) res = job.patch(req);
        res ||= list?.[Math.min(n, list.length - 1)];
        if (!res) { misses.push(key.slice(0, 300)); res = { error: 'request not in the fixture' }; }
      }
      if (res.error !== undefined) throw Object.assign(new Error(res.error), { name: res.name || 'Error' });
      return { status: res.status, headers: res.headers || [], body: res.b64 !== undefined ? Buffer.from(res.b64, 'base64') : Buffer.from(res.text, 'utf8') };
    } finally { if (!--state.inflight) arm(); }
  }
  const KEPT = ['content-type', 'retry-after'];

  const fakeFetch = async (url, opts) => {
    const r = await answer(url, opts, async () => {
      const got = await real.fetch(url, opts);
      const headers = [...got.headers].filter(([k]) => KEPT.includes(k));
      for (const c of got.headers.getSetCookie()) headers.push(['set-cookie', c]);
      return { status: got.status, headers, body: Buffer.from(await got.arrayBuffer()) };
    });
    return new Response([204, 205, 304].includes(r.status) ? null : r.body, { status: r.status, headers: r.headers });
  };
  // node:https get(url, options, callback), as server/lv.mjs and server.mjs use it
  const fakeGet = (url, opts, cb) => {
    const req = Object.assign(new EventEmitter(), { destroy(e) { this.emit('error', e); } });
    answer(url, {}, () => new Promise((ok, no) => {
      real.https(url, opts, res => {
        const parts = [];
        res.on('data', d => parts.push(d)).on('error', no)
          .on('end', () => ok({ status: res.statusCode, headers: [], body: Buffer.concat(parts) }));
      }).on('error', no).on('timeout', function () { this.destroy(new Error('timed out')); });
    })).then(r => {
      let encoding = null;
      const res = Object.assign(new EventEmitter(), { statusCode: r.status, headers: {}, setEncoding(e) { encoding = e; } });
      cb(res);
      res.emit('data', encoding ? r.body.toString(encoding) : r.body);
      res.emit('end');
    }).catch(e => req.emit('error', e));
    return req;
  };

  if (job.mode !== 'live') {
    Date.now = () => state.now;
    globalThis.fetch = fakeFetch;
    https.get = fakeGet;
    globalThis.setTimeout = (fn, ms, ...args) => {
      // Node's own fetch also uses setTimeout while recording: its timers stay real
      if (state.mode === 'record' && new Error().stack.split('\n')[2]?.includes('node:')) return real.setTimeout(fn, ms, ...args);
      const id = ++seq;
      timers.set(id, { id, fn, args, due: due() + (ms || 0) });
      arm();
      return id;
    };
    const realClear = globalThis.clearTimeout;
    globalThis.clearTimeout = id => (typeof id === 'number' ? timers.delete(id) : realClear(id));
  }

  // ----- the module under test
  let mod, respond;
  if (job.cc === 'fr') {
    // server.mjs does not export franceResponse and listens when imported: take its request handler instead
    let handler;
    http.createServer = h => { handler = h; return { listen() {} }; };
    mod = await import('../server.mjs');
    respond = t => new Promise((ok, no) => {
      let code;
      handler({ url: '/api/fr' + (t == null ? '' : `?t=${t}`) }, {
        writeHead(c) { code = c; },
        end(body) { const j = JSON.parse(body); code === 200 ? ok(j) : no(Object.assign(new Error(j.error), { code })); },
      });
    });
  } else {
    // server/gas.mjs is two cases: 'gas' (its flows; the case named scheduled asks scheduled(t)) and 'gas-prices' (prices())
    mod = await import(`../server/${job.cc.split('-')[0]}.mjs`);
    respond = job.cc.endsWith('-prices') ? mod.prices : job.name === 'scheduled' ? mod.scheduled : mod.respond;
  }

  const settle = p => p.then(reply => ({ reply }), e => ({ error: { message: e.message, code: e.code ?? null } }));
  const out = {};
  if (job.run) out.value = await job.run(mod);
  else {
    // twice at once: the two must share one set of requests
    const first = settle(respond(job.t)), second = job.mode === 'replay' ? settle(respond(job.t)) : null;
    Object.assign(out, await first);
    if (second) {
      out.second = await second;
      out.twice = [...used].filter(([k, n]) => n > (tape.get(k)?.length || 0) && tape.has(k)).map(([k]) => k.slice(0, 200));
    }
    if (out.reply && job.extra) out.problems = await job.extra(out.reply, mod);
    if (out.reply && job.drift) out.drift = await job.drift(out.reply, mod).catch(e => ['not compared: ' + e.message]);
    // five minutes on, with every source hanging: a live reply is then the last good one
    if (job.stale && out.reply) {
      const before = JSON.stringify(out.reply);
      state.mode = 'hang';
      state.now += 5 * MIN;
      const after = await Promise.race([settle(respond(null)), new Promise(r => real.setTimeout(r, 1000, null))]);
      out.stale = !after ? 'no answer' : after.error ? `error ${after.error.code}` : JSON.stringify(after.reply) === before ? 'last good reply' : 'another reply';
    }
  }
  return { ...out, requests: recorded, misses };
}

if (!isMainThread && workerData?.harness) {
  const job = workerData.harness;
  const lib = await import('./lib.mjs');   // functions cannot be sent to a worker, so they are looked up here by name
  job.extra = lib.COUNTRY[job.cc]?.extra;
  if (job.mode === 'live') job.drift = lib.COUNTRY[job.cc]?.drift;
  if (job.regression) Object.assign(job, lib.REGRESSIONS[job.regression].setup(job));
  const keepAlive = setInterval(() => {}, 1000);
  parentPort.postMessage(await work(job));
  clearInterval(keepAlive);
}
