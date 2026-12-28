// Carrier bids: every load emailed to carriers carries a "Submit your rate" link to www.swiftlinkusa.com/bid/#<token>.
// The employee portal publishes loads and reads bids through the key-protected /internal/bids API; carriers see one load
// (exactly what the email shows) and send an offer. A bid is an offer only: nothing here books a carrier.
import { json } from "./guard.js";
import { isToken, newToken, timingSafeEqual } from "./ratecon.js";
import { payFor, pendingCount, sessionOf, withFactors } from "./access.js";
import { COUNTER_SCHEMA, countersFor, sendCounter } from "./counter.js";

const LINK_BASE = "https://www.swiftlinkusa.com/bid/#";
export const DAY = 86_400_000;
const BOARD_DAYS = 3; // a load nobody has updated for this long leaves the public board (its emailed link keeps working)
const EXPIRY_DAYS = 14, MAX_LOADS = 60, MAX_BIDS = 200;
export const CONTACT = "info@swiftlinkusa.com";
export const coverUrl = (ref) => "https://app.swiftlinkusa.com/apps/email-formatter/cover.html?load=" + ref;

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS bid_loads (token TEXT PRIMARY KEY, ref TEXT NOT NULL UNIQUE, data TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open',
    posted_by TEXT NOT NULL, created TEXT NOT NULL, expires TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS bids (id INTEGER PRIMARY KEY AUTOINCREMENT, ref TEXT NOT NULL, company TEXT NOT NULL, mc TEXT NOT NULL, name TEXT NOT NULL,
    phone TEXT NOT NULL, email TEXT NOT NULL, rate_cents INTEGER NOT NULL, available TEXT, note TEXT, at TEXT NOT NULL, ip TEXT)`,
  "CREATE INDEX IF NOT EXISTS bids_ref ON bids(ref)",
  // The load diagram the builder draws, as a data URL.
  "CREATE TABLE IF NOT EXISTS bid_diagrams (ref TEXT PRIMARY KEY, src TEXT NOT NULL, width INTEGER NOT NULL, height INTEGER NOT NULL)",
  // Company names looked up from FMCSA by MC number, kept a month (name is empty when FMCSA has no such MC).
  "CREATE TABLE IF NOT EXISTS bid_mcs (mc TEXT PRIMARY KEY, name TEXT NOT NULL, place TEXT NOT NULL, at TEXT NOT NULL)",
];
const ready = new WeakSet();
export async function ensure(db) { if (ready.has(db)) return; await db.batch([...SCHEMA, ...COUNTER_SCHEMA].map((s) => db.prepare(s)));
  for (const c of ["bids ADD COLUMN eta_pickup TEXT", "bids ADD COLUMN eta_delivery TEXT", "bids ADD COLUMN account_id INTEGER", "bids ADD COLUMN equipment TEXT", "bid_loads ADD COLUMN board_token TEXT", "bid_loads ADD COLUMN public INTEGER NOT NULL DEFAULT 0", "bid_loads ADD COLUMN posted TEXT"]) try { await db.prepare("ALTER TABLE " + c).run(); } catch {}
  ready.add(db); }

export const clean = (v, max) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);
export const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
export const isEmail = (v) => /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(v);
const isRef = (v) => /^\d{1,12}$/.test(v);
export const isStaff = (v) => /^[^@\s]+@swiftlinkusa\.com$/.test(v);
/** Cents from "$1,450", or 0 when it is not a sensible all-in rate. */
export const rateOf = (v) => { const raw = String(v ?? "").replace(/[$,\s]/g, ""), n = Number(raw); return /^\d+(\.\d{1,2})?$/.test(raw) && n >= 25 && n <= 100_000 ? Math.round(n * 100) : 0; };
export const dollars = (cents) => "$" + (cents / 100).toLocaleString("en-US", { minimumFractionDigits: cents % 100 ? 2 : 0, maximumFractionDigits: 2 });

/** A load from the portal, trimmed to what the carrier's email already shows. Returns null when it is not usable. */
export function parseLoad(v) {
  if (!v || typeof v !== "object" || !isRef(String(v.ref ?? ""))) return null;
  const rows = (Array.isArray(v.rows) ? v.rows : []).slice(0, 30).map((r) => ({ label: clean(r?.label, 40), lines: (Array.isArray(r?.lines) ? r.lines : []).slice(0, 12).map((l) => clean(l, 400)).filter(Boolean) })).filter((r) => r.label && r.lines.length && !/^(reference|rate)$/i.test(r.label));
  const lane = clean(v.lane, 600), by = clean(v.by, 200).toLowerCase();
  if (!lane || !isStaff(by)) return null;
  const posted = Date.parse(v.posted ?? "");
  return { ref: String(v.ref), by, public: v.public === true ? 1 : 0, posted: Number.isNaN(posted) ? null : new Date(posted).toISOString(), data: { lane, load: clean(v.load, 60), equipment: clean(v.equipment, 200), miles: clean(v.miles, 120), rows, stops: (Array.isArray(v.stops) ? v.stops : []).slice(0, 27).map((x) => clean(x, 160)).filter(Boolean) } };
}

/** The latest rate this carrier's company sent for each load, so they can see what they already bid on. Only bids made while signed in count. */
async function ownBids(db, account, refs) {
  if (!refs.length) return new Map();
  const rows = (await db.prepare("SELECT ref,rate_cents,at FROM bids WHERE id IN (SELECT max(id) FROM bids WHERE account_id=? GROUP BY ref)").bind(account).all()).results, want = new Set(refs);
  return new Map(rows.filter((b) => want.has(b.ref)).map((b) => [b.ref, { rate: dollars(b.rate_cents), at: b.at }]));
}

/** GET /loads: the load board, for approved carriers who are signed in. */
export async function carrierBoard(request, env, deps, allowed) {
  const db = env.RATECONS, now = deps.now();
  await ensure(db);
  const carrier = await sessionOf(request, db, deps);
  if (!carrier) return json({ error: "Sign in to see our loads." }, 401, allowed);
  const rows = (await db.prepare("SELECT ref,board_token,data,posted FROM bid_loads WHERE public=1 AND status='open' AND expires>? AND posted>? ORDER BY posted DESC LIMIT 100").bind(new Date(now).toISOString(), new Date(now - BOARD_DAYS * DAY).toISOString()).all()).results;
  const mine = await ownBids(db, carrier.account_id, rows.map((r) => r.ref));
  return json({ loads: rows.filter((r) => r.board_token).map((r) => {
    const d = JSON.parse(r.data), row = (re) => d.rows.find((x) => re.test(x.label))?.lines[0] || "";
    return { id: r.board_token, lane: d.lane, load: d.load, equipment: d.equipment, miles: d.miles, pickup: row(/^pickup$/i), delivery: row(/delivery$/i), weight: row(/^total weight$/i), commodity: row(/^commodity$/i), posted: r.posted, bid: mine.get(r.ref) || null };
  }) }, 200, allowed);
}

/** "Straight truck: Liftgate, Pallet jack" from the truck they picked and the options they ticked for it. */
const equipmentOf = (form) => { const truck = clean(form.get("equipment"), 60), extras = [...new Set(form.getAll("extras").slice(0, 15).map((x) => clean(x, 40)).filter(Boolean))]; return truck ? truck + (extras.length ? ": " + extras.join(", ") : "") : ""; };

/** A carrier's offer from the public form: rate, MC, phone and email; the rest is optional. Returns { bid } or { error }. */
export function parseBid(form) {
  const get = (k, max) => clean(form.get(k), max);
  const bid = { mc: mcOf(get("mc", 20)), available: get("location", 120) || get("available", 120), eta_pickup: get("eta_pickup", 80), eta_delivery: get("eta_delivery", 80), note: get("note", 500), equipment: equipmentOf(form), name: get("name", 80), email: "", phone: "" };
  const rate_cents = rateOf(get("rate", 20));
  if (!rate_cents) return { error: "Enter your all-in rate in dollars, like 1450." };
  if (!isMc(bid.mc)) return { error: "Enter your MC number." };
  // "contact" is the single box from pages opened before phone and email were both required.
  for (const v of [get("contact", 200), get("phone", 40), get("email", 200)].filter(Boolean)) {
    const digits = v.replace(/\D/g, "").replace(/^1(?=\d{10}$)/, "");
    if (isEmail(v)) bid.email ||= v.toLowerCase(); else if (!v.includes("@") && /^\d{10}$/.test(digits)) bid.phone ||= digits;
  }
  if ((!bid.phone || !bid.email) && form.has("contact")) return { error: "We now need both a phone number and an email. Reload this page to add them." };
  if (!bid.phone) return { error: "Enter a 10-digit phone number." };
  if (!bid.email) return { error: "Enter an email address, so we can answer your rate." };
  return { bid: { ...bid, rate_cents } };
}
export const mcOf = (v) => String(v ?? "").replace(/\D/g, "").replace(/^0+/, "");
export const isMc = (v) => /^\d{3,8}$/.test(v);

/** Company name for an MC from FMCSA's public census: { name, place }, name "" when there is no such MC, null when FMCSA did not answer. */
export async function lookupMc(db, mc, deps, allow = async () => true) {
  const now = deps.now(), hit = await db.prepare("SELECT name,place,at FROM bid_mcs WHERE mc=?").bind(mc).first();
  if (hit && now - Date.parse(hit.at) < (hit.name ? 30 : 1) * DAY) return { name: hit.name, place: hit.place };
  if (!(await allow())) return null;
  try {
    const url = "https://data.transportation.gov/resource/az4n-8mr2.json?" + new URLSearchParams({ $select: "legal_name,dba_name,phy_city,phy_state", $where: `docket1prefix='MC' AND docket1='${Number(mc)}'`, $limit: "1" });
    const res = await (deps.fetch || fetch)(url, { signal: AbortSignal.timeout(5000), headers: { Accept: "application/json" } });
    if (!res.ok) return null;
    const x = (await res.json())[0], out = { name: clean(x?.dba_name || x?.legal_name, 120), place: x ? [clean(x.phy_city, 60), clean(x.phy_state, 2)].filter(Boolean).join(", ") : "" };
    await db.prepare("INSERT INTO bid_mcs(mc,name,place,at) VALUES(?,?,?,?) ON CONFLICT(mc) DO UPDATE SET name=excluded.name,place=excluded.place,at=excluded.at").bind(mc, out.name, out.place, new Date(now).toISOString()).run();
    return out;
  } catch { return null; }
}

/** The email sent when a bid arrives: to whoever posted the load, with the team inbox copied. Replying goes to the carrier. */
export function bidMessage(load, data, bid, team = CONTACT) {
  const row = (k, v) => (v ? `<tr><td style="padding:5px 16px 5px 0;color:#626e83">${k}</td><td style="padding:5px 0;color:#1b2a4a"><b>${esc(v)}</b></td></tr>` : "");
  const phone = bid.phone && `(${bid.phone.slice(0, 3)}) ${bid.phone.slice(3, 6)}-${bid.phone.slice(6)}`;
  return { message: {
    subject: `${dollars(bid.rate_cents)} ${bid.was ? `new price (was ${dollars(bid.was)})` : "bid"} from ${bid.company} | ${data.lane}`.slice(0, 250),
    body: { contentType: "HTML", content: `<div style="font-family:Aptos,Calibri,Arial,sans-serif;font-size:11pt;color:#1b2a4a"><p>${bid.was ? "New price" : "New bid"} on <b>${esc(data.lane)}</b> (${esc(data.equipment)}).</p><table role="presentation" cellpadding="0" cellspacing="0">${row("Rate", dollars(bid.rate_cents))}${row("Was", bid.was ? dollars(bid.was) : "")}${row("Company", bid.company)}${row("MC", bid.mc)}${row("Contact", bid.name)}${row("Phone", phone)}${row("Email", bid.email)}${row("Equipment", bid.equipment)}${row("Truck is at", bid.available)}${row("Pickup ETA", bid.eta_pickup)}${row("Delivery ETA", bid.eta_delivery)}${row("Note", bid.note)}</table><p>${bid.signedIn ? "This carrier was signed in to the load board with an email you approved." : "The company name is FMCSA's record for that MC. Whoever filled this in may not be them. Vet the MC and call the number on file with FMCSA before booking."} <a href="${coverUrl(load.ref)}">Counter-offer or book it in Cover a Load</a>.</p></div>` },
    toRecipients: [{ emailAddress: { address: load.posted_by } }], ...(team && team.toLowerCase() !== load.posted_by ? { ccRecipients: [{ emailAddress: { address: team } }] } : {}), ...(bid.email ? { replyTo: [{ emailAddress: { address: bid.email } }] } : {}),
  }, saveToSentItems: false };
}

/** /internal/bids* — called only by the employee portal, which authenticates staff with Cloudflare Access. */
export async function internalBids(request, env, deps) {
  if (!env.RATECON_KEY || !timingSafeEqual(request.headers.get("Authorization") || "", "Bearer " + env.RATECON_KEY)) return json({ error: "Forbidden" }, 403);
  if (!isStaff(clean(request.headers.get("X-Employee-Email"), 200).toLowerCase())) return json({ error: "Employee identity required" }, 403);
  const db = env.RATECONS, url = new URL(request.url), path = url.pathname.replace(/^\/internal\/bids/, ""), now = deps.now();
  await ensure(db);
  if (path === "" && request.method === "GET") {
    const refs = (url.searchParams.get("refs") || "").split(",").filter(Boolean);
    if (refs.length > MAX_LOADS || !refs.every(isRef)) return json({ error: "Invalid loads" }, 400);
    // The portal asks this every few seconds: has anything about these bids changed? One small query, no bid details.
    if (url.searchParams.has("version")) {
      if (!refs.length) return json({ version: "" }, 200);
      const q = refs.map(() => "?").join(","), v = await db.prepare(`SELECT (SELECT max(id)||'.'||count(*) FROM bids WHERE ref IN (${q})) AS b,(SELECT max(id)||'.'||count(*)||'.'||count(answered)||'.'||sum(status='open') FROM bid_counters WHERE ref IN (${q})) AS c`).bind(...refs, ...refs).first();
      return json({ version: `${v.b}/${v.c}` }, 200);
    }
    const pending = await pendingCount(db);
    if (!refs.length) return json({ bids: [], counters: [], pending }, 200);
    // Which of these loads carriers can see right now, and when each drops off on its own.
    const shown = (await db.prepare(`SELECT ref,posted,expires FROM bid_loads WHERE public=1 AND status='open' AND posted IS NOT NULL AND ref IN (${refs.map(() => "?").join(",")})`).bind(...refs).all()).results;
    const board = Object.fromEntries(shown.map((r) => [r.ref, new Date(Math.min(Date.parse(r.posted) + BOARD_DAYS * DAY, Date.parse(r.expires))).toISOString()]));
    return json({ pending, board, counters: await countersFor(db, refs), bids: await withFactors(db, (await db.prepare(`SELECT b.id,b.ref,b.company,b.mc,b.name,b.phone,b.email,b.rate_cents,b.available,b.eta_pickup,b.eta_delivery,b.note,b.equipment,b.at,CASE WHEN b.account_id IS NULL THEN 0 ELSE 1 END AS signed_in,(SELECT CASE WHEN a.status<>'approved' THEN '' WHEN a.onboarded=1 THEN 'onboarded' ELSE 'approved' END FROM board_accounts a WHERE a.mc=b.mc) AS access,(SELECT a.factor FROM board_accounts a WHERE a.mc=b.mc AND a.status='approved') AS factor FROM bids b WHERE b.ref IN (${refs.map(() => "?").join(",")}) ORDER BY b.id DESC LIMIT 1000`).bind(...refs).all()).results) }, 200);
  }
  if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
  let input;
  try { const raw = await request.text(); if (raw.length > 600_000) throw Error(); input = JSON.parse(raw); } catch { return json({ error: "Invalid request" }, 400); }
  if (path === "/loads") {
    const loads = Array.isArray(input?.loads) && input.loads.length <= MAX_LOADS ? input.loads.map(parseLoad) : [null];
    if (loads.includes(null)) return json({ error: "Invalid loads" }, 400);
    const expires = new Date(now + EXPIRY_DAYS * DAY).toISOString(), links = {};
    // The same load keeps its link when it is edited, so emails already sent stay good and show the latest details.
    if (loads.length) await db.batch(loads.map((l) => db.prepare("INSERT INTO bid_loads(token,ref,data,posted_by,created,expires,board_token,public,posted) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(ref) DO UPDATE SET data=excluded.data,status='open',expires=excluded.expires,board_token=COALESCE(bid_loads.board_token,excluded.board_token),public=excluded.public,posted=excluded.posted").bind(newToken(), l.ref, JSON.stringify(l.data), l.by, new Date(now).toISOString(), expires, newToken(), l.public, l.posted)));
    for (const l of loads) links[l.ref] = LINK_BASE + (await db.prepare("SELECT token FROM bid_loads WHERE ref=?").bind(l.ref).first()).token;
    return json({ links }, 200);
  }
  if (path === "/diagram") { // the picture for one load; none clears it
    const d = input?.diagram, ref = String(input?.ref ?? "");
    if (!isRef(ref) || (d && (typeof d.src !== "string" || d.src.length > 500_000 || !/^data:image\/(png|jpeg);base64,[A-Za-z0-9+/=]+$/.test(d.src) || !(d.width > 0 && d.width < 9000 && d.height > 0 && d.height < 9000)))) return json({ error: "Invalid diagram" }, 400);
    await (d ? db.prepare("INSERT OR REPLACE INTO bid_diagrams(ref,src,width,height) VALUES(?,?,?,?)").bind(ref, d.src, Math.round(d.width), Math.round(d.height)) : db.prepare("DELETE FROM bid_diagrams WHERE ref=?").bind(ref)).run();
    return json({ ok: true }, 200);
  }
  if (path === "/counter") return sendCounter(input, clean(request.headers.get("X-Employee-Email"), 200).toLowerCase(), db, env, deps);
  if (path === "/delete") {
    if (!Number.isInteger(input?.id)) return json({ error: "Invalid bid" }, 400);
    await db.batch([db.prepare("DELETE FROM bids WHERE id=?").bind(input.id), db.prepare("UPDATE bid_counters SET status='withdrawn' WHERE bid_id=? AND status='open'").bind(input.id)]);
    return json({ ok: true }, 200);
  }
  if (path === "/close") {
    if (!isRef(String(input?.ref ?? ""))) return json({ error: "Invalid load" }, 400);
    // Counters end with it, so uncovering the load later doesn't bring an old price back to life.
    await db.batch([db.prepare("UPDATE bid_loads SET status='closed' WHERE ref=?").bind(String(input.ref)), db.prepare("UPDATE bid_counters SET status='withdrawn' WHERE ref=? AND status='open'").bind(String(input.ref))]);
    return json({ ok: true }, 200);
  }
  return json({ error: "Not found" }, 404);
}

/** GET /bids/<token> shows the load; GET /bids/<token>/mc/<number> names the company; POST /bids/<token> sends an offer. */
export async function publicBids(request, env, deps, allowed) {
  const [, token, askMc, askDiagram] = new URL(request.url).pathname.match(/^\/bids\/([^/]+?)(?:\/(?:mc\/(\d{1,12})|(diagram)))?$/) || [];
  const missing = () => json({ error: `This link is not valid. Email us at ${CONTACT} about this load.` }, 404, allowed);
  if (!token || !isToken(token)) return missing();
  const db = env.RATECONS;
  await ensure(db);
  const load = await db.prepare("SELECT * FROM bid_loads WHERE token=? OR board_token=?").bind(token, token).first(), fromBoard = load?.board_token === token;
  // A load taken off the board can no longer be opened from it; links we emailed are not affected.
  if (!load || (fromBoard && !load.public && load.status === "open")) return missing();
  // Board links are for approved carriers only; the link in an email we sent works without signing in.
  const carrier = fromBoard ? await sessionOf(request, db, deps) : null;
  if (fromBoard && !carrier) return json({ error: "Sign in to see this load.", signIn: true }, 401, allowed);
  const now = deps.now(), open = load.status === "open" && Date.parse(load.expires) > now, data = JSON.parse(load.data);
  // The lookup only works on an open load's link, and each visitor gets a few uncached lookups a minute.
  const ip = clean(request.headers.get("CF-Connecting-IP"), 64), allow = async () => !env.SUBMIT_LIMIT || (await env.SUBMIT_LIMIT.limit({ key: "mc:" + ip })).success;
  if (askMc !== undefined) {
    if (request.method !== "GET") return json({ error: "Method not allowed" }, 405, allowed);
    const mc = mcOf(askMc); if (!open || !isMc(mc)) return json({ name: null }, 200, allowed);
    const found = await lookupMc(db, mc, deps, allow);
    return json(found ? { name: found.name, place: found.place } : { name: null }, 200, allowed);
  }
  const diagram = open && request.method === "GET" ? await db.prepare(`SELECT ${askDiagram ? "src," : ""}width,height FROM bid_diagrams WHERE ref=?`).bind(load.ref).first() : null;
  if (askDiagram) return request.method === "GET" && diagram ? json(diagram, 200, allowed) : json({ error: "No diagram" }, 404, allowed);
  if (request.method === "GET") return json(open ? { open, ...data, diagram: !!diagram, bid: (carrier && (await ownBids(db, carrier.account_id, [load.ref])).get(load.ref)) || null, carrier: carrier && { company: carrier.company, mc: carrier.mc, email: carrier.email, phone: carrier.phone, factor: carrier.factor, pay: await payFor(db, carrier.factor) } } : { open, lane: data.lane }, 200, allowed);
  let form;
  try { form = await request.formData(); } catch { return json({ error: "Invalid submission" }, 400, allowed); }
  if (String(form.get("website") ?? "")) return json({ ok: true }, 200, allowed); // honeypot
  // A carrier on the load board already passed the check and an emailed code to sign in.
  const notHuman = carrier ? null : await deps.verifyHuman(form, request, env, allowed);
  if (notHuman) return notHuman;
  if (!open) return json({ error: `This load is no longer available. Email us at ${CONTACT} for others.` }, 409, allowed);
  // A signed-in carrier bids as the company we approved, whatever the form says.
  if (carrier) { form.set("mc", carrier.mc); for (const k of ["email", "phone"]) if (!clean(form.get(k), 200) && carrier[k]) form.set(k, carrier[k]); }
  const { bid, error } = parseBid(form);
  if (error) return json({ error }, 422, allowed);
  if ((await db.prepare("SELECT count(*) AS n FROM bids WHERE ref=?").bind(load.ref).first()).n >= MAX_BIDS) return json({ error: `We can't take more bids online for this load. Email us at ${CONTACT}.` }, 409, allowed);
  // Our own lookup, never what the page sent. A bid still counts when FMCSA is down or has no such MC.
  bid.company = carrier?.company || (await lookupMc(db, bid.mc, deps))?.name || `MC ${bid.mc}`;
  // What this carrier offered before on this load. The exact same bid sent twice is kept once and emails nobody.
  const last = await db.prepare("SELECT * FROM bids WHERE ref=? AND mc=? ORDER BY id DESC LIMIT 1").bind(load.ref, bid.mc).first();
  if (last && last.account_id === (carrier?.account_id ?? null) && ["rate_cents", "name", "phone", "email", "available", "eta_pickup", "eta_delivery", "note", "equipment"].every((k) => (last[k] ?? "") === bid[k])) return json({ ok: true, rate: dollars(bid.rate_cents) }, 200, allowed);
  const was = last && last.rate_cents !== bid.rate_cents ? last.rate_cents : 0;
  await db.prepare("INSERT INTO bids(ref,company,mc,name,phone,email,rate_cents,available,eta_pickup,eta_delivery,note,at,ip,account_id,equipment) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").bind(load.ref, bid.company, bid.mc, bid.name, bid.phone, bid.email, bid.rate_cents, bid.available, bid.eta_pickup, bid.eta_delivery, bid.note, new Date(now).toISOString(), ip, carrier?.account_id ?? null, bid.equipment).run();
  // The bid is saved either way; the portal shows it even if this email fails.
  try { await deps.sendMail(env, bidMessage(load, data, { ...bid, was, signedIn: !!carrier }, env.TO_ADDRESS)); } catch (e) { console.error("Bid email failed", e?.message || e); }
  return json({ ok: true, rate: dollars(bid.rate_cents) }, 200, allowed);
}
