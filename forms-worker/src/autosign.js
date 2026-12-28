// Auto-sign agreements: a customer sets a per-load dollar limit and signs once on www.swiftlinkusa.com/auto-sign/.
// From then on every rate agreement staff create for that customer at or under the limit is signed for them on creation
// and the signed PDF is emailed out (signWaiting, called from ratecon.js). Anything over the limit still needs a click.
// Each signature is its own row and is never edited: changing the limit adds a row with the same link (token), so every
// rate agreement can point at the exact authorization it was signed under.
import { json } from "./guard.js";
import { TERMS, TERMS_VERSION, EXPIRY_DAYS, LOGO_URL, base64, clean, ensureSchema, esc, isEmail, isToken, money, newId, newToken, parseContacts, pdfResponse, pdfSheet, properName, stampText, totalCents, confirmedEmails } from "./ratecon.js";

// Bump AUTOSIGN_VERSION whenever this wording changes. Customers who signed an older wording keep that agreement.
export const AUTOSIGN_VERSION = "2026-12-28";
export const AUTOSIGN_TERMS = [
  "Customer authorizes its electronic signature to be applied automatically to each Customer Rate Agreement that SwiftLink Logistics, LLC (\"SwiftLink\") issues to Customer when the agreement's total all-in amount (line haul plus every accessorial listed on it) is at or below the limit shown above. This includes revised agreements for a load Customer already accepted. Each automatic signature has the same effect as if Customer had reviewed and signed that agreement itself.",
  "The limit applies to each load separately. It does not cap the number of loads or their combined total.",
  "A rate agreement above the limit is never signed automatically. SwiftLink will send it to Customer to review and confirm.",
  "This authorization covers only shipments Customer has requested from SwiftLink. SwiftLink emails Customer a signed copy when each agreement is signed. Customer should tell SwiftLink promptly if a load or rate on a signed copy is not what Customer requested.",
  "Each automatically signed agreement is subject to the Customer Rate Agreement terms listed below. If SwiftLink changes those terms, automatic signing stops until Customer signs a new authorization.",
  "Customer may change the limit or turn auto-sign off at any time with the link SwiftLink sent, or by writing to info@swiftlinkusa.com. A change applies to agreements issued after it is received. Agreements already signed stay in effect.",
  "The person signing represents that they are authorized to approve rates for Customer up to this limit, consents to electronic records and signatures, and agrees that typing their name and selecting the button to turn on auto-sign has the same effect as a handwritten signature. This authorization is governed by the laws of the State of Michigan.",
];

const LINK = "https://www.swiftlinkusa.com/auto-sign/#", DAY = 86_400_000;
export const MAX_LIMIT_CENTS = 100_000_00;
export const autoSignLink = (a) => LINK + a.token;
export const AUTOSIGN_SCHEMA = [
  // status: open (sent, not signed) | active | replaced (newer limit) | off. ended_by: "customer", a staff email, or a reason.
  `CREATE TABLE IF NOT EXISTS ratecon_autosign (
    id TEXT PRIMARY KEY, token TEXT NOT NULL, customer TEXT NOT NULL COLLATE NOCASE, contact_name TEXT, email TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open', limit_cents INTEGER, created_by TEXT NOT NULL, created TEXT NOT NULL, expires TEXT,
    viewed_at TEXT, sent_at TEXT, sent_by TEXT, accepted_at TEXT, accepted_name TEXT, accepted_email TEXT, accepted_ip TEXT,
    accepted_ua TEXT, version TEXT, rate_terms_version TEXT, ended_at TEXT, ended_by TEXT, email_error TEXT)`,
  "CREATE INDEX IF NOT EXISTS ratecon_autosign_token ON ratecon_autosign(token)",
  // The database itself guarantees one live authorization per customer.
  "CREATE UNIQUE INDEX IF NOT EXISTS ratecon_autosign_active ON ratecon_autosign(customer) WHERE status='active'",
];

const statusOf = (a, now) => (a.status === "open" && Date.parse(a.expires) < now ? "expired" : a.status);
const latest = (db, customer) => db.prepare("SELECT * FROM ratecon_autosign WHERE customer=? ORDER BY rowid DESC LIMIT 1").bind(customer).first();
export const activeFor = (db, customer) => db.prepare("SELECT * FROM ratecon_autosign WHERE customer=? AND status='active'").bind(customer).first();
const staffItem = (a, now) => ({ id: a.id, customer: a.customer, contact_name: a.contact_name || "", email: a.email, status: statusOf(a, now), limit_cents: a.limit_cents, created: a.created, created_by: a.created_by, viewed_at: a.viewed_at, sent_at: a.sent_at, accepted_at: a.accepted_at, accepted_name: a.accepted_name, accepted_email: a.accepted_email, ended_at: a.ended_at, ended_by: a.ended_by, email_error: a.email_error, needs_new_terms: a.status === "active" && a.rate_terms_version !== TERMS_VERSION, link: autoSignLink(a) });

/** The link to offer a customer: the one already waiting, or a new one. Null when they already have auto-sign on. */
export async function offerFor(db, { customer, contact_name, email }, staff, now) {
  const last = await latest(db, customer);
  if (last?.status === "active" && last.rate_terms_version === TERMS_VERSION) return null;
  if (last && statusOf(last, now) === "open") {
    if (email !== last.email || (contact_name || "") !== (last.contact_name || "")) await db.prepare("UPDATE ratecon_autosign SET email=?, contact_name=? WHERE id=?").bind(email, contact_name || null, last.id).run();
    return { ...last, email, contact_name };
  }
  const row = { id: newId(), token: newToken(), customer, contact_name: contact_name || null, email, status: "open", created_by: staff, created: new Date(now).toISOString(), expires: new Date(now + EXPIRY_DAYS * DAY).toISOString() };
  await db.prepare("INSERT INTO ratecon_autosign(id, token, customer, contact_name, email, status, created_by, created, expires) VALUES(?,?,?,?,?,?,?,?,?)").bind(row.id, row.token, row.customer, row.contact_name, row.email, row.status, row.created_by, row.created, row.expires).run();
  return row;
}

/** Turns off whatever a customer has (used when staff remove the customer). */
export const endFor = (db, customer, by, now) => db.prepare("UPDATE ratecon_autosign SET status='off', ended_at=?, ended_by=? WHERE customer=? AND status IN ('open','active')").bind(new Date(now).toISOString(), by, customer);

/** Signs the just-created agreements the customer's auto-sign covers, and emails the signed copies.
 *  Returns { rows, auto }: rows with the signed ones updated; auto is null without auto-sign, else the limit and what was held. */
export async function signWaiting(env, deps, rows, now) {
  const db = env.RATECONS, a = await activeFor(db, rows[0].customer);
  if (!a) return { rows, auto: null };
  const held = [], covered = [];
  for (const r of rows) {
    // A second agreement for a load that already has a signed one is a mistake or a change of terms: a person decides.
    // Agreements staff deleted don't count: deleting one and creating it again is how a load is redone. A revision replaces the one it revises.
    const signed = await db.prepare("SELECT 1 AS x FROM ratecons WHERE load_no=? AND id NOT IN (?,?) AND status='confirmed' AND superseded_by IS NULL LIMIT 1").bind(r.load_no, r.id, r.revises || "").first();
    if (a.rate_terms_version !== TERMS_VERSION) held.push({ load_no: r.load_no, reason: "terms" });
    else if (totalCents(r) > a.limit_cents) held.push({ load_no: r.load_no, reason: "limit" });
    else if (signed) held.push({ load_no: r.load_no, reason: "signed" });
    else covered.push(r);
  }
  const auto = { limit_cents: a.limit_cents, held };
  if (!covered.length) return { rows, auto };
  const at = new Date(now).toISOString();
  // Frozen on the agreement, so its PDF always shows the authorization it was signed under.
  const autosign = JSON.stringify({ id: a.id, limit_cents: a.limit_cents, name: a.accepted_name, email: a.accepted_email, at: a.accepted_at, ip: a.accepted_ip, version: a.version });
  // Checked again inside the write: if the customer turned auto-sign off or lowered the limit a moment ago, nothing is signed.
  const results = await db.batch(covered.map((r) => db.prepare(`UPDATE ratecons SET status='confirmed', confirmed_at=?, confirmed_name=?, confirmed_email=?, terms_version=?, confirm_method='auto', autosign=?
    WHERE id=? AND status='open' AND EXISTS(SELECT 1 FROM ratecon_autosign WHERE id=? AND status='active')`).bind(at, a.accepted_name, a.accepted_email, TERMS_VERSION, autosign, r.id, a.id)));
  const done = covered.filter((r, i) => results[i].meta.changes).map((r) => ({ ...r, status: "confirmed", confirmed_at: at, confirmed_name: a.accepted_name, confirmed_email: a.accepted_email, terms_version: TERMS_VERSION, confirm_method: "auto", autosign }));
  for (const r of covered) if (!done.some((d) => d.id === r.id)) held.push({ load_no: r.load_no, reason: "off" });
  if (done.length) {
    const error = await confirmedEmails(env, deps, done, autoSignLink(a));
    if (error) for (const d of done) d.email_error = error;
  }
  return { rows: rows.map((r) => done.find((d) => d.id === r.id) || r), auto };
}

// ---------- PDF and emails

export const autoSignPdfName = (a) => `${clean(a.customer, 80).replace(/[^\w .,()-]/g, "")} - Auto-Sign Agreement.pdf`;
export async function buildAutoSignPdf(a, logoPng) {
  const s = await pdfSheet({ title: "AUTO-SIGN AGREEMENT", sub: a.customer, logoPng });
  s.heading("Authorization");
  s.row("Customer", a.customer);
  s.row("Auto-sign limit", `${money(a.limit_cents)} per load, total all-in (USD)`);
  s.row("What it does", "Customer Rate Agreements at or below the limit are signed automatically. Anything above it needs Customer's confirmation.");
  if (a.status === "replaced" || a.status === "off") s.row("Status", `${a.status === "off" ? "Turned off" : "Replaced by a newer agreement"} ${stampText(a.ended_at)}`);
  s.y -= 4;
  s.heading("Auto-sign terms");
  s.numbered(AUTOSIGN_TERMS);
  s.y -= 4;
  s.heading("Customer rate agreement terms (apply to each load)");
  s.numbered(TERMS);
  s.y -= 4;
  s.ensure(110);
  s.heading("Signature");
  s.row("Signed by", `${a.accepted_name}, for ${a.customer}`);
  s.row("Email", a.accepted_email);
  s.row("Date and time", `${stampText(a.accepted_at)}   |   IP address ${a.accepted_ip || "not recorded"}`);
  s.row("Method", "Entered limit, typed name, terms checkbox and button at www.swiftlinkusa.com");
  s.row("Agreement ID", `${a.id}   |   Terms version ${a.version}   |   Rate terms ${a.rate_terms_version}`);
  return s.save(`${a.customer} - Auto-Sign Agreement`);
}

const attach = (name, bytes) => ({ "@odata.type": "#microsoft.graph.fileAttachment", name, contentType: "application/pdf", contentBytes: base64(bytes) });
const address = (email) => ({ emailAddress: { address: email } });
const unique = (list) => list.filter((v, i, all) => v && all.indexOf(v) === i);

export function autoSignEmail(a) {
  const link = autoSignLink(a), first = properName(a.contact_name || "").split(" ")[0], hi = first ? `Hi ${first},` : "Hello,";
  const subject = "Auto-sign for your SwiftLink rate agreements", font = "font-family:'Segoe UI',Arial,Helvetica,sans-serif;";
  const points = ["You choose the limit, for example $2,500 per load.", "Rate agreements at or under it are signed for you, and we email you the signed copy each time.", "Anything over your limit still comes to you to approve.", "You can change the limit or turn it off whenever you like."];
  const html = `<!doctype html><html><body style="margin:0;padding:0;background:#f2f4f8">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#f2f4f8"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width:600px;max-width:600px;background:#ffffff;border:1px solid #dce2eb;${font}color:#1b2a4a">
<tr><td style="padding:22px 28px 18px 28px;border-bottom:4px solid #c9a227"><img src="${LOGO_URL}" width="170" alt="SwiftLink Logistics" style="display:block;border:0;width:170px;height:auto"></td></tr>
<tr><td style="padding:28px 28px 8px 28px;${font}font-size:15px;line-height:22px;color:#1b2a4a">
<p style="margin:0 0 14px 0">${esc(hi)}</p>
<p style="margin:0 0 14px 0">To save you from approving every rate agreement by hand, you can set a dollar limit for <b>${esc(a.customer)}</b> and have the ones under it signed automatically.</p>
<ul style="margin:0;padding:0 0 0 20px">${points.map((p) => `<li style="margin:0 0 6px 0">${esc(p)}</li>`).join("")}</ul>
</td></tr>
<tr><td align="center" style="padding:20px 28px 8px 28px"><table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td align="center" bgcolor="#c9a227" style="background:#c9a227;border-radius:8px">
<a href="${esc(link)}" target="_blank" style="display:inline-block;padding:15px 34px;${font}font-size:16px;font-weight:700;color:#1b2a4a;text-decoration:none;border-radius:8px">Set my limit</a></td></tr></table></td></tr>
<tr><td style="padding:14px 28px 26px 28px;${font}font-size:13px;line-height:20px;color:#626e83"><p style="margin:0 0 10px 0">It's optional. Without it, we'll keep sending each rate agreement for your approval.</p>
<p style="margin:0">If the button doesn't work, copy and paste this into your browser:<br><span style="font-family:Consolas,'Courier New',monospace;font-size:12px;color:#1b2a4a;word-break:break-all">${esc(link)}</span></p></td></tr>
<tr><td style="padding:14px 28px;background:#f8f9fc;border-top:1px solid #e6eaf0;${font}font-size:12px;color:#626e83">SwiftLink Logistics, LLC &nbsp;·&nbsp; <a href="https://www.swiftlinkusa.com" style="color:#626e83">www.swiftlinkusa.com</a></td></tr>
</table></td></tr></table></body></html>`;
  const text = [hi, "", `To save you from approving every rate agreement by hand, you can set a dollar limit for ${a.customer} and have the ones under it signed automatically.`, "", ...points.map((p) => `- ${p}`), "", `Set my limit: ${link}`, "", "It's optional. Without it, we'll keep sending each rate agreement for your approval.", "", "Thank you,"].join("\n");
  return { subject, html, text, to: a.email };
}

/** After a customer signs, changes or turns off auto-sign: SwiftLink and the customer are both told. before: the row it replaced. */
async function notify(env, deps, a, before) {
  const off = a.status === "off", changed = !off && before?.status === "active", limit = money(a.limit_cents);
  const what = off ? (a.ended_by === "customer" ? "turned off auto-sign" : `- auto-sign turned off by ${a.ended_by}`) : changed ? `changed their auto-sign limit from ${money(before.limit_cents)} to ${limit} per load` : `turned on auto-sign for loads up to ${limit}`;
  const files = off ? [] : [attach(autoSignPdfName(a), await buildAutoSignPdf(a, deps.logo))];
  const internal = [`${a.customer} ${what}.`, "", off ? "New rate agreements go back to needing their approval." : `Rate agreements you create for them at or under ${limit} all-in are now signed when you create them, and the signed copy is emailed to them.`, "", ...(off ? [] : [`Signed by: ${a.accepted_name} (${a.accepted_email})`, `When: ${stampText(a.accepted_at)}   IP: ${a.accepted_ip || "not recorded"}`, `Agreement ID: ${a.id}   Terms version: ${a.version}`])].join("\r\n");
  const customer = [`Hello ${a.accepted_name || a.contact_name || ""},`.replace(/ ,$/, ","), "", off ? `Auto-sign is off for ${a.customer}. We'll send each new rate agreement for your approval. Agreements already signed stay in effect.` : `Auto-sign is on for ${a.customer}, up to ${limit} per load all-in${changed ? ` (it was ${money(before.limit_cents)})` : ""}. Your signed agreement is attached. We'll email you a signed copy each time a rate agreement is signed, and anything over your limit will still come to you to approve.`, "", off && a.ended_by !== "customer" ? "If you'd like it back on, reply to this email." : `${off ? "To turn it back on" : "To change your limit or turn it off"}: ${autoSignLink(a)}`, "", "SwiftLink Logistics, LLC", "www.swiftlinkusa.com"].join("\r\n");
  const signer = a.accepted_email || a.email, others = unique([a.email, before?.accepted_email]).filter((e) => e !== signer);
  await deps.sendMail(env, { message: { subject: `${a.customer} ${what}`, body: { contentType: "Text", content: internal }, toRecipients: unique([env.TO_ADDRESS, a.created_by]).map(address), replyTo: [address(signer)], attachments: files }, saveToSentItems: false });
  await deps.sendMail(env, { message: { subject: off ? "Auto-sign is off" : changed ? "Your auto-sign limit was changed" : "Auto-sign is on - your signed agreement", body: { contentType: "Text", content: customer }, toRecipients: [address(signer)], ccRecipients: others.map(address), replyTo: [address(env.TO_ADDRESS)], attachments: files }, saveToSentItems: true });
}
async function notifySafely(env, deps, a, before) {
  try { await notify(env, deps, a, before); }
  catch (error) {
    console.error("Auto-sign email failed", error);
    await env.RATECONS.prepare("UPDATE ratecon_autosign SET email_error=? WHERE id=?").bind(String(error.message || error).slice(0, 300), a.id).run();
  }
}

// ---------- HTTP

/** /internal/ratecons/autosign* — from ratecon.js, after the key and employee checks. path starts at "/autosign". */
export async function internalAutoSign(request, env, deps, path, staff) {
  const db = env.RATECONS, now = deps.now();
  if (path === "/autosign" && request.method === "GET") {
    const rows = (await db.prepare("SELECT * FROM ratecon_autosign WHERE rowid IN (SELECT MAX(rowid) FROM ratecon_autosign GROUP BY customer) ORDER BY COALESCE(accepted_at, created) DESC LIMIT 500").all()).results;
    return json({ items: rows.map((a) => staffItem(a, now)) }, 200);
  }
  if (path === "/autosign" && request.method === "POST") {
    let input;
    try { input = JSON.parse(await request.text()); } catch { return json({ error: "Invalid request" }, 400); }
    const typed = clean(input?.customer, 120), contact = parseContacts([{ name: input?.contact_name, email: input?.email }]);
    if (!typed) return json({ error: "Choose the customer." }, 422);
    if (contact.error) return json({ error: "Enter the email of the person who can approve rates." }, 422);
    const { name, email } = contact.list[0];
    const saved = await db.prepare("SELECT name, removed FROM ratecon_customers WHERE name=?").bind(typed).first();
    const customer = saved?.name || typed, at = new Date(now).toISOString();
    const a = await offerFor(db, { customer, contact_name: name, email }, staff, now);
    if (!a) return json({ error: `${customer} already has auto-sign on.` }, 409);
    // A customer who isn't saved yet is saved now, so their first agreement finds them.
    if (!saved || saved.removed) await db.prepare(`INSERT INTO ratecon_customers(name, contact_name, email, contacts, loads, last_used) VALUES(?,?,?,?,0,?)
      ON CONFLICT(name) DO UPDATE SET contact_name=excluded.contact_name, email=excluded.email, contacts=excluded.contacts, last_used=excluded.last_used, removed=0`).bind(customer, name || null, email, JSON.stringify([{ name, email, on: true }]), at).run();
    return json({ item: staffItem(a, now) }, 200);
  }
  const m = path.match(/^\/autosign\/([0-9a-f]{16})\/(send|email|off|pdf)$/);
  const a = m && await db.prepare("SELECT * FROM ratecon_autosign WHERE id=?").bind(m[1]).first();
  if (!a) return json({ error: "Not found" }, 404);
  if (m[2] === "pdf" && request.method === "GET") return a.accepted_at ? pdfResponse(await buildAutoSignPdf(a, deps.logo), autoSignPdfName(a)) : json({ error: "Not signed yet" }, 409);
  if (m[2] === "email" && request.method === "GET") return json(autoSignEmail(a), 200);
  if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
  if (m[2] === "send") {
    if (statusOf(a, now) !== "open") return json({ error: "Only an auto-sign agreement that is still waiting can be emailed." }, 409);
    const mail = autoSignEmail(a), at = new Date(now).toISOString();
    try { await deps.sendMail(env, { message: { subject: mail.subject, body: { contentType: "HTML", content: mail.html }, toRecipients: [address(a.email)], ccRecipients: [address(staff)], replyTo: [address(staff)] }, saveToSentItems: true }); }
    catch (error) { console.error("Auto-sign invite failed", error); return json({ error: "The email could not be sent. Try again, or copy the link." }, 502); }
    await db.prepare("UPDATE ratecon_autosign SET sent_at=?, sent_by=? WHERE id=?").bind(at, staff, a.id).run();
    return json({ ok: true, item: staffItem({ ...a, sent_at: at }, now) }, 200);
  }
  if (m[2] === "off") {
    const at = new Date(now).toISOString();
    const res = await db.prepare("UPDATE ratecon_autosign SET status='off', ended_at=?, ended_by=? WHERE id=? AND status IN ('open','active')").bind(at, staff, a.id).run();
    if (!res.meta.changes) return json({ error: "This auto-sign agreement is already off." }, 409);
    const row = { ...a, status: "off", ended_at: at, ended_by: staff };
    if (a.status === "active") await notifySafely(env, deps, row, a);
    return json({ ok: true, item: staffItem(row, now) }, 200);
  }
  return json({ error: "Not found" }, 404);
}

/** What the customer page may see. */
function publicView(a, now) {
  const status = statusOf(a, now), signed = !!a.accepted_at;
  return { customer: a.customer, contact_name: a.contact_name || "", status, limit: signed ? money(a.limit_cents) : "", limit_cents: signed ? a.limit_cents : null, max_limit_cents: MAX_LIMIT_CENTS,
    signed: signed ? { name: a.accepted_name, email: a.accepted_email, at: a.accepted_at } : null, can_sign: canSign(a, now), needs_new_terms: status === "active" && a.rate_terms_version !== TERMS_VERSION,
    terms: AUTOSIGN_TERMS, rate_terms: TERMS };
}
// The customer can sign a waiting link, change a live limit, or turn it back on after turning it off themselves.
const canSign = (a, now) => ["open", "active"].includes(statusOf(a, now)) || (a.status === "off" && a.ended_by === "customer");
const DEAD = "This auto-sign link is no longer active. Ask SwiftLink to send a new one.";

/** /auto-sign/<token>[/accept|/off|/pdf] — the customer side, called from www.swiftlinkusa.com/auto-sign/. */
export async function publicAutoSign(request, env, deps, allowed) {
  const m = new URL(request.url).pathname.match(/^\/auto-sign\/([^/]+)(\/accept|\/off|\/pdf)?$/);
  if (!m || !isToken(m[1])) return json({ error: "This link is not valid." }, 404, allowed);
  const db = env.RATECONS, now = deps.now(), at = new Date(now).toISOString();
  await ensureSchema(db);
  const a = await db.prepare("SELECT * FROM ratecon_autosign WHERE token=? ORDER BY rowid DESC LIMIT 1").bind(m[1]).first();
  if (!a) return json({ error: "This link is not valid. Ask SwiftLink to send a new one." }, 404, allowed);
  if (!m[2] && request.method === "GET") {
    if (!a.viewed_at) await db.prepare("UPDATE ratecon_autosign SET viewed_at=? WHERE id=?").bind(at, a.id).run();
    return json(publicView(a, now), 200, allowed);
  }
  if (m[2] === "/pdf" && request.method === "GET") {
    if (!a.accepted_at) return json({ error: "Not signed yet" }, 409, allowed);
    const res = pdfResponse(await buildAutoSignPdf(a, deps.logo), autoSignPdfName(a));
    if (allowed) { res.headers.set("Access-Control-Allow-Origin", allowed); res.headers.set("Vary", "Origin"); res.headers.set("Access-Control-Expose-Headers", "Content-Disposition"); }
    return res;
  }
  if (m[2] === "/off" && request.method === "POST") {
    const res = await db.prepare("UPDATE ratecon_autosign SET status='off', ended_at=?, ended_by='customer' WHERE id=? AND status='active'").bind(at, a.id).run();
    if (!res.meta.changes) return json({ error: "Auto-sign is already off." }, 409, allowed);
    const row = { ...a, status: "off", ended_at: at, ended_by: "customer" };
    await notifySafely(env, deps, row, a);
    return json(publicView(row, now), 200, allowed);
  }
  if (m[2] !== "/accept" || request.method !== "POST") return json({ error: "Method not allowed" }, 405, allowed);
  if (!canSign(a, now)) return json({ error: DEAD }, 409, allowed);
  let form;
  try { form = await request.formData(); } catch { return json({ error: "Invalid submission" }, 400, allowed); }
  const notHuman = await deps.verifyHuman(form, request, env, allowed);
  if (notHuman) return notHuman;
  const name = properName(clean(form.get("name"), 80)), email = clean(form.get("email"), 200).toLowerCase();
  const typed = clean(form.get("limit"), 20).replace(/[$,\s]/g, ""), limit = /^\d+(\.\d{1,2})?$/.test(typed) ? Math.round(Number(typed) * 100) : 0;
  if (!limit) return json({ error: "Enter your limit per load in dollars, like 2,500." }, 422, allowed);
  if (limit > MAX_LIMIT_CENTS) return json({ error: `The limit can be up to ${money(MAX_LIMIT_CENTS)} per load.` }, 422, allowed);
  if (name.length < 2) return json({ error: "Type your full name to sign." }, 422, allowed);
  if (!isEmail(email)) return json({ error: "Enter your email so we can send your signed copies." }, 422, allowed);
  if (form.get("agree") !== "on") return json({ error: "Check the box to agree to the auto-sign terms." }, 422, allowed);
  const signed = { status: "active", limit_cents: limit, accepted_at: at, accepted_name: name, accepted_email: email, accepted_ip: clean(request.headers.get("CF-Connecting-IP"), 64) || null, accepted_ua: clean(request.headers.get("User-Agent"), 300) || null, version: AUTOSIGN_VERSION, rate_terms_version: TERMS_VERSION };
  const row = { ...a, ...signed, id: a.status === "open" ? a.id : newId(), ended_at: null, ended_by: null, email_error: null };
  const cols = Object.keys(signed), values = cols.map((c) => signed[c]);
  // Whatever was live for this customer steps aside first; both writes happen together or not at all.
  const retire = db.prepare("UPDATE ratecon_autosign SET status='replaced', ended_at=?, ended_by='newer agreement' WHERE customer=? AND status='active'").bind(at, a.customer);
  try {
    let result;
    if (a.status === "open") [, result] = await db.batch([retire, db.prepare(`UPDATE ratecon_autosign SET ${cols.map((c) => c + "=?").join(", ")} WHERE id=? AND status='open'`).bind(...values, a.id)]);
    else {
      // Only if the row the customer was looking at hasn't been turned off by staff in the meantime.
      const all = ["id", "token", "customer", "contact_name", "email", "created_by", "created", "viewed_at", ...cols];
      [, result] = await db.batch([retire, db.prepare(`INSERT INTO ratecon_autosign(${all.join(", ")}) SELECT ${all.map(() => "?").join(", ")} WHERE EXISTS(SELECT 1 FROM ratecon_autosign WHERE id=? AND status=? AND ended_by=?)`).bind(...all.map((c) => (c === "created" ? at : row[c] ?? null)), a.id, a.status === "active" ? "replaced" : "off", a.status === "active" ? "newer agreement" : "customer")]);
    }
    if (!result.meta.changes) return json({ error: "This changed while you were signing. Refresh the page and try again." }, 409, allowed);
  } catch (error) {
    console.error("Auto-sign save failed", error);
    return json({ error: "This couldn't be saved. Refresh the page and try again." }, 409, allowed);
  }
  await notifySafely(env, deps, row, a.accepted_at ? a : null);
  return json(publicView(row, now), 200, allowed);
}
