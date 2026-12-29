// Load emails to carriers on a lane, and the unsubscribe list every carrier email respects.
// The portal (Cover a Load) sends through /internal/mail: one email per carrier, each with its own unsubscribe link to
// www.swiftlinkusa.com/unsubscribe/#<token>. The page is public; the list and its numbers are read and edited in the portal.
// The rules live here, not in the portal's page, so nothing can skip them: nobody who opted out, never the same load twice,
// a few days between cold emails, and a daily limit that keeps info@ out of spam folders.
import { json } from "./guard.js";
import { clean, esc, isEmail, isStaff, ensure as ensureBids, DAY } from "./bids.js";
import { isToken, newToken, timingSafeEqual } from "./ratecon.js";

const PAGE = "https://www.swiftlinkusa.com/unsubscribe/";
const ADDRESS = "31500 W 13 Mile Rd, Suite 219, Farmington Hills, MI 48334"; // US law: a postal address and a way out in every one
export const BATCH = 10, PER_DAY = 300, COLD_DAYS = 3;
// A reason is asked for, never required: 16 CFR 316.5 does not allow asking for more than the address and the choice itself.
export const REASONS = ["Too many emails", "We don't run these lanes", "Rates are too low", "Wrong truck type for us", "We never asked for these", "Not hauling anymore, or wrong person", "Something else", "Prefer not to say"];

const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS mail_people (email TEXT PRIMARY KEY, token TEXT NOT NULL UNIQUE, name TEXT NOT NULL DEFAULT '', mc TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'on', reason TEXT NOT NULL DEFAULT '', comment TEXT NOT NULL DEFAULT '', changed TEXT, changed_by TEXT, created TEXT NOT NULL)",
  // kind: off or on. source: link (their own email), page (typed on the unsubscribe page) or staff. ref: the last load we emailed them.
  "CREATE TABLE IF NOT EXISTS mail_events (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT NOT NULL, kind TEXT NOT NULL, source TEXT NOT NULL, reason TEXT NOT NULL DEFAULT '', comment TEXT NOT NULL DEFAULT '', ref TEXT, at TEXT NOT NULL, by TEXT NOT NULL DEFAULT '')",
  "CREATE TABLE IF NOT EXISTS mail_sends (ref TEXT NOT NULL, email TEXT NOT NULL, lane TEXT NOT NULL, name TEXT NOT NULL, mc TEXT NOT NULL, kind TEXT NOT NULL, by TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY(ref, email))",
  "CREATE INDEX IF NOT EXISTS mail_sends_email ON mail_sends(email, at)",
  "CREATE INDEX IF NOT EXISTS mail_sends_at ON mail_sends(at)",
];
const ready = new WeakSet();
export async function ensureMail(db) { if (ready.has(db)) return; await db.batch(SCHEMA.map((s) => db.prepare(s))); ready.add(db); }

/** Which of these addresses opted out of carrier emails. */
export async function optedOut(db, emails) {
  await ensureMail(db);
  return new Set((await db.prepare("SELECT email FROM mail_people WHERE status='off' AND email IN (SELECT value FROM json_each(?))").bind(JSON.stringify(emails)).all()).results.map((r) => r.email));
}

export function footer({ name, kind, token }) {
  const why = kind === "told" ? "You're getting this because you told SwiftLink where your trucks run." : kind === "ours" ? "You're getting this because your company has hauled or quoted freight for SwiftLink." : `You're getting this because FMCSA's public records list this address for ${esc(name || "your company")} and show your trucks near this lane.`;
  return `<table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;max-width:560px;margin-top:26px"><tr><td style="border-top:1px solid #dce2eb;padding-top:10px;font-family:'Segoe UI',Arial,sans-serif;font-size:11px;line-height:16px;color:#7a8598">${why}<br>SwiftLink Logistics, LLC &middot; MC 1813814 &middot; ${ADDRESS}<br><a href="${PAGE}#${token}" style="color:#7a8598;text-decoration:underline">Unsubscribe</a></td></tr></table>`;
}
// {{carrier}} in the email becomes the carrier's name. A function, so a "$" in a name is not read as a pattern.
const personal = (html, p, token) => html.replaceAll("{{carrier}}", () => esc(p.name || "there")) + footer({ ...p, token });

/** Records a change of mind. Repeating the same choice changes nothing, so an opened-twice link is not counted twice. */
async function change(db, email, kind, { source, reason = "", comment = "", by = "", iso }) {
  const [r] = await db.batch([
    db.prepare("INSERT INTO mail_people(email,token,status,reason,comment,changed,changed_by,created) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(email) DO UPDATE SET status=excluded.status,reason=excluded.reason,comment=excluded.comment,changed=excluded.changed,changed_by=excluded.changed_by WHERE mail_people.status<>excluded.status").bind(email, newToken(), kind, reason, comment, iso, by || "carrier", iso),
    db.prepare("INSERT INTO mail_events(email,kind,source,reason,comment,ref,at,by) SELECT ?,?,?,?,?,(SELECT ref FROM mail_sends WHERE email=? ORDER BY at DESC LIMIT 1),?,? WHERE changes()>0").bind(email, kind, source, reason, comment, email, iso, by),
  ]);
  return r.meta.changes > 0;
}
const reasonOf = (v) => (REASONS.includes(v) ? v : "");

/** GET|POST /mail/<token>, and POST /mail/leave for someone who typed their address on the page. */
export async function publicMail(request, env, deps, allowed) {
  const db = env.RATECONS, key = new URL(request.url).pathname.slice("/mail/".length), iso = new Date(deps.now()).toISOString(), reply = (b, s = 200) => json(b, s, allowed);
  await ensureMail(db);
  let form = null;
  if (request.method === "POST") { try { form = await request.formData(); } catch { return reply({ error: "Invalid submission" }, 400); } }
  const reason = reasonOf(String(form?.get("reason") ?? "")), comment = clean(form?.get("comment"), 500);
  if (key === "leave") {
    if (!form) return reply({ error: "Not found" }, 404);
    if (String(form.get("website") ?? "")) return reply({ ok: true, status: "off" }); // honeypot
    const email = clean(form.get("email"), 200).toLowerCase();
    if (!isEmail(email)) return reply({ error: "Enter the email address that gets our emails." }, 422);
    // No token comes back: only the link in our own email can put an address back on the list.
    await change(db, email, "off", { source: "page", reason, comment, iso });
    return reply({ ok: true, status: "off", email });
  }
  const row = isToken(key) ? await db.prepare("SELECT * FROM mail_people WHERE token=?").bind(key).first() : null;
  if (!row) return reply({ error: "This link isn't valid. Enter your email address instead." }, 404);
  // Opening the link changes nothing: mail scanners open links too.
  if (!form) return reply({ email: row.email, status: row.status, reason: row.reason });
  const action = String(form.get("action") ?? "");
  if (action === "off" || action === "on") await change(db, row.email, action, { source: "link", reason: action === "off" ? reason : "", comment: action === "off" ? comment : "", iso });
  else if (action === "reason") { // told us why after unsubscribing
    if (row.status !== "off" || (!reason && !comment)) return reply({ error: "Invalid submission" }, 400);
    await db.batch([db.prepare("UPDATE mail_people SET reason=?,comment=? WHERE email=?").bind(reason || row.reason, comment || row.comment, row.email),
      db.prepare("UPDATE mail_events SET reason=?,comment=? WHERE id=(SELECT max(id) FROM mail_events WHERE email=? AND kind='off')").bind(reason || row.reason, comment || row.comment, row.email)]);
  } else return reply({ error: "Invalid submission" }, 400);
  const now = await db.prepare("SELECT status,reason FROM mail_people WHERE token=?").bind(key).first();
  return reply({ ok: true, email: row.email, status: now.status, reason: now.reason });
}

/** /internal/mail*: the employee portal only. */
export async function internalMail(request, env, deps) {
  if (!env.RATECON_KEY || !timingSafeEqual(request.headers.get("Authorization") || "", "Bearer " + env.RATECON_KEY)) return json({ error: "Forbidden" }, 403);
  const staff = clean(request.headers.get("X-Employee-Email"), 200).toLowerCase();
  if (!isStaff(staff)) return json({ error: "Employee identity required" }, 403);
  const db = env.RATECONS, url = new URL(request.url), path = url.pathname.replace(/^\/internal\/mail/, ""), now = deps.now(), iso = new Date(now).toISOString(), since = (days) => new Date(now - days * DAY).toISOString();
  await ensureMail(db);
  const sentToday = async () => (await db.prepare("SELECT count(*) AS n FROM mail_sends WHERE at>?").bind(since(1)).first()).n;
  if (request.method === "GET") {
    if (path === "/off") return json({ off: (await db.prepare("SELECT email FROM mail_people WHERE status='off' LIMIT 50000").all()).results.map((r) => r.email) }, 200);
    if (path === "/load") { // what Cover a Load needs to build one load's list
      const ref = url.searchParams.get("ref") || "";
      if (!/^\d{1,12}$/.test(ref)) return json({ error: "Invalid load" }, 400);
      const [sends, off, recent] = await db.batch([db.prepare("SELECT email,name,mc,by,at FROM mail_sends WHERE ref=? ORDER BY at DESC").bind(ref), db.prepare("SELECT email FROM mail_people WHERE status='off' LIMIT 50000"), db.prepare("SELECT DISTINCT email FROM mail_sends WHERE at>?").bind(since(COLD_DAYS))]);
      return json({ sends: sends.results, off: off.results.map((r) => r.email), recent: recent.results.map((r) => r.email), left: Math.max(0, PER_DAY - (await sentToday())), batch: BATCH }, 200);
    }
    if (path === "/list") {
      await ensureBids(db);
      const [people, events, totals, reasons, weekSent, weekOff, lanes] = await db.batch([
        db.prepare("SELECT p.email,p.name,p.mc,p.status,p.reason,p.comment,p.changed,p.changed_by,(SELECT s.lane FROM mail_sends s WHERE s.email=p.email ORDER BY s.at DESC LIMIT 1) AS lane,(SELECT count(*) FROM mail_sends s WHERE s.email=p.email) AS emails FROM mail_people p WHERE p.changed IS NOT NULL ORDER BY p.changed DESC LIMIT 3000"),
        db.prepare("SELECT email,kind,source,reason,comment,at,by FROM mail_events ORDER BY id DESC LIMIT 100"),
        db.prepare("SELECT (SELECT count(*) FROM mail_sends) AS sent,(SELECT count(DISTINCT email) FROM mail_sends) AS people,(SELECT count(*) FROM mail_people WHERE status='off') AS off,(SELECT count(DISTINCT e.email) FROM mail_events e JOIN mail_sends s ON s.email=e.email AND s.at<=e.at WHERE e.kind='off') AS off_emailed,(SELECT count(*) FROM mail_events WHERE kind='off' AND at>?1) AS off30,(SELECT count(*) FROM mail_events WHERE kind='on') AS back").bind(since(30)),
        db.prepare("SELECT reason,count(*) AS n FROM mail_events WHERE kind='off' GROUP BY reason ORDER BY n DESC"),
        db.prepare("SELECT CAST((julianday(?1)-julianday(at))/7 AS INTEGER) AS w,count(*) AS n FROM mail_sends WHERE at>?2 GROUP BY w").bind(iso, since(84)),
        db.prepare("SELECT CAST((julianday(?1)-julianday(at))/7 AS INTEGER) AS w,count(*) AS n FROM mail_events WHERE kind='off' AND at>?2 GROUP BY w").bind(iso, since(84)),
        db.prepare("SELECT s.lane,count(*) AS sent,max(s.at) AS last,sum(EXISTS(SELECT 1 FROM mail_events e WHERE e.kind='off' AND e.ref=s.ref AND e.email=s.email)) AS off,sum(EXISTS(SELECT 1 FROM bids b WHERE b.ref=s.ref AND b.at>=s.at AND (b.email=s.email OR (s.mc<>'' AND b.mc=s.mc)))) AS bids FROM mail_sends s GROUP BY s.lane ORDER BY last DESC LIMIT 40"),
      ]);
      const weeks = Array.from({ length: 12 }, (_, i) => ({ ago: 11 - i, sent: weekSent.results.find((x) => x.w === 11 - i)?.n || 0, off: weekOff.results.find((x) => x.w === 11 - i)?.n || 0 }));
      return json({ people: people.results, events: events.results, totals: totals.results[0], reasons: reasons.results.map((r) => ({ reason: r.reason || "No reason given", n: r.n })), weeks, lanes: lanes.results, choices: REASONS }, 200);
    }
    return json({ error: "Not found" }, 404);
  }
  if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
  let input;
  try { const raw = await request.text(); if (raw.length > 400_000) throw Error(); input = JSON.parse(raw); } catch { return json({ error: "Invalid request" }, 400); }
  if (path === "/filter") { // Load Blast: which of these must not be emailed
    const emails = Array.isArray(input?.emails) && input.emails.length <= 2000 ? input.emails.map((e) => clean(e, 254).toLowerCase()) : null;
    return emails ? json({ off: [...(await optedOut(db, emails))] }, 200) : json({ error: "Invalid list" }, 400);
  }
  if (path === "/set") { // staff add someone who asked by phone or reply, or put someone back who asked
    const email = clean(input?.email, 200).toLowerCase(), on = input?.status === "on";
    if (!isEmail(email) || !["on", "off"].includes(input?.status)) return json({ error: "Check the email address and try again." }, 400);
    const done = await change(db, email, input.status, { source: "staff", reason: on ? "" : reasonOf(input.reason), comment: clean(input.comment, 500), by: staff, iso });
    return json({ ok: true, changed: done }, 200);
  }
  if (path !== "/send") return json({ error: "Not found" }, 404);
  const ref = String(input?.ref ?? ""), lane = clean(input?.lane, 300), subject = clean(input?.subject, 200), html = typeof input?.html === "string" && input.html.length <= 60_000 ? input.html : "";
  const send = (to, content) => deps.sendMail(env, { message: { subject, body: { contentType: "HTML", content }, toRecipients: [{ emailAddress: { address: to } }], replyTo: [{ emailAddress: { address: staff } }] }, saveToSentItems: false });
  if (!subject || !html.trim()) return json({ error: "Nothing to send yet." }, 400);
  if (input?.test) { // only ever to the person asking; the unsubscribe link in it is a dead sample
    try { await deps.sendMail(env, { message: { subject: "[TEST] " + subject, body: { contentType: "HTML", content: personal(html, { name: clean(input.name, 120) || "Sample Carrier LLC", kind: "seen" }, "sample") }, toRecipients: [{ emailAddress: { address: staff } }], replyTo: [{ emailAddress: { address: staff } }] }, saveToSentItems: false }); }
    catch (e) { console.error("Lane email test failed", e?.message || e); return json({ error: "The test email didn't go through. Try again in a minute." }, 502); }
    return json({ ok: true, to: staff }, 200);
  }
  const people = Array.isArray(input?.people) ? input.people.map((p) => ({ email: clean(p?.email, 200).toLowerCase(), name: clean(p?.name, 120), mc: clean(p?.mc, 12).replace(/\D/g, ""), kind: ["ours", "told"].includes(p?.kind) ? p.kind : "seen" })) : [];
  if (!/^\d{1,12}$/.test(ref) || !lane || !people.length || people.length > BATCH || !people.every((p) => isEmail(p.email))) return json({ error: "Check the carriers and try again." }, 400);
  const all = JSON.stringify(people.map((p) => p.email)), off = await optedOut(db, people.map((p) => p.email));
  const recent = new Set((await db.prepare("SELECT DISTINCT email FROM mail_sends WHERE at>? AND ref<>? AND email IN (SELECT value FROM json_each(?))").bind(since(COLD_DAYS), ref, all).all()).results.map((r) => r.email));
  let left = PER_DAY - (await sentToday());
  const results = [], todo = [], seen = new Set();
  for (const p of people) {
    if (seen.has(p.email)) continue; seen.add(p.email);
    const why = off.has(p.email) ? "off" : p.kind === "seen" && recent.has(p.email) ? "recent" : left <= 0 ? "limit" : "";
    if (why) results.push({ email: p.email, result: why }); else { left--; todo.push(p); }
  }
  if (todo.length) await db.batch(todo.map((p) => db.prepare("INSERT INTO mail_people(email,token,name,mc,created) VALUES(?,?,?,?,?) ON CONFLICT(email) DO UPDATE SET name=CASE WHEN excluded.name<>'' THEN excluded.name ELSE name END,mc=CASE WHEN excluded.mc<>'' THEN excluded.mc ELSE mc END").bind(p.email, newToken(), p.name, p.mc, iso)));
  const tokens = new Map((await db.prepare("SELECT email,token FROM mail_people WHERE email IN (SELECT value FROM json_each(?))").bind(all).all()).results.map((r) => [r.email, r.token]));
  // One email each. Four at a time, which is what Microsoft allows for one mailbox.
  await Promise.all([0, 1, 2, 3].map(async () => { while (todo.length) { const p = todo.shift();
    // Claimed before it is sent, so two people pressing Send at once still means one email.
    const mine = await db.prepare("INSERT INTO mail_sends(ref,email,lane,name,mc,kind,by,at) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING").bind(ref, p.email, lane, p.name, p.mc, p.kind, staff, iso).run();
    if (!mine.meta.changes) { results.push({ email: p.email, result: "already" }); continue; }
    try { await send(p.email, personal(html, p, tokens.get(p.email))); results.push({ email: p.email, result: "sent" }); }
    catch (e) { console.error("Lane email failed", e?.message || e); await db.prepare("DELETE FROM mail_sends WHERE ref=? AND email=?").bind(ref, p.email).run(); results.push({ email: p.email, result: "failed" }); }
  } }));
  return json({ results }, 200);
}
