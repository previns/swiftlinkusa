// Carrier bids: every load emailed to carriers carries a "Submit your rate" link to www.swiftlinkusa.com/bid/#<token>.
// The employee portal publishes loads and reads bids through the key-protected /internal/bids API; carriers see one load
// (exactly what the email shows) and send an offer. A bid is an offer only: nothing here books a carrier.
import { json } from "./guard.js";
import { isToken, newToken, timingSafeEqual } from "./ratecon.js";

const LINK_BASE = "https://www.swiftlinkusa.com/bid/#";
const DAY = 86_400_000;
const EXPIRY_DAYS = 14, MAX_LOADS = 60, MAX_BIDS = 200;
const CONTACT = "info@swiftlinkusa.com";

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS bid_loads (token TEXT PRIMARY KEY, ref TEXT NOT NULL UNIQUE, data TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open',
    posted_by TEXT NOT NULL, created TEXT NOT NULL, expires TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS bids (id INTEGER PRIMARY KEY AUTOINCREMENT, ref TEXT NOT NULL, company TEXT NOT NULL, mc TEXT NOT NULL, name TEXT NOT NULL,
    phone TEXT NOT NULL, email TEXT NOT NULL, rate_cents INTEGER NOT NULL, available TEXT, note TEXT, at TEXT NOT NULL, ip TEXT)`,
  "CREATE INDEX IF NOT EXISTS bids_ref ON bids(ref)",
];
const ready = new WeakSet();
async function ensure(db) { if (ready.has(db)) return; await db.batch(SCHEMA.map((s) => db.prepare(s))); ready.add(db); }

const clean = (v, max) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const isEmail = (v) => /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(v);
const isRef = (v) => /^\d{1,12}$/.test(v);
const isStaff = (v) => /^[^@\s]+@swiftlinkusa\.com$/.test(v);
const dollars = (cents) => "$" + (cents / 100).toLocaleString("en-US", { minimumFractionDigits: cents % 100 ? 2 : 0, maximumFractionDigits: 2 });

/** A load from the portal, trimmed to what the carrier's email already shows. Returns null when it is not usable. */
export function parseLoad(v) {
  if (!v || typeof v !== "object" || !isRef(String(v.ref ?? ""))) return null;
  const rows = (Array.isArray(v.rows) ? v.rows : []).slice(0, 30).map((r) => ({ label: clean(r?.label, 40), lines: (Array.isArray(r?.lines) ? r.lines : []).slice(0, 12).map((l) => clean(l, 400)).filter(Boolean) })).filter((r) => r.label && r.lines.length && !/^(reference|rate)$/i.test(r.label));
  const lane = clean(v.lane, 600), by = clean(v.by, 200).toLowerCase();
  if (!lane || !isStaff(by)) return null;
  return { ref: String(v.ref), by, data: { lane, load: clean(v.load, 60), equipment: clean(v.equipment, 200), miles: clean(v.miles, 120), rows } };
}

/** A carrier's offer from the public form. Returns { bid } or { error }. */
export function parseBid(form) {
  const get = (k, max) => clean(form.get(k), max);
  const bid = { company: get("company", 120), mc: get("mc", 20).replace(/\D/g, "").replace(/^0+/, ""), name: get("name", 80), email: get("email", 200).toLowerCase(), available: get("available", 120), note: get("note", 500) };
  const digits = get("phone", 40).replace(/\D/g, "").replace(/^1(?=\d{10}$)/, ""), raw = get("rate", 20).replace(/[$,\s]/g, ""), rate = Number(raw);
  if (!bid.company) return { error: "Enter your company name." };
  if (!/^\d{3,8}$/.test(bid.mc)) return { error: "Enter your MC number." };
  if (bid.name.length < 2) return { error: "Enter your name." };
  if (!/^\d{10}$/.test(digits)) return { error: "Enter a 10-digit phone number." };
  if (!isEmail(bid.email)) return { error: "Enter your email address." };
  if (!/^\d+(\.\d{1,2})?$/.test(raw) || rate < 25 || rate > 100_000) return { error: "Enter your all-in rate in dollars, like 1450." };
  return { bid: { ...bid, phone: digits, rate_cents: Math.round(rate * 100) } };
}

/** The email sent when a bid arrives: to whoever posted the load, with the team inbox copied. Replying goes to the carrier. */
export function bidMessage(load, data, bid, team = CONTACT) {
  const row = (k, v) => (v ? `<tr><td style="padding:5px 16px 5px 0;color:#626e83">${k}</td><td style="padding:5px 0;color:#1b2a4a"><b>${esc(v)}</b></td></tr>` : "");
  const phone = `(${bid.phone.slice(0, 3)}) ${bid.phone.slice(3, 6)}-${bid.phone.slice(6)}`;
  return { message: {
    subject: `${dollars(bid.rate_cents)} bid from ${bid.company} | ${data.lane}`.slice(0, 250),
    body: { contentType: "HTML", content: `<div style="font-family:Aptos,Calibri,Arial,sans-serif;font-size:11pt;color:#1b2a4a"><p>New bid on <b>${esc(data.lane)}</b> (${esc(data.equipment)}).</p><table role="presentation" cellpadding="0" cellspacing="0">${row("Rate", dollars(bid.rate_cents))}${row("Company", bid.company)}${row("MC", bid.mc)}${row("Contact", bid.name)}${row("Phone", phone)}${row("Email", bid.email)}${row("Available", bid.available)}${row("Note", bid.note)}</table><p>The carrier typed these details in, and nobody has checked them. Vet the MC and call the number on file with FMCSA before booking. The bid is also in Cover a Load.</p></div>` },
    toRecipients: [{ emailAddress: { address: load.posted_by } }], ...(team && team.toLowerCase() !== load.posted_by ? { ccRecipients: [{ emailAddress: { address: team } }] } : {}), replyTo: [{ emailAddress: { address: bid.email } }],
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
    if (!refs.length) return json({ bids: [] }, 200);
    return json({ bids: (await db.prepare(`SELECT id,ref,company,mc,name,phone,email,rate_cents,available,note,at FROM bids WHERE ref IN (${refs.map(() => "?").join(",")}) ORDER BY id DESC LIMIT 1000`).bind(...refs).all()).results }, 200);
  }
  if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
  let input;
  try { const raw = await request.text(); if (raw.length > 600_000) throw Error(); input = JSON.parse(raw); } catch { return json({ error: "Invalid request" }, 400); }
  if (path === "/loads") {
    const loads = Array.isArray(input?.loads) && input.loads.length <= MAX_LOADS ? input.loads.map(parseLoad) : [null];
    if (loads.includes(null)) return json({ error: "Invalid loads" }, 400);
    const expires = new Date(now + EXPIRY_DAYS * DAY).toISOString(), links = {};
    // The same load keeps its link when it is edited, so emails already sent stay good and show the latest details.
    if (loads.length) await db.batch(loads.map((l) => db.prepare("INSERT INTO bid_loads(token,ref,data,posted_by,created,expires) VALUES(?,?,?,?,?,?) ON CONFLICT(ref) DO UPDATE SET data=excluded.data,status='open',expires=excluded.expires").bind(newToken(), l.ref, JSON.stringify(l.data), l.by, new Date(now).toISOString(), expires)));
    for (const l of loads) links[l.ref] = LINK_BASE + (await db.prepare("SELECT token FROM bid_loads WHERE ref=?").bind(l.ref).first()).token;
    return json({ links }, 200);
  }
  if (path === "/close") {
    if (!isRef(String(input?.ref ?? ""))) return json({ error: "Invalid load" }, 400);
    await db.prepare("UPDATE bid_loads SET status='closed' WHERE ref=?").bind(String(input.ref)).run();
    return json({ ok: true }, 200);
  }
  return json({ error: "Not found" }, 404);
}

/** GET /bids/<token> shows the load; POST sends an offer. */
export async function publicBids(request, env, deps, allowed) {
  const token = new URL(request.url).pathname.match(/^\/bids\/([^/]+)$/)?.[1];
  const missing = () => json({ error: `This link is not valid. Email us at ${CONTACT} about this load.` }, 404, allowed);
  if (!token || !isToken(token)) return missing();
  const db = env.RATECONS;
  await ensure(db);
  const load = await db.prepare("SELECT * FROM bid_loads WHERE token=?").bind(token).first();
  if (!load) return missing();
  const now = deps.now(), open = load.status === "open" && Date.parse(load.expires) > now, data = JSON.parse(load.data);
  if (request.method === "GET") return json(open ? { open, ...data } : { open, lane: data.lane }, 200, allowed);
  let form;
  try { form = await request.formData(); } catch { return json({ error: "Invalid submission" }, 400, allowed); }
  if (String(form.get("website") ?? "")) return json({ ok: true }, 200, allowed); // honeypot
  const notHuman = await deps.verifyHuman(form, request, env, allowed);
  if (notHuman) return notHuman;
  if (!open) return json({ error: `This load is no longer available. Email us at ${CONTACT} for others.` }, 409, allowed);
  const { bid, error } = parseBid(form);
  if (error) return json({ error }, 422, allowed);
  if ((await db.prepare("SELECT count(*) AS n FROM bids WHERE ref=?").bind(load.ref).first()).n >= MAX_BIDS) return json({ error: `We can't take more bids online for this load. Email us at ${CONTACT}.` }, 409, allowed);
  await db.prepare("INSERT INTO bids(ref,company,mc,name,phone,email,rate_cents,available,note,at,ip) VALUES(?,?,?,?,?,?,?,?,?,?,?)").bind(load.ref, bid.company, bid.mc, bid.name, bid.phone, bid.email, bid.rate_cents, bid.available, bid.note, new Date(now).toISOString(), clean(request.headers.get("CF-Connecting-IP"), 64)).run();
  // The bid is saved either way; the portal shows it even if this email fails.
  try { await deps.sendMail(env, bidMessage(load, data, bid, env.TO_ADDRESS)); } catch (e) { console.error("Bid email failed", e?.message || e); }
  return json({ ok: true, rate: dollars(bid.rate_cents) }, 200, allowed);
}
