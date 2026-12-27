import zlib from 'node:zlib';
// ---------- zip and xlsx, enough of each for these files
export function unzip(b) {
  let e = b.lastIndexOf(Buffer.from([0x50, 0x4b, 5, 6]));
  const n = b.readUInt16LE(e + 10), out = new Map();
  let p = b.readUInt32LE(e + 16);
  for (let i = 0; i < n; i++) {
    const method = b.readUInt16LE(p + 10), size = b.readUInt32LE(p + 20), nl = b.readUInt16LE(p + 28), skip = b.readUInt16LE(p + 30) + b.readUInt16LE(p + 32), at = b.readUInt32LE(p + 42);
    const name = b.toString('utf8', p + 46, p + 46 + nl), start = at + 30 + b.readUInt16LE(at + 26) + b.readUInt16LE(at + 28), data = b.subarray(start, start + size);
    out.set(name, () => (method === 8 ? zlib.inflateRawSync(data) : data).toString('utf8'));
    p += 46 + nl + skip;
  }
  return out;
}
export const unxml = s => s.replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n)).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
export function xlsx(buf) { // first sheet -> [{header: text}]
  const z = unzip(buf), texts = s => [...s.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map(m => m[1]).join('');
  const shared = [...(z.get('xl/sharedStrings.xml')?.() || '').matchAll(/<si>([\s\S]*?)<\/si>/g)].map(m => unxml(texts(m[1])));
  const rows = [...z.get('xl/worksheets/sheet1.xml')().matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)].map(([, r]) => {
    const row = {};
    for (const [, col, attr, body] of r.matchAll(/<c r="([A-Z]+)\d+"([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const v = body && /<v>([\s\S]*?)<\/v>/.exec(body)?.[1];
      row[col] = /t="s"/.test(attr) ? shared[+v] : /t="inlineStr"/.test(attr) ? unxml(texts(body)) : v == null ? '' : unxml(v);
    }
    return row;
  });
  const head = rows[0];
  return rows.slice(1).map(r => Object.fromEntries(Object.entries(head).map(([c, h]) => [h.trim(), r[c] ?? ''])));
}

