import { sha256, num, ensureSchema } from './_lib.js';
import { deviceFix } from './_track.js';

// The tracker page on the bus phone POSTs here: { token, lat, lng, speed (m/s), heading, acc, age (ms since the fix) | ts }
export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  await ensureSchema();
  const r = await deviceFix(req.body || {}, { sha256, num });
  res.status(r.status).json(r.error ? { error: r.error } : { ok: true, role: r.role || null });
}
