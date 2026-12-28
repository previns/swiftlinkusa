// Counter offers on carrier bids. Staff type a price on a bid in the portal; the carrier gets a short email with a link to
// www.swiftlinkusa.com/counter/#<token>, where they accept it or send their own price. Either answer is saved as a new bid
// at that price, so the portal's prices, history and booking work as usual. Accepting is still not a booking.
import { json } from "./guard.js";
import { isToken, newToken } from "./ratecon.js";
import { CONTACT, clean, coverUrl, dollars, ensure, esc, rateOf } from "./bids.js";

const LINK_BASE = "https://www.swiftlinkusa.com/counter/#", RESEND_MS = 2 * 60_000;
const button = (url, text) => `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:14px 0"><tr><td bgcolor="#c9a227" style="background-color:#c9a227;border-radius:6px;padding:12px 26px"><a href="${url}" style="color:#1b2a4a;font-size:16px;font-weight:700;text-decoration:none"><font color="#1b2a4a"><b>${text}</b></font></a></td></tr></table>`;
const to = (...list) => [...new Set(list.filter(Boolean).map((x) => x.toLowerCase()))].map((address) => ({ emailAddress: { address } }));
const mail = (subject, html, extra) => ({ message: { subject: subject.slice(0, 250), body: { contentType: "HTML", content: `<div style="font-family:Aptos,Calibri,Arial,sans-serif;font-size:11pt;color:#1b2a4a">${html}</div>` }, ...extra }, saveToSentItems: false });
const firstName = (email) => { const n = email.split("@")[0].split(/[._]/)[0]; return n === "info" ? "" : n.charAt(0).toUpperCase() + n.slice(1); };

export const COUNTER_SCHEMA = [
  // status: open, accepted, countered (they answered with reply_cents), replaced (we sent a newer one) or withdrawn.
  `CREATE TABLE IF NOT EXISTS bid_counters (id INTEGER PRIMARY KEY AUTOINCREMENT, token TEXT NOT NULL UNIQUE, ref TEXT NOT NULL, mc TEXT NOT NULL, bid_id INTEGER NOT NULL,
    their_cents INTEGER NOT NULL, rate_cents INTEGER NOT NULL, email TEXT NOT NULL, by_email TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open', reply_cents INTEGER, at TEXT NOT NULL, answered TEXT)`,
  "CREATE INDEX IF NOT EXISTS bid_counters_ref ON bid_counters(ref, mc)",
];

/** The newest counter we sent each carrier on these loads. The link's token never leaves this worker except by email. */
export const countersFor = async (db, refs) => (await db.prepare(`SELECT ref,mc,rate_cents,by_email AS by,status,reply_cents,at,answered FROM bid_counters WHERE id IN (SELECT max(id) FROM bid_counters WHERE ref IN (${refs.map(() => "?").join(",")}) GROUP BY ref,mc)`).bind(...refs).all()).results;

/** The email a carrier gets, team inbox copied. Short on purpose: the price, the lane, one button. */
export function counterMessage(c, lane, team = CONTACT) {
  const me = firstName(c.by_email);
  return mail(`Counter-offer: ${dollars(c.rate_cents)} | ${lane}`, `<p>Can you do <b>${dollars(c.rate_cents)}</b> all-in on ${esc(lane)}? You offered ${dollars(c.their_cents)}.</p>${button(LINK_BASE + c.token, "Accept or counter-offer")}<p>${me ? esc(me) + "<br>" : ""}SwiftLink Logistics</p>`,
    { toRecipients: to(c.email), ccRecipients: to(team), replyTo: to(c.by_email) });
}

/** What the team gets when the carrier answers: whoever sent the counter and whoever posted the load, team inbox copied. */
export function answerMessage(c, bid, load, lane, team) {
  const yes = bid.rate_cents === c.rate_cents, people = to(c.by_email, load.posted_by), phone = bid.phone && `(${bid.phone.slice(0, 3)}) ${bid.phone.slice(3, 6)}-${bid.phone.slice(6)}`;
  return mail(yes ? `Accepted ${dollars(c.rate_cents)}: ${bid.company} | ${lane}` : `${dollars(bid.rate_cents)} counter-offer from ${bid.company} (we offered ${dollars(c.rate_cents)}) | ${lane}`,
    `<p><b>${esc(bid.company)}</b> (MC ${esc(bid.mc)}) ${yes ? `accepted <b>${dollars(c.rate_cents)}</b>` : `sent a counter-offer of <b>${dollars(bid.rate_cents)}</b>. We offered ${dollars(c.rate_cents)}`} on ${esc(lane)}.</p><p>${[phone, bid.email].filter(Boolean).map(esc).join("<br>")}</p>${button(coverUrl(load.ref), yes ? "Open the load to book" : "Counter-offer or book")}${yes ? "<p>Nothing is booked yet. Vet the MC and call the number on file with FMCSA before you book them.</p>" : ""}`,
    { toRecipients: people, ccRecipients: to(team).filter((x) => !people.some((p) => p.emailAddress.address === x.emailAddress.address)), replyTo: to(bid.email) });
}

/** POST /internal/bids/counter { id, rate }: sends the carrier our price on their latest bid. */
export async function sendCounter(input, by, db, env, deps) {
  const cents = rateOf(input?.rate), now = deps.now();
  if (!Number.isInteger(input?.id) || !cents) return json({ error: "Enter your price in dollars, like 1350." }, 400);
  const bid = await db.prepare("SELECT * FROM bids WHERE id=?").bind(input.id).first();
  if (!bid) return json({ error: "That bid is gone. Refresh the page." }, 404);
  const load = await db.prepare("SELECT * FROM bid_loads WHERE ref=?").bind(bid.ref).first();
  if (!load || load.status !== "open" || Date.parse(load.expires) <= now) return json({ error: "This load isn't open for bids anymore." }, 409);
  if ((await db.prepare("SELECT max(id) AS id FROM bids WHERE ref=? AND mc=?").bind(bid.ref, bid.mc).first()).id !== bid.id) return json({ error: `${bid.company} just changed their bid. Check the new one first.` }, 409);
  if (!bid.email) return json({ error: "They didn't leave an email. Call them instead." }, 409);
  if (cents >= bid.rate_cents) return json({ error: `They already offered ${dollars(bid.rate_cents)}. Enter less than that.` }, 409);
  // A double click or a retry after a slow answer must not email the carrier twice.
  if (await db.prepare("SELECT id FROM bid_counters WHERE bid_id=? AND rate_cents=? AND status='open' AND at>?").bind(bid.id, cents, new Date(now - RESEND_MS).toISOString()).first()) return json({ ok: true, to: bid.email }, 200);
  const c = { token: newToken(), rate_cents: cents, their_cents: bid.rate_cents, email: bid.email, by_email: by };
  await db.prepare("INSERT INTO bid_counters(token,ref,mc,bid_id,their_cents,rate_cents,email,by_email,at) VALUES(?,?,?,?,?,?,?,?,?)").bind(c.token, bid.ref, bid.mc, bid.id, c.their_cents, cents, c.email, by, new Date(now).toISOString()).run();
  try { await deps.sendMail(env, counterMessage(c, JSON.parse(load.data).lane, env.TO_ADDRESS)); }
  catch (e) { console.error("Counter email failed", e?.message || e); await db.prepare("DELETE FROM bid_counters WHERE token=?").bind(c.token).run(); return json({ error: "The email didn't go out, so nothing was sent. Try again in a minute." }, 502); }
  await db.prepare("UPDATE bid_counters SET status='replaced' WHERE ref=? AND mc=? AND status='open' AND token<>?").bind(bid.ref, bid.mc, c.token).run();
  return json({ ok: true, to: bid.email }, 200);
}

/** GET /offers/<token> shows our price; POST answers it with action=accept, or action=counter and a rate. */
export async function publicOffer(request, env, deps, allowed) {
  const token = new URL(request.url).pathname.slice("/offers/".length), db = env.RATECONS, reply = (body, status = 200) => json(body, status, allowed);
  await ensure(db);
  const c = isToken(token) ? await db.prepare("SELECT * FROM bid_counters WHERE token=?").bind(token).first() : null;
  const load = c && (await db.prepare("SELECT * FROM bid_loads WHERE ref=?").bind(c.ref).first());
  if (!load) return reply({ error: `This link is not valid. Email us at ${CONTACT} about this load.` }, 404);
  const data = JSON.parse(load.data), open = load.status === "open" && Date.parse(load.expires) > deps.now();
  const view = (x) => ({ state: x.status === "open" && !open ? "closed" : x.status, lane: data.lane, offer: dollars(x.rate_cents), yours: dollars(x.their_cents), reply: x.reply_cents ? dollars(x.reply_cents) : "" });
  if (request.method === "GET") return reply({ ...view(c), ...(c.status === "open" && open ? { load: data.load, equipment: data.equipment, miles: data.miles, rows: data.rows } : {}) });
  let form; try { form = await request.formData(); } catch { return reply({ error: "Invalid submission" }, 400); }
  const action = String(form.get("action") ?? "");
  if (action !== "accept" && action !== "counter") return reply({ error: "Invalid submission" }, 400);
  if (c.status !== "open" || !open) return reply(view(c)); // already answered (or gone): show where it stands, change nothing
  const cents = action === "accept" ? c.rate_cents : rateOf(form.get("rate"));
  if (!cents) return reply({ error: "Enter your all-in rate in dollars, like 1450." }, 422);
  if (action === "counter" && cents <= c.rate_cents) return reply({ error: `We're already offering ${dollars(c.rate_cents)}. Accept it, or enter more than that.` }, 422);
  const at = new Date(deps.now()).toISOString(), ip = clean(request.headers.get("CF-Connecting-IP"), 64), live = "SELECT 1 FROM bid_counters c JOIN bid_loads l ON l.ref=c.ref WHERE c.token=? AND c.status='open' AND l.status='open'";
  // One transaction: the answer counts once however many times it is pressed, and carries over what they told us before.
  const [saved] = await db.batch([
    db.prepare(`INSERT INTO bids(ref,company,mc,name,phone,email,rate_cents,available,eta_pickup,eta_delivery,note,at,ip,account_id,equipment) SELECT ref,company,mc,name,phone,email,?,available,eta_pickup,eta_delivery,note,?,?,account_id,equipment FROM bids WHERE id=? AND EXISTS(${live})`).bind(cents, at, ip, c.bid_id, token),
    db.prepare("UPDATE bid_counters SET status=?,reply_cents=?,answered=? WHERE token=? AND status='open' AND EXISTS(SELECT 1 FROM bid_loads l WHERE l.ref=bid_counters.ref AND l.status='open')").bind(action === "accept" ? "accepted" : "countered", cents, at, token),
  ]);
  const after = await db.prepare("SELECT * FROM bid_counters WHERE token=?").bind(token).first();
  if (saved.meta.changes) {
    const bid = await db.prepare("SELECT * FROM bids WHERE id=?").bind(c.bid_id).first();
    // The answer is saved either way; the portal shows it even if this email fails.
    try { await deps.sendMail(env, answerMessage(c, { ...bid, rate_cents: cents }, load, data.lane, env.TO_ADDRESS)); } catch (e) { console.error("Counter answer email failed", e?.message || e); }
  }
  return reply(view(after));
}
