// Tracking regression test (LOCAL ONLY, no server needed): drives the server's tracking code with a fake clock
// through real-world situations and measures what everyone else would see on the map.
//   node scripts/test-tracking.js            (uses a throw-away database in the OS temp folder)
// For each scenario it prints:
//   live     share of the time the bus was shown with a fresh location (age <= 15 s) once the rider was on board
//   lag      median distance between the real bus and the shown bus (metres)
//   back     the worst backward step of the shown bus against its real direction (metres; GPS noise is ~10 m)
//   status   what the rider's app was told most of the time
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rmSync } from 'node:fs';

const DBFILE = join(tmpdir(), `bustracker-test-${process.pid}.db`);
process.env.TURSO_DATABASE_URL = 'file:' + DBFILE;
delete process.env.TURSO_AUTH_TOKEN;

// ---- fake clock: Saturday 2026-12-19, 07:00 Bangladesh time (morning trip window, university open) ----
let NOW = Date.parse('2026-12-19T01:00:00Z');
const RealDate = Date;
globalThis.Date = class extends RealDate { constructor(...a) { super(...(a.length ? a : [NOW])); } static now() { return NOW; } };

const { db, ensureSchema, sha256 } = await import('../server/_lib.js');
const { crowdFix } = await import('../server/share.js');
const track = (await import('../server/track.js')).default;
const { SITE } = await import('../server/_config.js');

// ---- a synthetic 11 km route: far end (north) -> campus, with an out-and-back side road to a stop ----
const C = SITE.campus, rad = Math.PI / 180, kx = 111320 * Math.cos(C.lat * rad), ky = 110574;
const toLL = ([x, y]) => [+(C.lng + x / kx).toFixed(6), +(C.lat + y / ky).toFixed(6)];
const corners = [[0, 9000], [0, 6000], [700, 6000], [0, 6000], [300, 4000], [0, 2000], [0, 0]];
const pts = [corners[0]];
for (let i = 1; i < corners.length; i++) {
  const [ax, ay] = corners[i - 1], [bx, by] = corners[i], n = Math.max(1, Math.round(Math.hypot(bx - ax, by - ay) / 20));
  for (let k = 1; k <= n; k++) pts.push([ax + (bx - ax) * k / n, ay + (by - ay) * k / n]);
}
const cum = [0]; for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
const L = cum[cum.length - 1];
const at = s => { s = Math.max(0, Math.min(L, s)); let i = 1; while (i < cum.length - 1 && cum[i] < s) i++;
  const t = (s - cum[i - 1]) / ((cum[i] - cum[i - 1]) || 1); return [pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * t, pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * t]; };
// true position -> GPS reading (gaussian noise)
const gauss = () => Math.sqrt(-2 * Math.log(Math.random() || 1e-9)) * Math.cos(2 * Math.PI * Math.random());
let seed = 1; Math.random = () => ((seed = (seed * 16807) % 2147483647) / 2147483647); // repeatable
const gps = (s, sigma = 8, side = 0) => { const [x, y] = at(s); const [lng, lat] = toLL([x + gauss() * sigma + side, y + gauss() * sigma]); return { lat, lng }; };
// where a shown position lies along the route (for scoring: nearest point, close to the true s)
const along = (lat, lng, hint) => { const x = (lng - C.lng) * kx, y = (lat - C.lat) * ky; let best = null;
  for (let i = 1; i < pts.length; i++) { const [ax, ay] = pts[i - 1], [bx, by] = pts[i], dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy || 1;
    const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / l2)), d = Math.hypot(x - ax - dx * t, y - ay - dy * t), s = cum[i - 1] + t * Math.sqrt(l2);
    const score = d + (hint == null ? 0 : Math.abs(s - hint) * 0.05); if (!best || score < best.score) best = { s, d, score }; }
  return best; };

await ensureSchema();
const geometry = pts.map(toLL);
const stops = [{ name: 'Far End', lat: toLL(pts[0])[1], lng: toLL(pts[0])[0] }, { name: 'Side Road Stop', lat: toLL([700, 6000])[1], lng: toLL([700, 6000])[0] }, { name: 'Middle', lat: toLL([0, 2000])[1], lng: toLL([0, 2000])[0] }];
await db().execute({ sql: `INSERT OR REPLACE INTO routes (id,name,color,stops,geometry,updated_at) VALUES ('test','Test','#0b6e1c',?,?,?)`, args: [JSON.stringify(stops), JSON.stringify(geometry), NOW] });
await db().execute({ sql: `INSERT OR REPLACE INTO buses (id, route_id, token_hash, depart_start, depart_campus, days) VALUES ('T1','test',?,'06:30','17:40','Sat–Wed')`, args: [sha256('tok-T1')] });

async function reset() {
  for (const t of ['positions', 'share_sessions', 'share_fixes', 'trips', 'contrib']) await db().execute(`DELETE FROM ${t}`);
  await db().execute(`DELETE FROM users`);
  for (const u of ['ra', 'rb', 'rc']) await db().execute({ sql: `INSERT INTO users (id, username, key_hash, created_at, seen_at) VALUES (?,?,?,?,?)`, args: [u, 'user_' + u, sha256(u), NOW, NOW] });
}
const device = async ({ lat, lng, speed, ts }) => {
  let code; const res = { status: c => { code = c; return res; }, json: () => res };
  await track({ method: 'POST', body: { token: 'tok-T1', lat, lng, speed, acc: 8, ts } }, res); return code;
};

/**
 * Run one scenario. `bus(t)` gives the real bus { s, v } at second t; `riders` send a fix every 5 s.
 * Each rider: { id, from (s), sigma, lagS (GPS delay), net (max network delay s), side (m off the road) }.
 */
async function scenario(name, { dur, bus, riders = [], deviceFn = null, warm = 150, startAt = '2026-12-19T01:00:00Z', expect = 'live' }) {
  await reset(); NOW = Date.parse(startAt);
  const t0 = NOW, queue = [], hist = []; let lastSent = {}, statuses = {}, live = 0, liveN0 = 0, lags = [], back = 0, prevShown = null;
  for (let t = 0; t <= dur; t++) {
    NOW = t0 + t * 1000;
    const truth = bus(t);
    hist.push(truth.s);
    for (const r of riders) {
      if (r.from != null && t < r.from) continue;
      if (t - (lastSent[r.id] ?? -99) < 5) continue;
      lastSent[r.id] = t;
      const tf = Math.max(0, t - (r.lagS || 0)), p = gps(hist[tf], r.sigma ?? 8, r.side || 0);
      const delay = r.net ? Math.floor(Math.random() * r.net) : 0;
      queue.push({ at: t + delay, rid: r.id, body: { busId: 'T1', ...p, acc: 12, age: (r.lagS || 0) * 1000 + delay * 1000, speed: bus(tf).v } });
    }
    if (deviceFn) { const d = deviceFn(t, truth); if (d) await device(d); }
    for (const q of queue.filter(q => q.at === t)) {
      const r = await crowdFix(q.rid, q.body);
      const st = r.json.status || 'error:' + r.json.error; statuses[st] = (statuses[st] || 0) + 1;
    }
    for (let i = queue.length - 1; i >= 0; i--) if (queue[i].at <= t) queue.splice(i, 1);
    if (t >= warm && t % 2 === 0) {
      const p = (await db().execute(`SELECT lat, lng, ts FROM positions WHERE bus_id='T1'`)).rows[0];
      liveN0++;
      if (p && Math.abs(NOW - Number(p.ts)) <= 15e3) live++;
      if (p) {
        const a = along(Number(p.lat), Number(p.lng), truth.s);
        lags.push(Math.abs(a.s - truth.s));
        if (prevShown != null && Math.abs(truth.v) > 0.5) back = Math.max(back, -(Math.sign(truth.v) * (a.s - prevShown)));
        prevShown = a.s;
      }
    }
  }
  lags.sort((a, b) => a - b);
  const top = Object.entries(statuses).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k, v]) => `${k}×${v}`).join(' ');
  const liveN = live / Math.max(1, liveN0), row = { name, expect, liveN, backN: back, live: Math.round(100 * live / Math.max(1, liveN0)) + '%', lag: Math.round(lags[lags.length >> 1] ?? NaN) + ' m', back: Math.round(back) + ' m', status: top };
  console.log(`${name.padEnd(34)} live ${row.live.padStart(4)}   lag ${row.lag.padStart(7)}   back ${row.back.padStart(6)}   ${top}`);
  return row;
}

// speed profiles (m/s); s grows toward campus in the morning
const kmh = v => v / 3.6;
const drive = (s0, legs) => t => { let s = s0, tt = 0, v = 0; for (const [d, sp] of legs) { const k = Math.min(d, Math.max(0, t - tt)); s += kmh(sp) * k; if (t >= tt && t < tt + d) v = kmh(sp); tt += d; } return { s: Math.max(0, Math.min(L, s)), v }; };
const crawl = Array.from({ length: 30 }, (_, i) => (i % 2 ? [50, 0] : [35, 14])).flat().reduce((a, x, i, arr) => (i % 2 ? a : [...a, [x, arr[i + 1]]]), []);

console.log(`Route ${(L / 1000).toFixed(1)} km (side road out and back at 3-4.4 km)\n`);
const results = [];
results.push(await scenario('1 Normal traffic, 25 km/h', { dur: 900, bus: drive(500, [[900, 25]]), riders: [{ id: 'ra' }] }));
results.push(await scenario('2 Dhaka crawl (stop-go, ~6 km/h)', { dur: 1500, bus: drive(4600, crawl), riders: [{ id: 'ra' }] }));
results.push(await scenario('3 Long jam (10 min standstill)', { dur: 1200, bus: drive(4600, [[240, 25], [600, 0], [400, 25]]), riders: [{ id: 'ra' }], warm: 240 }));
results.push(await scenario('4 Side road out and back', { dur: 700, bus: drive(1500, [[700, 22]]), riders: [{ id: 'ra' }] }));
results.push(await scenario('5 Morning, bus driving away', { dur: 900, bus: drive(8000, [[900, -25]]), riders: [{ id: 'ra' }] }));
results.push(await scenario('6 Slow mobile network (0-9 s)', { dur: 900, bus: drive(4600, [[900, 25]]), riders: [{ id: 'ra', net: 9 }] }));
results.push(await scenario('7 Two riders, noisy + laggy GPS', { dur: 900, bus: drive(4600, [[900, 25]]), riders: [{ id: 'ra', sigma: 15 }, { id: 'rb', sigma: 15, lagS: 6 }] }));
results.push(await scenario('8 Arrive, go out, 2nd round', { dur: 1500, bus: drive(8800, [[300, 25], [60, 0], [420, -25], [60, 0], [660, 25]]), riders: [{ id: 'ra' }], warm: 150 }));
results.push(await scenario('9 Bus phone clock 4 min fast, dies', { dur: 900, bus: drive(4600, [[900, 25]]), riders: [{ id: 'ra' }],
  deviceFn: (t, b) => (t < 300 && t % 10 === 0 ? { ...gps(b.s), speed: b.v, ts: NOW + 240e3 } : null) }));
results.push(await scenario('10 Bus phone left at the depot', { dur: 900, bus: drive(4600, [[900, 25]]), riders: [{ id: 'ra' }],
  deviceFn: t => (t % 10 === 0 ? { lng: toLL([2500, 5000])[0], lat: toLL([2500, 5000])[1], speed: 0 } : null) }));
// cheating / not on a bus: the bus must never be shown from these
results.push(await scenario('11 Sharing from home beside road', { dur: 900, bus: () => ({ s: 3000, v: 0 }), riders: [{ id: 'ra', side: 40 }], warm: 0, expect: 'never' }));
results.push(await scenario('12 Walking along the road (5 km/h)', { dur: 900, bus: drive(2000, [[900, 5]]), riders: [{ id: 'ra' }], warm: 0, expect: 'never' }));
rmSync(DBFILE, { force: true });
const bad = results.filter(r => (r.expect === 'never' ? r.liveN > 0 : r.liveN < 0.9 || r.backN > 40));
console.log(bad.length ? `\nFAILED: ${bad.map(r => r.name).join(', ')}` : '\nAll scenarios passed.');
process.exit(bad.length ? 1 : 0);
