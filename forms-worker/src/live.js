// Live truck locations. When someone on the team presses Live view, the portal hands CarrierView a one-time address here
// (/live/<load>.<until>.<signature>) and the driver's app reports about every 5 seconds for 15 minutes. CarrierView signs
// nothing, so the address itself is the proof: it names the load, runs out, and can't be made without our key.
// Only the place, speed and heading are kept, for an hour. The portal reads them back through /internal/live.
import { timingSafeEqual } from "./ratecon.js";
import { json } from "./guard.js";

const MAX = 128 * 1024, KEEP = 3_600_000, ready = new WeakSet();
async function ensure(db) { if (ready.has(db)) return; await db.prepare("CREATE TABLE IF NOT EXISTS live_points (load_id INTEGER NOT NULL, at INTEGER NOT NULL, lat REAL NOT NULL, lon REAL NOT NULL, speed REAL, turn REAL, PRIMARY KEY(load_id, at))").run(); ready.add(db); }
export async function signLive(key, load, until) {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return [...new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(`live:${load}.${until}`)))].slice(0, 20).map((b) => b.toString(16).padStart(2, "0")).join("");
}
const num = (v, min, max) => { const n = v === null || v === undefined || v === "" ? NaN : Number(v); return Number.isFinite(n) && n >= min && n <= max ? n : null; };

/** POST /live/<token>: one position from CarrierView. The answer is ignored on their side; it only has to be quick. */
export async function liveHook(request, env, deps) {
  const [, load, until, sig] = new URL(request.url).pathname.match(/^\/live\/(\d{1,12})\.(\d{13})\.([a-f0-9]{40})$/) || [], now = deps.now();
  if (request.method !== "POST" || !sig || !env.RATECON_KEY || Number(until) < now || !timingSafeEqual(sig, await signLive(env.RATECON_KEY, load, until))) return json({ error: "Not found" }, 404);
  let body;
  try { const raw = await request.text(); if (raw.length > MAX) throw Error(); body = JSON.parse(raw); } catch { return json({ error: "Invalid" }, 400); }
  const p = body?.position, lat = num(p?.latitude, -90, 90), lon = num(p?.longitude, -180, 180), at = num(p?.created_at_utc, 1e9, 1e11);
  if (String(body?.load?.id) !== load || lat === null || lon === null || (!lat && !lon) || at === null || Math.abs(at * 1000 - now) > KEEP) return json({ error: "Invalid" }, 400);
  await ensure(env.RATECONS);
  await env.RATECONS.prepare("INSERT OR IGNORE INTO live_points(load_id,at,lat,lon,speed,turn) VALUES(?,?,?,?,?,?)").bind(Number(load), Math.round(at * 1000), lat, lon, num(p.speed, 0, 100), num(p.rotation, -360, 360)).run();
  if (Math.random() < 0.05) deps.later(env.RATECONS.prepare("DELETE FROM live_points WHERE at<?").bind(now - KEEP).run());
  return new Response(null, { status: 204 });
}

/** GET /internal/live?load=<id>&after=<ms>: the portal reading what came in, oldest first. */
export async function internalLive(request, env) {
  if (!env.RATECON_KEY || !timingSafeEqual(request.headers.get("Authorization") || "", "Bearer " + env.RATECON_KEY)) return json({ error: "Forbidden" }, 403);
  const q = new URL(request.url).searchParams, load = num(q.get("load"), 1, 1e12), after = num(q.get("after"), 0, 1e14) ?? 0;
  if (request.method !== "GET" || load === null) return json({ error: "Invalid" }, 400);
  await ensure(env.RATECONS);
  const rows = (await env.RATECONS.prepare("SELECT at,lat,lon,speed,turn FROM live_points WHERE load_id=? AND at>? ORDER BY at DESC LIMIT 240").bind(load, after).all()).results;
  return json({ points: rows.reverse() }, 200);
}
