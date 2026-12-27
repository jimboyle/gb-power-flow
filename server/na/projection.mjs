// Shared by the map builders and the CER throughput layer.
const D = Math.PI / 180;
const A = 6378137, E2 = 0.00669438002290, E = Math.sqrt(E2), LAT0 = 45 * D, LON0 = -98 * D;
const q = s => (1 - E2) * (s / (1 - E2 * s * s) - Math.log((1 - E * s) / (1 + E * s)) / (2 * E));
const QP = q(1), RQ = A * Math.sqrt(QP / 2);
const B1 = Math.asin(q(Math.sin(LAT0)) / QP);
const DD = A * (Math.cos(LAT0) / Math.sqrt(1 - E2 * Math.sin(LAT0) ** 2)) / (RQ * Math.cos(B1));
export function ll(lat, lon) { // degrees -> [x km, y km down]
  const b = Math.asin(q(Math.sin(lat * D)) / QP), dl = lon * D - LON0;
  const BB = RQ * Math.sqrt(2 / (1 + Math.sin(B1) * Math.sin(b) + Math.cos(B1) * Math.cos(b) * Math.cos(dl)));
  const x = BB * DD * Math.cos(b) * Math.sin(dl), y = (BB / DD) * (Math.cos(B1) * Math.sin(b) - Math.sin(B1) * Math.cos(b) * Math.cos(dl));
  return [Math.round(x / 100) / 10, Math.round(-y / 100) / 10];
}

