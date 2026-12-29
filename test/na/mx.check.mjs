// Offline: CENACE answering for one region with the day before, for one with this morning's figures, for one with a blank
// day and for one not at all (server/na/mx.mjs).
//   node test/na/mx.check.mjs
import assert from 'node:assert/strict';

const H = 3600000, now = Date.UTC(2026, 11, 29, 0, 6);   // 18:06 in Mexico City
Date.now = () => now;
globalThis.fetch = async (url, init) => {
  if (!String(url).includes('GraficaDemanda')) throw new Error('offline');
  const g = JSON.parse(init.body).gerencia;
  if (g === '9') throw new Error('offline');
  const last = { 3: 24, 6: 9, 2: 0 }[g] ?? 18;   // Central: the whole day before; Norte: this morning's; Baja California Sur: blank
  const rows = Array.from({ length: 24 }, (_, i) => ({ hora: String(i + 1), valorDemanda: i < last ? String(1000 + i) : ' ', valorGeneracion: i < last ? String(900 + i) : ' ' }));
  return new Response(JSON.stringify({ d: JSON.stringify(rows) }), { headers: { 'Content-Type': 'application/json' } });
};
console.warn = () => {};
const { respond } = await import('../../server/na/mx.mjs');
const d = await respond(null);
const t = Date.UTC(2026, 11, 28, 23);
assert.equal(d.t, t);
assert.equal(d.zones._MXNES.t, undefined);
assert.equal(d.zones._MXCEN.t, t - 24 * H, 'Central shows the same hour of the day before, with its time');
assert.equal(d.zones._MXCEN.demand, 1017);
assert.ok(!d.zones._MXPEN, 'a region with no figures at all is left out');
assert.equal(d.zones._MXNTE.t, t - 9 * H, 'Norte shows its latest figures, with their time');
assert.ok(!d.zones._MXBCS, 'a blank day is no figures');
assert.equal(d.national.demand, 6 * 1017 + 1008);
assert.ok(d.notes.some(n => n.startsWith('CENACE has no current figures')) && d.notes.some(n => n.startsWith('No current reading')));
console.log('ok mx: stored copies, a blank day, a silent region');
process.exit(0);
