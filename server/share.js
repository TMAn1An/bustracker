// Crowd mode: a rider on the bus shares their phone location for that bus.
// Every fix is checked here before it can move the bus on everyone's map (server/_track.js then decides who leads):
//   1. usable GPS accuracy                                                     (MAX_ACC)
//   2. on this bus's route (the road); one stray fix of a verified rider is ignored, not punished  (ON_ROUTE, GLITCHES)
//   3. riding a vehicle, not sitting at home or walking: VERIFY_M along the road in one direction, with
//      at least one stretch at vehicle speed (VEHICLE_KMH over 20-60 s). Works in Dhaka stop-and-go traffic,
//      where the old rule (an *average* of 8 km/h over 4 minutes) never verified anyone.
//      Faster ways in: a rider who already rode this bus today and is where the bus was last seen, or a rider
//      who moves together with the bus while the bus phone or another verified rider shows it moving.
//   4. no impossible jumps between fixes (by the time the fixes were taken, not when they arrived)   (MAX_KMH)
//   5. not moving along the road for PAUSE_MS (got off the bus) pauses the share; standing in a jam keeps the
//      bus shown as stopped until then
//   6. the bus moves in either direction: a bus driving "the other way" (to the start of its route in the
//      morning, a second pick-up round) is still shown live; XP counts on the trip direction only
//   7. late and out-of-order fixes (slow mobile network) are ignored, so the bus never jumps back
// Students' identities are never shown to other students; admins can see and block sharers.
import { db, userFrom, num, ensureSchema, getSetting } from './_lib.js';
import { projectNear, metres } from './_geo.js';
import { routeFor, windows, legAt, bdNow, tripTick, credit, windowText, END_M, calendar, busRuns, boostToday } from './_social.js';
import { publish, fixTime, busPos, MAX_KMH } from './_track.js';
import { hit } from './_ratelimit.js';
import { SITE } from './_config.js';

const MAX_ACC = 60, ON_ROUTE = 80, GLITCHES = 3;
const VERIFY_M = 400, VERIFY_SPAN = 60e3, VEHICLE_KMH = 12, BACK_M = 150;
const WINDOW = 10 * 60e3, PAUSE_MS = 15 * 60e3, MOVE_M = 40, DIR_M = 40, AGREE_M = 500, MIN_GAP = 2500, MAX_AGE = 120e3;
const FULL_RIDE_S = 600, STILL_M = 15;
// At most SLOTS riders share one bus at a time. A slot is held while the rider keeps sending (SLOT_FRESH);
// riders still being checked hold it for CHECK_HOLD at most, so someone "sharing" from home cannot block real riders.
const SLOTS = 3, SLOT_FRESH = 30e3, CHECK_HOLD = 10 * 60e3;

const MSG = {
  checking: 'Checking: keep sharing while the bus moves along the route.',
  verified: 'Live: your phone is moving this bus for everyone.',
  standby: 'Verified. Another rider on this bus is live right now; your phone takes over at once if theirs stops.',
  backup: 'Verified. The bus phone is live, so yours is on standby as a backup (half XP).',
  away_am: 'Live. The bus is driving away from campus right now; everyone still sees it. XP counts on the trip to campus.',
  away_pm: 'Live. The bus is driving toward campus right now; everyone still sees it. XP counts on the trip home.',
  disagree: 'Another verified rider is already sharing this bus; your location does not match theirs, so it is not used.',
  paused: 'Paused: you have not moved along the route for 15 minutes. Sharing resumes when the bus moves.',
  off_route: 'You are not on this bus route, so your location cannot be used.',
  weak_gps: 'GPS signal is too weak right now. Move near a window.',
  jump: 'Your location jumped impossibly far, so it was ignored.',
  arrived: 'The bus reached the end of the route. Sharing stopped. Thank you!',
  full: `${SLOTS} riders are already sharing this bus. Keep the app open: you get the next free slot automatically.`,
};
const hm = ms => new Date(ms + SITE.utcOffsetHours * 3600e3).toISOString().slice(11, 16).replace(/^(\d\d):(\d\d)$/, (_, h, m) => `${(+h % 12) || 12}:${m} ${+h < 12 ? 'AM' : 'PM'}`);

async function stop(sid) {
  await db().batch([{ sql: 'DELETE FROM share_sessions WHERE student_id = ?', args: [sid] }, { sql: 'DELETE FROM share_fixes WHERE student_id = ?', args: [sid] }], 'write');
}

export default async function handler(req, res) {
  const me = userFrom(req);
  if (!me) return res.status(401).json({ error: 'Pick a username first to share location.' });
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  await ensureSchema();
  const r = await crowdFix(me.id, req.body || {});
  res.status(r.http).json(r.json);
}

/**
 * Is this a ride in a vehicle? Looking back from the newest fix: VERIFY_M along the road in one direction over at
 * least VERIFY_SPAN without going back more than BACK_M, and somewhere a stretch at vehicle speed (not walking).
 * Returns { ok, progress (metres covered so far, for the rider's progress bar) }.
 */
export function rideCheck(fixes) {
  const n = fixes.length, last = fixes[n - 1];
  let progress = 0, ride = null;
  for (let i = n - 2; i >= 0; i--) {
    const net = last.s - fixes[i].s, dir = Math.sign(net) || 1;
    let peak = fixes[i].s, back = 0;
    for (let k = i; k < n; k++) { peak = dir > 0 ? Math.max(peak, fixes[k].s) : Math.min(peak, fixes[k].s); back = Math.max(back, dir * (peak - fixes[k].s)); }
    if (back > BACK_M) break; // older fixes go the other way: the ride starts after them
    progress = Math.max(progress, Math.abs(net));
    if (Math.abs(net) >= VERIFY_M && last.ts - fixes[i].ts >= VERIFY_SPAN) { ride = { from: i, dir }; break; }
  }
  if (!ride) return { ok: false, progress };
  // a stretch at vehicle speed: 20-60 s between two fixes, in the ride's direction
  let j = ride.from;
  for (let i = ride.from; i < n; i++) {
    while (j < n && fixes[j].ts - fixes[i].ts < 20e3) j++;
    if (j >= n) break;
    const dt = (fixes[j].ts - fixes[i].ts) / 1000;
    if (dt <= 60 && (ride.dir * (fixes[j].s - fixes[i].s) / dt) * 3.6 >= VEHICLE_KMH) return { ok: true, progress };
  }
  return { ok: false, progress };
}

/** One location fix (or stop / seat report) from a rider: from the web app, the Android app, or the Traccar Client app via /api/osmand. */
export async function crowdFix(sid, body) {
  const out = (http, json) => ({ http, json });
  const reply = (status, extra = {}) => out(200, { status: status === 'standby' ? 'verified' : status, message: MSG[status] || MSG.checking, ...extra });

  if (body.action === 'stop') { await stop(sid); return out(200, { status: 'stopped' }); }

  if ((await getSetting('crowd_enabled', '1')) !== '1') return out(403, { error: 'Location sharing by students is turned off by the admin.' });
  const acct = (await db().execute({ sql: 'SELECT u.id, (SELECT 1 FROM share_blocks b WHERE b.student_id = u.id) AS blocked FROM users u WHERE u.id = ?', args: [sid] })).rows[0];
  if (!acct) return out(401, { error: 'Your account was not found. Pick a username again.' });
  if (acct.blocked) return out(403, { error: 'Location sharing is not available for your account. Contact the transport office.' });
  // Only during trip times: morning until the bus reaches campus, evening until it reaches the end of its route.
  const win = await windows(), bt = bdNow(), leg = legAt(win, bt.min);
  if (!leg) { await stop(sid); return out(403, { error: 'Sharing is closed right now. ' + windowText(win), closed: true }); }

  // Seat report from a verified rider of this bus: "plenty" / "few" / "full" (+2 XP, up to 3 per trip)
  if (body.action === 'seats') {
    const level = ['plenty', 'few', 'full'].includes(body.level) ? body.level : null;
    const ses = (await db().execute({ sql: 'SELECT bus_id, status, last_ts, last_s FROM share_sessions WHERE student_id = ?', args: [sid] })).rows[0];
    if (!level || !ses || !['verified', 'backup'].includes(ses.status) || Date.now() - ses.last_ts > 60e3)
      return out(403, { error: 'Seat reports come from verified riders who are sharing this bus.' });
    const now = Date.now();
    // the report is valid until the bus reaches its next stop (people get on and off there); the app checks this
    await db().execute({ sql: 'UPDATE trips SET seats = ?, seats_at = ?, seats_s = ? WHERE bus_id = ? AND day = ? AND leg = ?', args: [level, now, ses.last_s ?? null, ses.bus_id, bt.day, leg] });
    if (await hit(`seat:${sid}:${bt.day}:${leg}`, 1, 5 * 60e3)) // XP at most once per 5 minutes
      await db().execute({ sql: 'UPDATE contrib SET seat_reports = seat_reports + 1 WHERE user_id = ? AND bus_id = ? AND day = ? AND leg = ?', args: [sid, ses.bus_id, bt.day, leg] });
    return out(200, { ok: true, seats: level });
  }

  const busId = String(body.busId || ''), lat = num(body.lat, -90, 90), lng = num(body.lng, -180, 180), acc = num(body.acc, 0, 100000);
  if (!busId || lat === null || lng === null) return out(400, { error: 'Bad request' });
  const route = await routeFor(busId);
  if (!route) return out(404, { error: 'This bus has no route yet.' });
  // University calendar: Sat–Wed by default, plus special open days (exams, programs); holidays closed.
  const busDays = (await db().execute({ sql: 'SELECT days FROM buses WHERE id = ?', args: [busId] })).rows[0]?.days;
  const cal = await calendar();
  if (!busRuns(cal, bt.day, busDays)) { await stop(sid); return out(403, { error: `Bus ${busId} does not run today${cal.special[bt.day]?.note ? ` (${cal.special[bt.day].note})` : ''}.`, closed: true }); }

  const now = Date.now(), ft = fixTime(now, body); // when the fix was taken (server clock)
  let ses = (await db().execute({ sql: 'SELECT * FROM share_sessions WHERE student_id = ?', args: [sid] })).rows[0];
  if (ses && ses.bus_id !== busId) { await stop(sid); ses = null; }          // switched bus: start over
  // A fix taken long ago (sent late after the phone was offline), older than one already used, or too soon after it: ignore quietly.
  if (now - ft > MAX_AGE) return reply(ses?.status || 'checking');
  if (ses && ses.fix_ts != null && ft - Number(ses.fix_ts) < MIN_GAP) return reply(ses.status);
  // Slots: a rider who is not currently holding one may start only if fewer than SLOTS others are sharing this bus.
  if (!(ses && now - ses.last_ts < SLOT_FRESH)) {
    const n = Number((await db().execute({ sql: `SELECT COUNT(*) AS n FROM share_sessions WHERE bus_id = ? AND student_id <> ? AND last_ts > ?
        AND (status IN ('verified','backup') OR (status IN ('checking','weak_gps') AND started_at > ?))`, args: [busId, sid, now - SLOT_FRESH, now - CHECK_HOLD] })).rows[0].n);
    if (n >= SLOTS) { if (ses) await stop(sid); return reply('full', { sharing: n, slots: SLOTS }); }
  }
  if (!ses) {
    await db().execute({ sql: 'INSERT INTO share_sessions (student_id, bus_id, status, started_at, last_ts) VALUES (?,?,?,?,?)', args: [sid, busId, 'checking', now, now] });
    ses = { student_id: sid, bus_id: busId, status: 'checking', started_at: now, verified_at: null, last_ts: now, jumps: 0 };
  }
  // keep: the session's status only (a fix that is not used)
  const touch = async (status, jumps = ses.jumps || 0) => db().execute({ sql: 'UPDATE share_sessions SET status=?, last_ts=?, jumps=? WHERE student_id=?', args: [status, now, jumps, sid] });
  const save = async (status, f = {}) => {
    const v = { verified_at: ses.verified_at, last_s: ses.last_s, dir: ses.dir, anchor_s: ses.anchor_s, moved_at: ses.moved_at, ...f };
    await db().execute({ sql: `UPDATE share_sessions SET status=?, last_ts=?, fix_ts=?, last_lat=?, last_lng=?, last_s=?, verified_at=?, jumps=0, dir=?, anchor_s=?, moved_at=? WHERE student_id=?`,
      args: [status, now, ft, lat, lng, v.last_s ?? null, v.verified_at ?? null, v.dir ?? null, v.anchor_s ?? null, v.moved_at ?? null, sid] });
  };
  const verified0 = ses.verified_at != null;

  // 1. accuracy: a weak fix is not used, but does not end a verified ride
  if (acc === null || acc > MAX_ACC) {
    if (verified0) { await touch(ses.status); return reply(ses.status, { message: MSG.weak_gps }); }
    await touch('weak_gps'); return reply('weak_gps');
  }
  // 4. impossible jump since the previous fix (by when the fixes were taken)
  const dt = ses.fix_ts != null ? Math.max(1, (ft - Number(ses.fix_ts)) / 1000) : null;
  if (ses.last_lat != null && dt != null) {
    const d = metres(ses.last_lat, ses.last_lng, lat, lng);
    if (d > 150 && (d / dt) * 3.6 > MAX_KMH) {
      // One jump is usually a GPS glitch: ignore that fix but keep a verified rider verified.
      // Three in a row: start over from here (and forget the old fixes, so re-checking does not get stuck on them).
      const jumps = (ses.jumps || 0) + 1;
      if (verified0 && jumps < GLITCHES) { await touch(ses.status, jumps); return reply(ses.status); }
      await db().execute({ sql: 'DELETE FROM share_fixes WHERE student_id = ?', args: [sid] });
      await save('jump', { verified_at: null, last_s: null, anchor_s: null, moved_at: null }); return reply('jump');
    }
  }
  // 2. on the route? Matched with continuity, so a road driven twice does not flip the rider back and forth.
  const p = projectNear(route, lat, lng, ses.last_s != null && dt != null && dt < 300 ? Number(ses.last_s) : null, 300 + (MAX_KMH / 3.6) * (dt || 0));
  if (p.dist > ON_ROUTE + Math.min(acc, 40)) {
    const jumps = (ses.jumps || 0) + 1;
    if (verified0 && jumps < GLITCHES) { await touch(ses.status, jumps); return reply(ses.status); } // a stray fix (tall buildings, flyover)
    await db().execute({ sql: 'DELETE FROM share_fixes WHERE student_id = ?', args: [sid] });
    await save('off_route', { verified_at: null, last_s: null, anchor_s: null, moved_at: null }); return reply('off_route');
  }
  await db().batch([
    { sql: 'INSERT INTO share_fixes (student_id, ts, s, off, lat, lng) VALUES (?,?,?,?,?,?)', args: [sid, ft, p.s, p.dist, lat, lng] },
    { sql: 'DELETE FROM share_fixes WHERE student_id = ? AND ts < ?', args: [sid, ft - WINDOW - 60e3] },
  ], 'write');
  const fixes = (await db().execute({ sql: 'SELECT ts, s FROM share_fixes WHERE student_id = ? AND ts >= ? ORDER BY ts', args: [sid, ft - WINDOW] })).rows.map(x => ({ ts: Number(x.ts), s: Number(x.s) }));

  // travel direction: the latest clear movement along the road (a bus standing still keeps its direction)
  let dir = ses.dir != null ? Number(ses.dir) : null;
  for (let i = fixes.length - 2; i >= 0 && fixes[i].ts >= ft - 180e3; i--) { const d = p.s - fixes[i].s; if (Math.abs(d) >= DIR_M) { dir = Math.sign(d); break; } }

  // 3. riding the bus?
  let verifiedAt = ses.verified_at, progress = 0;
  const pos = await busPos(busId);
  if (!verifiedAt) {
    const rc = rideCheck(fixes); progress = rc.progress;
    if (rc.ok) verifiedAt = now;
  }
  if (!verifiedAt && pos && pos.route_id === route.id && pos.s != null) {
    const bs = Number(pos.s), age = Math.max(0, (ft - Math.min(Number(pos.ts), now)) / 1000), bv = Number(pos.speed) || 0;
    // Back on the same bus: a rider who already rode it today (and lost verification, e.g. the app was in the background)
    // is trusted again at once when the fix is where the bus can be by now. Otherwise a bus stuck in traffic could never be updated again.
    const rode = age < 45 * 60 && (await db().execute({ sql: 'SELECT 1 FROM contrib WHERE user_id = ? AND bus_id = ? AND day = ? LIMIT 1', args: [sid, busId, bt.day] })).rows[0];
    if (rode && Math.abs(p.s - bs) <= 150 + (70 / 3.6) * age) verifiedAt = now;
    // Riding together with the bus: the bus is live and moving (bus phone or a verified rider), and this rider has moved with it for 30 s.
    const span = fixes.length ? fixes[fixes.length - 1].ts - fixes[0].ts : 0;
    if (!verifiedAt && pos.src !== sid && now - Number(pos.seen_at ?? pos.ts) < 15e3 && bv > 3 && fixes.length >= 4 && span >= 30e3 &&
        Math.abs(p.s - bs) <= 120 + bv * age && Math.abs(fixes[fixes.length - 1].s - fixes[0].s) >= 0.5 * bv * (span / 1000)) verifiedAt = now;
  }
  if (!verifiedAt) { await save('checking', { last_s: p.s, dir }); return reply('checking', { progress: Math.round(progress) }); }

  // 5. got off the bus? (not moving along the road for PAUSE_MS; a traffic jam shows the bus stopped until then)
  let anchor = ses.anchor_s != null ? Number(ses.anchor_s) : null, movedAt = ses.moved_at != null ? Number(ses.moved_at) : ft;
  if (anchor == null || Math.abs(p.s - anchor) >= MOVE_M) { anchor = p.s; movedAt = ft; }
  const keep = { last_s: p.s, verified_at: verifiedAt, dir, anchor_s: anchor, moved_at: movedAt };
  if (ft - movedAt > PAUSE_MS) { await save('paused', keep); return reply('paused'); }

  // Speed shown to everyone: measured from this rider's last ~30 s of fixes along the route, so a bus stuck in a jam
  // or waiting at a stop shows as stopped (the phone's own speed can be stale).
  const reported = num(body.speed, 0, 60), heading = num(body.heading, 0, 360);
  const near = fixes.filter(x => x.ts >= ft - 30e3), n0 = near[0], n1 = near[near.length - 1];
  const measured = n0 && n1.ts - n0.ts >= 8e3 ? (Math.abs(n1.s - n0.s) < STILL_M ? 0 : Math.abs(n1.s - n0.s) / ((n1.ts - n0.ts) / 1000)) : null;
  const speed = measured === 0 ? 0 : measured != null ? (reported != null ? Math.min(reported, measured * 1.5 + 1) : measured) : reported;

  // 6. move the bus (if this rider leads) — server/_track.js
  const pub = await publish({ busId, route, lat, lng, acc, ts: ft, speed, heading, kind: 'crowd', src: sid, now, s: p.s, off: p.dist, dir: dir ?? (leg === 'am' ? 1 : -1) });
  let status = pub.role === 'leader' ? 'verified' : pub.role; // 'backup' (bus phone leads) | 'standby' (another rider leads)
  if (pub.role === 'standby' && pub.leader?.fresh && metres(pub.leader.lat, pub.leader.lng, lat, lng) > AGREE_M + (pub.leader.speed || 0) * Math.abs(ft - pub.leader.ts) / 1000) status = 'disagree';
  const dbStatus = status === 'standby' ? 'verified' : status;
  await save(dbStatus, keep);
  if (status === 'disagree') return reply('disagree');

  // XP and the trip state: only on the trip direction (to campus in the morning, away from it in the evening)
  const tripDir = leg === 'am' ? 1 : -1, d = dir ?? tripDir;
  if (d !== tripDir) return reply(status === 'verified' ? `away_${leg}` : status, { status: dbStatus, speed, live: pub.role === 'leader' });
  const secs = dt == null ? 0 : Math.min(30, dt);
  const gain = ses.last_s == null || dt == null ? 0 : Math.max(0, Math.min(d * (p.s - Number(ses.last_s)), (MAX_KMH / 3.6) * dt));
  const earn = async end => {
    const trip = await tripTick(busId, leg, bt.day, p.s, route.length, now, status === 'verified' ? sid : null);
    const c = await credit({ userId: sid, routeId: route.id, busId, day: bt.day, leg, metres: gain * (status === 'backup' ? 0.5 : 1), secs, first: trip.first_user === sid, full: false, now, mult: await boostToday() });
    if (end && Number(c.secs) >= FULL_RIDE_S) Object.assign(c, await credit({ userId: sid, routeId: route.id, busId, day: bt.day, leg, metres: 0, secs: 0, first: false, full: true, now }));
    return { xp: Number(c.xp) || 0, thanks: Number(trip.thanks) || 0, tripState: trip.state };
  };
  // arrived at the end of the route in the trip direction
  if ((d > 0 && p.s >= route.length - END_M) || (d < 0 && p.s <= END_M)) {
    const e = await earn(true);
    await stop(sid);
    return reply('arrived', { ...e, arrivedAt: hm(now) });
  }
  return reply(status, { ...(await earn(false)), speed, live: pub.role === 'leader' });
}
