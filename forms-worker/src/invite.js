// Invitations to the load board, sent by staff from the employee portal. Same design as the customer rate confirmation
// email (ratecon.js). Each has a private link that fills in the request form, and one that stops further invitations.
import { json } from "./guard.js";
import { clean, esc, isEmail, DAY } from "./bids.js";
import { optedOut } from "./carrier-mail.js";

const BOARD_URL = "https://www.swiftlinkusa.com/load-board/", LOGO = "https://www.swiftlinkusa.com/img/swiftlink-logo-email.png", CONTACT = "info@swiftlinkusa.com";
const ADDRESS = "31500 W 13 Mile Rd, Suite 219, Farmington Hills, MI 48334"; // US law requires a postal address and a way to opt out in emails like this
export const SUBJECT = "You're invited to the SwiftLink load board";
const BATCH = 10, // per request: Cloudflare limits database calls per request; the portal sends larger lists in groups
   PER_DAY = 200, AGAIN_DAYS = 7;
export const INVITE_SCHEMA = "CREATE TABLE IF NOT EXISTS board_invites (email TEXT PRIMARY KEY, token TEXT NOT NULL UNIQUE, name TEXT NOT NULL DEFAULT '', by TEXT NOT NULL, sent TEXT NOT NULL, times INTEGER NOT NULL DEFAULT 1, opened TEXT, stopped TEXT)";
export const senderName = (email) => String(email).split("@")[0].split(/[._]/).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");

export function inviteMail({ name = "", note = "", by, token }) {
  const font = "font-family:'Segoe UI',Arial,Helvetica,sans-serif;", link = `${BOARD_URL}#join=${token}`, stop = `${BOARD_URL}#stop=${token}`;
  const rows = [["Loads", "Lane, dates, pallets, weight, route map and load diagram"], ["Your rate", "Send it from the load in under a minute"], ["Getting paid", "2-day quick pay for a 3% fee, Net 21 with no fee, or through your factoring company if it works with us"], ["Cost", "Free. No password, we email you a code"]];
  const steps = ["Click the button and enter your MC number.", "We review it and email you when you're approved.", "Sign in, see our loads and send your rates."];
  return `<!doctype html><html><body style="margin:0;padding:0;background:#f2f4f8">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#f2f4f8"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width:600px;max-width:600px;background:#ffffff;border:1px solid #dce2eb;${font}color:#1b2a4a">
<tr><td style="padding:22px 28px 18px 28px;border-bottom:4px solid #c9a227"><img src="${LOGO}" width="170" alt="SwiftLink Logistics" style="display:block;border:0;width:170px;height:auto"></td></tr>
<tr><td style="padding:28px 28px 8px 28px;${font}font-size:15px;line-height:22px;color:#1b2a4a">
<p style="margin:0 0 14px 0">Hello${name ? " " + esc(name) : ""},</p>
<p style="margin:0 0 18px 0">We'd like to have you on the <b>SwiftLink load board</b>. It's where approved carriers see our available loads and send us their rates directly.</p>
${note ? `<p style="margin:0 0 18px 0">${esc(note).replace(/\n/g, "<br>")}</p>` : ""}
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border:1px solid #dce2eb;background:#f8f9fc">
${rows.map(([k, v], i) => `<tr><td valign="top" style="padding:9px 14px;${i ? "border-top:1px solid #e6eaf0;" : ""}${font}font-size:13px;color:#626e83;width:100px">${k}</td><td style="padding:9px 14px;${i ? "border-top:1px solid #e6eaf0;" : ""}${font}font-size:14px;line-height:20px;color:#1b2a4a">${v}</td></tr>`).join("\n")}
</table>
</td></tr>
<tr><td align="center" style="padding:24px 28px 8px 28px">
<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td align="center" bgcolor="#c9a227" style="background:#c9a227;border-radius:8px">
<a href="${link}" target="_blank" style="display:inline-block;padding:15px 34px;${font}font-size:16px;font-weight:700;color:#1b2a4a;text-decoration:none;border-radius:8px">Get load board access</a>
</td></tr></table>
</td></tr>
<tr><td style="padding:16px 28px 6px 28px;${font}font-size:14px;line-height:22px;color:#1b2a4a"><b>How it works</b><br>${steps.map((s, i) => `${i + 1}. ${s}`).join("<br>")}</td></tr>
<tr><td style="padding:12px 28px 26px 28px;${font}font-size:14px;line-height:21px;color:#1b2a4a"><p style="margin:0 0 14px 0">Questions? Just reply to this email.</p><p style="margin:0">${esc(senderName(by))}<br>SwiftLink Logistics, LLC &nbsp;·&nbsp; MC 1813814</p></td></tr>
<tr><td style="padding:14px 28px;background:#f8f9fc;border-top:1px solid #e6eaf0;${font}font-size:12px;line-height:18px;color:#626e83">SwiftLink Logistics, LLC &nbsp;·&nbsp; <a href="https://www.swiftlinkusa.com" style="color:#626e83">www.swiftlinkusa.com</a><br>${ADDRESS}<br><a href="${stop}" style="color:#626e83">Don't send me load board invitations</a></td></tr>
</table></td></tr></table></body></html>`;
}

/** /internal/access/invites (list) and /internal/access/invite (send, test or preview), for signed-in staff. */
export async function internalInvites(path, input, staff, env, deps) {
  const db = env.RATECONS, now = deps.now(), iso = new Date(now).toISOString();
  if (path === "/invites") {
    const rows = (await db.prepare(`SELECT i.email,i.name,i.by,i.sent,i.times,i.opened,i.stopped,
      EXISTS(SELECT 1 FROM board_emails e JOIN board_accounts a ON a.id=e.account_id WHERE e.email=i.email AND e.approved=1 AND a.status='approved') AS approved,
      EXISTS(SELECT 1 FROM board_emails e WHERE e.email=i.email) AS asked FROM board_invites i ORDER BY i.sent DESC LIMIT 500`).all()).results;
    return json({ invites: rows.map(({ approved, asked, ...r }) => ({ ...r, status: approved ? "approved" : asked ? "asked" : r.stopped ? "stopped" : r.opened ? "opened" : "sent" })), subject: SUBJECT, batch: BATCH }, 200);
  }
  const note = String(input?.note ?? "").replace(/\r/g, "").replace(/[^\S\n]+/g, " ").replace(/\n{3,}/g, "\n\n").trim().slice(0, 1000), subject = clean(input?.subject, 150) || SUBJECT;
  const people = Array.isArray(input?.people) ? input.people.map((p) => ({ email: clean(p?.email, 200).toLowerCase(), name: clean(p?.name, 80) })) : [];
  if (input?.preview) return json({ html: inviteMail({ name: people[0]?.name, note, by: staff, token: "preview" }), subject }, 200);
  const send = (to, name, token) => deps.sendMail(env, { message: { subject, body: { contentType: "HTML", content: inviteMail({ name, note, by: staff, token }) }, toRecipients: [{ emailAddress: { address: to } }], replyTo: [{ emailAddress: { address: staff } }] }, saveToSentItems: false });
  if (input?.test) { try { await send(staff, people[0]?.name || "", "preview"); } catch (e) { console.error("Invite test failed", e?.message || e); return json({ error: "The test email didn't go through. Try again in a minute." }, 502); } return json({ ok: true, to: staff }, 200); }
  if (!people.length || people.length > BATCH || !people.every((p) => isEmail(p.email))) return json({ error: "Check the email addresses and try again." }, 400);
  let left = PER_DAY - (await db.prepare("SELECT count(*) AS n FROM board_invites WHERE sent>?").bind(new Date(now - DAY).toISOString()).first()).n;
  const results = [], todo = [], seen = new Set(), marks = people.map(() => "?").join(","), all = people.map((p) => p.email);
  const olds = new Map((await db.prepare(`SELECT email,token,sent,stopped FROM board_invites WHERE email IN (${marks})`).bind(...all).all()).results.map((r) => [r.email, r]));
  const known = new Map((await db.prepare(`SELECT e.email,max(CASE WHEN a.status='approved' AND e.approved=1 THEN 1 ELSE 0 END) AS ok FROM board_emails e JOIN board_accounts a ON a.id=e.account_id WHERE e.email IN (${marks}) GROUP BY e.email`).bind(...all).all()).results.map((r) => [r.email, r.ok]));
  const off = await optedOut(db, all); // unsubscribed from our load emails: that means these too
  for (const p of people) {
    if (seen.has(p.email)) continue; seen.add(p.email);
    const old = olds.get(p.email);
    const why = old?.stopped || off.has(p.email) ? "stopped" : known.get(p.email) ? "approved" : known.has(p.email) ? "asked" : old && now - Date.parse(old.sent) < AGAIN_DAYS * DAY ? "recent" : left <= 0 ? "limit" : "";
    if (why) results.push({ email: p.email, result: why }); else { left--; todo.push({ ...p, old, token: old?.token || [...crypto.getRandomValues(new Uint8Array(20))].map((x) => x.toString(16).padStart(2, "0")).join("") }); }
  }
  // One email each, so nobody sees who else was invited. Four at a time, which is what Microsoft allows for one mailbox.
  await Promise.all([0, 1, 2, 3].map(async () => { while (todo.length) { const p = todo.shift();
    // Recorded first: the link has to work the moment the email lands.
    await db.prepare("INSERT INTO board_invites(email,token,name,by,sent) VALUES(?,?,?,?,?) ON CONFLICT(email) DO UPDATE SET name=CASE WHEN excluded.name<>'' THEN excluded.name ELSE name END,by=excluded.by,sent=excluded.sent,times=times+1").bind(p.email, p.token, p.name, staff, iso).run();
    try { await send(p.email, p.name, p.token); results.push({ email: p.email, result: "sent" }); }
    catch (e) { console.error("Invite failed", e?.message || e); results.push({ email: p.email, result: "failed" });
      await (p.old ? db.prepare("UPDATE board_invites SET sent=?,times=times-1 WHERE email=?").bind(p.old.sent, p.email) : db.prepare("DELETE FROM board_invites WHERE email=?").bind(p.email)).run(); }
  } }));
  return json({ results }, 200);
}

/** GET /access/invite/<token> fills in the request form; POST /access/stop/<token> ends invitations to that address. */
export async function publicInvite(kind, token, db, deps) {
  const row = await db.prepare("SELECT email,name,opened FROM board_invites WHERE token=?").bind(token).first(), iso = new Date(deps.now()).toISOString();
  if (!row) return null;
  if (kind === "stop") { await db.prepare("UPDATE board_invites SET stopped=COALESCE(stopped,?) WHERE token=?").bind(iso, token).run(); return { ok: true, email: row.email }; }
  if (!row.opened) await db.prepare("UPDATE board_invites SET opened=? WHERE token=?").bind(iso, token).run();
  return { email: row.email, name: row.name };
}
