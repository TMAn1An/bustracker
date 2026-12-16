// Where is each bus? One place decides, for every source of locations:
//   - the official bus phone (tracker page /tracker/, Traccar Client with the bus token): /api/track, /api/osmand
//   - riders whose ride is verified (web app, Android app, Traccar Client with a personal r_ ID): /api/share, /api/osmand
// Each bus has ONE leader at a time, and only the leader moves the bus:
//   - the bus phone leads while it is on the route; riders are its standby (if it lies in a depot or a driver's pocket
//     away from the route, riders on the route take over);
//   - among riders, whoever leads keeps leading while their phone keeps sending (FRESH); the others are standby and
//     take over within seconds when the leader stops, goes offline or gets off.
// One leader means the bus never jitters back and forth between several phones' slightly different readings.
// Every position is stored with where it lies along the route (s), the travel direction (dir) and a measured speed,
// matched with continuity (projectNear), so a road driven twice (side road out and back, loops) does not flip it.
import { db } from './_lib.js';
import { projectNear } from './_geo.js';
import { routeFor, windows, legAt, bdNow, tripTick } from './_social.js';

export const ON_ROUTE_M = 300;                     // a bus phone further than this from the road is "away from the route"
export const FRESH = { device: 45e3, crowd: 20e3 }; // a leader that has not sent for this long is replaced
export const MAX_KMH = 130;
const STILL_M = 15, DIR_M = 25, MAX_PAST = 10 * 60e3;

/**
 * Server time at which a fix was taken. Senders say how old the fix is (`age`, ms: immune to a wrong phone clock),
 * or when it was taken (`ts`). Never in the future (a phone clock that runs fast froze the bus), at most 10 min old.
 */
export function fixTime(now, { ts, age } = {}) {
  const a = Number(age);
  if (age != null && age !== '' && Number.isFinite(a) && a >= 0) return now - Math.min(a, MAX_PAST);
  const t = Number(ts);
  if (Number.isFinite(t) && t > 0) return Math.min(now, Math.max(t, now - MAX_PAST));
  return now;
}

export async function busPos(busId) {
  return (await db().execute({ sql: 'SELECT * FROM positions WHERE bus_id = ?', args: [busId] })).rows[0] || null;
}

/**
 * A location from one source. Moves the bus if this source leads (or takes the lead), else it is standby.
 * kind: 'device' | 'crowd'; src: 'device' or the rider's user id (never shown to other students).
 * Riders' fixes come already matched to the route (s, off) and with their own direction and speed.
 * Returns { used, role: 'leader' | 'backup' (bus phone leads) | 'standby' (another rider leads), s, dir, speed, leader }.
 */
export async function publish({ busId, route, lat, lng, acc = null, ts, speed = null, heading = null, kind, src, now, s = null, off = null, dir = null }) {
  const row = await busPos(busId);
  const rowTs = row ? Math.min(Number(row.ts), now) : 0, seen = row ? Number(row.seen_at ?? row.ts) : 0;
  const same = row && route && row.route_id === route.id && row.s != null;
  if (route && s == null) {
    const reach = 300 + (MAX_KMH / 3.6) * Math.max(0, (ts - rowTs) / 1000);
    const p = projectNear(route, lat, lng, same ? Number(row.s) : null, reach);
    s = p.s; off = p.dist;
  }
  const onRoute = off != null && off <= ON_ROUTE_M;

  // ---- who leads? ----
  const incKind = row?.source === 'device' ? 'device' : 'crowd';
  const incFresh = row && row.src != null && now - seen < FRESH[incKind];
  const incOn = !row || row.off == null || Number(row.off) <= ON_ROUTE_M;
  let lead;
  if (!row || !incFresh || row.src === src) lead = true;
  else if (kind === 'device') lead = onRoute || !incOn; // the bus phone wins unless it is away from the route and a rider is on it
  else if (incKind === 'device') lead = onRoute && !incOn; // riders take over from a bus phone that is away from the route
  else lead = false; // another rider leads
  if (lead && row && ts <= rowTs) lead = false; // never replace the shown position with an older one (late or out-of-order fix)
  const leader = row && { src: row.src, kind: incKind, lat: Number(row.lat), lng: Number(row.lng), s: row.s == null ? null : Number(row.s), ts: rowTs,
    speed: row.speed == null ? null : Number(row.speed), fresh: !!incFresh, onRoute: incOn };
  if (!lead) return { used: false, role: incKind === 'device' && incFresh ? 'backup' : 'standby', s, off, leader };

  // ---- direction and speed along the route ----
  const prevS = same ? Number(row.s) : null, dt = (ts - rowTs) / 1000, ds = prevS == null ? 0 : s - prevS;
  const sameSrc = row && row.src === src;
  if (dir == null) dir = prevS != null && Math.abs(ds) >= DIR_M && dt < 120 ? Math.sign(ds) : (row?.dir != null ? Number(row.dir) : null);
  let v = speed == null ? null : Number(speed);
  if (kind === 'device' && sameSrc && prevS != null && dt >= 3 && dt <= 90) {
    // the bus phone's own speed can be stale (it often repeats the last one in a jam): trust the distance actually covered
    const measured = Math.abs(ds) < STILL_M ? 0 : Math.abs(ds) / dt;
    v = measured === 0 ? 0 : v != null ? Math.min(v, measured * 1.5 + 1) : measured;
  }
  const still = v != null && v < 1;
  const stillSince = still ? (row?.still_since != null && row.speed != null && Number(row.speed) < 1 ? Number(row.still_since) : ts) : null;

  await db().execute({
    sql: `INSERT INTO positions (bus_id, lat, lng, speed, heading, acc, ts, source, s, dir, src, seen_at, still_since, off, route_id)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
          ON CONFLICT(bus_id) DO UPDATE SET lat=excluded.lat, lng=excluded.lng, speed=excluded.speed, heading=excluded.heading, acc=excluded.acc,
            ts=excluded.ts, source=excluded.source, s=excluded.s, dir=excluded.dir, src=excluded.src, seen_at=excluded.seen_at,
            still_since=excluded.still_since, off=excluded.off, route_id=excluded.route_id
          WHERE excluded.ts > MIN(positions.ts, excluded.seen_at)`,
    args: [busId, lat, lng, v, heading, acc, ts, kind, s, dir, src, now, stillSince, off, route?.id ?? null],
  });
  return { used: true, role: 'leader', s, off, dir, speed: v, leader };
}

/** A fix from the official bus phone (tracker page or Traccar Client). */
export async function deviceFix({ token, lat, lng, speed, heading, acc, ts, age }, { sha256, num }) {
  lat = num(lat, -90, 90); lng = num(lng, -180, 180);
  if (lat === null || lng === null || !token) return { status: 400, error: 'Bad request' };
  const r = await db().execute({ sql: 'SELECT id FROM buses WHERE token_hash = ?', args: [sha256(token)] });
  if (!r.rows[0]) return { status: 401, error: 'Invalid token' };
  const busId = r.rows[0].id, now = Date.now(), ft = fixTime(now, { ts, age });
  if (now - ft > 5 * 60e3) return { status: 200, bus: busId, old: true }; // a queued fix sent late: the bus has moved on since
  const route = await routeFor(busId);
  const out = await publish({ busId, route, lat, lng, acc: num(acc, 0, 5000), ts: ft, speed: num(speed, 0, 80), heading: num(heading, 0, 360), kind: 'device', src: 'device', now });
  // trip state (waiting -> live -> arrived) during the sharing windows, from the direction the bus actually drives
  try {
    const win = await windows(), t = bdNow(), leg = legAt(win, t.min);
    if (route && leg && out.used && out.off <= ON_ROUTE_M && out.dir === (leg === 'am' ? 1 : -1))
      await tripTick(busId, leg, t.day, out.s, route.length, now, null);
  } catch (e) { console.error('deviceTrip', e); }
  return { status: 200, bus: busId, role: out.role };
}
