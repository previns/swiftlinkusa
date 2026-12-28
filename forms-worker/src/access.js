// Carrier access to the load board. A carrier asks for access with their MC, the emails that should get in and their
// factoring company; staff approve or deny in the employee portal (/internal/access); approved emails sign in with a
// 6-digit code. Nothing on the board is served without a session that is still approved at that moment.
import { json } from "./guard.js";
import { clean, ensure as ensureBids, esc, isEmail, isMc, isStaff, lookupMc, mcOf, DAY } from "./bids.js";
import { timingSafeEqual } from "./ratecon.js";
import { INVITE_SCHEMA, internalInvites, publicInvite } from "./invite.js";

const BOARD_URL = "https://www.swiftlinkusa.com/load-board/", CONTACT = "info@swiftlinkusa.com";
export const DIRECT_PAY = "SwiftLink can pay you directly: 2-day quick pay for a 3% fee, or Net 21 days with no fee.";
const SESSION_DAYS = 30, CODE_MINUTES = 10, CODE_TRIES = 5, CODES_PER_HOUR = 5, MAX_EMAILS = 10, MAX_PENDING = 500;

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS board_accounts (id INTEGER PRIMARY KEY AUTOINCREMENT, mc TEXT NOT NULL UNIQUE, company TEXT NOT NULL, place TEXT NOT NULL DEFAULT '',
    phone TEXT NOT NULL DEFAULT '', factor TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'pending', onboarded INTEGER NOT NULL DEFAULT 0,
    created TEXT NOT NULL, requested TEXT NOT NULL, updated TEXT, updated_by TEXT)`,
  // Every email is approved on its own: a second request under an approved MC never lets a new address in by itself.
  "CREATE TABLE IF NOT EXISTS board_emails (account_id INTEGER NOT NULL, email TEXT NOT NULL, approved INTEGER NOT NULL DEFAULT 0, added TEXT NOT NULL, last_seen TEXT, PRIMARY KEY(account_id, email))",
  "CREATE INDEX IF NOT EXISTS board_emails_email ON board_emails(email)",
  "CREATE TABLE IF NOT EXISTS board_codes (email TEXT PRIMARY KEY, hash TEXT NOT NULL, expires TEXT NOT NULL, tries INTEGER NOT NULL, sent INTEGER NOT NULL, since TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS board_sessions (hash TEXT PRIMARY KEY, email TEXT NOT NULL, account_id INTEGER NOT NULL, expires TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS board_factors (name TEXT PRIMARY KEY, approves INTEGER)",
  INVITE_SCHEMA,
];
const ready = new WeakSet();
// The bid tables come first: requests look up company names in the MC cache kept there.
async function ensure(db) { if (ready.has(db)) return; await ensureBids(db); await db.batch(SCHEMA.map((s) => db.prepare(s)));
  // What the carrier's factoring company was before they last changed it themselves, and when.
  for (const c of ["factor_was TEXT", "factor_at TEXT"]) try { await db.prepare("ALTER TABLE board_accounts ADD COLUMN " + c).run(); } catch {}
  ready.add(db); }
const hex = (b) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
const sha = async (v) => hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(v)));

// ---------- factoring companies: "Triumph Business Capital, LLC" and "Triumph" are the same one
const GENERIC = new Set("llc inc corp co ltd lp the of and capital captial financial finance financing factoring factors funding solutions services service group business commercial credit freight fbo".split(" "));
export const factorCore = (v) => String(v ?? "").toLowerCase().replace(/['’]/g, "").replace(/[^a-z0-9]+/g, " ").trim().split(" ").filter((w) => w && !GENERIC.has(w)).join(" ");
/** approves: 1 yes, 0 no, null not decided or not on our list. name: the entry on our list it matched. */
export function matchFactor(typed, list) {
  const core = factorCore(typed), hits = core ? list.filter((f) => !/^self/i.test(f.name) && factorCore(f.name) === core) : [];
  if (!hits.length) return { approves: null, name: "" };
  const pick = hits.find((f) => f.approves === 0) || hits.find((f) => f.approves === 1) || hits[0];
  return { approves: pick.approves, name: pick.name };
}
const noFactor = (v) => !v || /^(none|no|n\/?a|self|no factor.*|we don'?t.*|not? factor.*)$/i.test(v);
const factors = async (db) => (await db.prepare("SELECT name,approves FROM board_factors").all()).results;
/** What a carrier is told about getting paid. */
export async function payFor(db, factor) {
  if (noFactor(factor)) return { ok: null, text: DIRECT_PAY };
  const ok = matchFactor(factor, await factors(db)).approves === 1;
  return { ok, text: ok ? `We're set up with ${factor}, so you can factor our loads as usual.` : `We're not set up with ${factor} right now. ${DIRECT_PAY}` };
}

/** The signed-in carrier for a request, or null. Checked against the account every time, so removing access works at once. */
export async function sessionOf(request, db, deps) {
  await ensure(db);
  const token = (request.headers.get("Authorization") || "").match(/^Bearer ([a-f0-9]{64})$/)?.[1];
  if (!token) return null;
  return (await db.prepare("SELECT s.email,a.id AS account_id,a.mc,a.company,a.place,a.phone,a.factor,a.onboarded FROM board_sessions s JOIN board_accounts a ON a.id=s.account_id JOIN board_emails e ON e.account_id=a.id AND e.email=s.email WHERE s.hash=? AND s.expires>? AND a.status='approved' AND e.approved=1").bind(await sha(token), new Date(deps.now()).toISOString()).first()) || null;
}

const mail = (to, subject, html, extra = {}) => ({ message: { subject, body: { contentType: "HTML", content: `<div style="font-family:Aptos,Calibri,Arial,sans-serif;font-size:11pt;color:#1b2a4a">${html}</div>` }, toRecipients: [{ emailAddress: { address: to } }], ...extra }, saveToSentItems: false });
const button = (url, text) => `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:14px 0"><tr><td bgcolor="#c9a227" style="background-color:#c9a227;border-radius:6px;padding:12px 26px"><a href="${url}" style="color:#1b2a4a;font-size:16px;font-weight:700;text-decoration:none"><font color="#1b2a4a"><b>${text}</b></font></a></td></tr></table>`;
const emailsIn = (v) => [...new Set(String(v ?? "").toLowerCase().split(/[\s,;]+/).filter(Boolean))];

/** /access/*: request access, sign in, sign out. */
export async function publicAccess(request, env, deps, allowed) {
  const db = env.RATECONS, url = new URL(request.url), path = url.pathname.replace(/^\/access/, ""), now = deps.now(), iso = new Date(now).toISOString(), reply = (b, s = 200) => json(b, s, allowed);
  await ensure(db);
  const ip = clean(request.headers.get("CF-Connecting-IP"), 64), allow = async () => !env.SUBMIT_LIMIT || (await env.SUBMIT_LIMIT.limit({ key: "mc:" + ip })).success;
  const inv = path.match(/^\/(invite|stop)\/([a-f0-9]{40})$/);
  if (inv && request.method === (inv[1] === "stop" ? "POST" : "GET")) { const r = await publicInvite(inv[1], inv[2], db, deps); return r ? reply(r) : reply({ error: "This link isn't valid any more." }, 404); }
  if (request.method === "GET") {
    const mc = path.match(/^\/mc\/(\d{1,12})$/)?.[1];
    if (mc !== undefined) { const found = isMc(mcOf(mc)) ? await lookupMc(db, mcOf(mc), deps, allow) : null; return reply(found ? { name: found.name, place: found.place } : { name: null }); }
    if (path === "/factor") return reply(await payFor(db, clean(url.searchParams.get("name"), 80)));
    if (path === "/me") { const s = await sessionOf(request, db, deps); return s ? reply({ email: s.email, company: s.company, mc: s.mc, factor: s.factor, onboarded: !!s.onboarded, pay: await payFor(db, s.factor) }) : reply({ error: "Sign in" }, 401); }
    return reply({ error: "Not found" }, 404);
  }
  if (path === "/signout") { const t = (request.headers.get("Authorization") || "").match(/^Bearer ([a-f0-9]{64})$/)?.[1]; if (t) await db.prepare("DELETE FROM board_sessions WHERE hash=?").bind(await sha(t)).run(); return reply({ ok: true }); }
  let form;
  try { form = await request.formData(); } catch { return reply({ error: "Invalid submission" }, 400); }
  if (String(form.get("website") ?? "")) return reply({ ok: true }); // honeypot

  if (path === "/factor") { // a signed-in carrier changes who factors for them; staff hear about it, access stays the same
    const s = await sessionOf(request, db, deps); if (!s) return reply({ error: "Sign in again to change this.", signIn: true }, 401);
    const typed = form.get("factors") === "no" ? "" : clean(form.get("factor"), 80), factor = noFactor(typed) ? "" : typed;
    if (!typed && form.get("factors") !== "no") return reply({ error: "Enter your factoring company, or choose that you don't use one." }, 422);
    if (factor !== s.factor) {
      await db.prepare("UPDATE board_accounts SET factor=?,factor_was=?,factor_at=? WHERE id=?").bind(factor, s.factor, iso, s.account_id).run();
      const ok = factor ? matchFactor(factor, await factors(db)).approves : null;
      deps.later(deps.sendMail(env, mail(env.TO_ADDRESS || CONTACT, `Factoring change: ${s.company} (MC ${s.mc})`.slice(0, 250), `<p><b>${esc(s.company)}</b> (MC ${esc(s.mc)}) changed their factoring company on the load board.</p><p>Before: <b>${esc(s.factor || "None")}</b><br>Now: <b>${esc(factor || "None")}</b>${factor ? ` (${ok === 1 ? "approves us" : ok === 0 ? "does not approve us" : "not on our list"})` : ""}<br>Changed by: ${esc(s.email)}</p><p>Before you pay a new factoring company, get a notice of assignment or letter of release and confirm it using the phone number FMCSA has for the carrier.</p>${button("https://app.swiftlinkusa.com/apps/load-board/carriers.html", "Open Load Board Access")}`)).catch((e) => console.error("Factoring change email failed", e?.message || e)));
    }
    return reply({ factor, pay: await payFor(db, factor) });
  }

  if (path === "/verify") {
    const email = clean(form.get("email"), 200).toLowerCase(), code = clean(form.get("code"), 12).replace(/\D/g, ""), wrong = () => reply({ error: "That code isn't right or has expired. Check the newest email, or send a new code." }, 422);
    const row = await db.prepare("SELECT * FROM board_codes WHERE email=?").bind(email).first();
    if (!row || row.tries >= CODE_TRIES || Date.parse(row.expires) < now || code.length !== 6) return wrong();
    // Counted before checking, so parallel guesses cannot get extra tries.
    const used = await db.prepare("UPDATE board_codes SET tries=tries+1 WHERE email=? AND tries<?").bind(email, CODE_TRIES).run();
    if (!used.meta.changes || !timingSafeEqual(row.hash, await sha(`${env.RATECON_KEY}:${email}:${code}`))) return wrong();
    const who = await db.prepare("SELECT a.id FROM board_emails e JOIN board_accounts a ON a.id=e.account_id WHERE e.email=? AND e.approved=1 AND a.status='approved' ORDER BY a.onboarded DESC,a.id LIMIT 1").bind(email).first();
    if (!who) return wrong();
    const token = hex(crypto.getRandomValues(new Uint8Array(32)));
    await db.batch([db.prepare("INSERT INTO board_sessions(hash,email,account_id,expires) VALUES(?,?,?,?)").bind(await sha(token), email, who.id, new Date(now + SESSION_DAYS * DAY).toISOString()),
      db.prepare("UPDATE board_codes SET tries=? WHERE email=?").bind(CODE_TRIES, email), db.prepare("UPDATE board_emails SET last_seen=? WHERE account_id=? AND email=?").bind(iso, who.id, email), db.prepare("DELETE FROM board_sessions WHERE expires<?").bind(iso)]);
    return reply({ token });
  }

  const notHuman = await deps.verifyHuman(form, request, env, allowed);
  if (notHuman) return notHuman;

  if (path === "/code") {
    const email = clean(form.get("email"), 200).toLowerCase();
    if (!isEmail(email)) return reply({ error: "Enter your email address." }, 422);
    // Same answer and same speed whether or not the email is approved, so the page cannot be used to find out who is.
    deps.later((async () => {
      if (!(await db.prepare("SELECT 1 AS x FROM board_emails e JOIN board_accounts a ON a.id=e.account_id WHERE e.email=? AND e.approved=1 AND a.status='approved'").bind(email).first())) return;
      const old = await db.prepare("SELECT sent,since FROM board_codes WHERE email=?").bind(email).first(), fresh = !old || now - Date.parse(old.since) > 3_600_000;
      if (!fresh && old.sent >= CODES_PER_HOUR) return;
      const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1_000_000).padStart(6, "0");
      await db.prepare("INSERT INTO board_codes(email,hash,expires,tries,sent,since) VALUES(?,?,?,0,1,?) ON CONFLICT(email) DO UPDATE SET hash=excluded.hash,expires=excluded.expires,tries=0,sent=?,since=?").bind(email, await sha(`${env.RATECON_KEY}:${email}:${code}`), new Date(now + CODE_MINUTES * 60_000).toISOString(), iso, fresh ? 1 : old.sent + 1, fresh ? iso : old.since).run();
      await deps.sendMail(env, mail(email, `${code} is your SwiftLink load board code`, `<p>Your sign-in code is:</p><p style="font-size:28px;font-weight:700;letter-spacing:4px;margin:8px 0">${code}</p><p>It works for ${CODE_MINUTES} minutes. If you didn't ask for it, ignore this email. We never ask for this code by phone or text.</p>`));
    })().catch((e) => console.error("Sign-in code failed", e?.message || e)));
    return reply({ ok: true });
  }

  if (path === "/request") {
    const mc = mcOf(form.get("mc")), emails = emailsIn(form.get("emails")), digits = clean(form.get("phone"), 40).replace(/\D/g, "").replace(/^1(?=\d{10}$)/, ""), factor = form.get("factors") === "no" ? "" : clean(form.get("factor"), 80), note = clean(form.get("note"), 500);
    if (!isMc(mc)) return reply({ error: "Enter your MC number." }, 422);
    if (!emails.length || emails.length > MAX_EMAILS) return reply({ error: `Enter between 1 and ${MAX_EMAILS} email addresses.` }, 422);
    const bad = emails.find((e) => !isEmail(e) || e.length > 200); if (bad) return reply({ error: `Check this email address: ${bad.slice(0, 80)}` }, 422);
    if (!/^\d{10}$/.test(digits)) return reply({ error: "Enter a 10-digit phone number." }, 422);
    if (form.get("factors") !== "no" && !factor) return reply({ error: "Enter your factoring company, or choose that you don't use one." }, 422);
    const old = await db.prepare("SELECT * FROM board_accounts WHERE mc=?").bind(mc).first();
    if (!old && (await db.prepare("SELECT count(*) AS n FROM board_accounts WHERE status='pending'").first()).n >= MAX_PENDING) return reply({ error: `We can't take more requests online right now. Email us at ${CONTACT}.` }, 409);
    const found = await lookupMc(db, mc, deps), company = found?.name || old?.company || `MC ${mc}`;
    // Someone else could type an approved carrier's MC, so their details never change what is already approved.
    if (!old) await db.prepare("INSERT INTO board_accounts(mc,company,place,phone,factor,note,created,requested) VALUES(?,?,?,?,?,?,?,?)").bind(mc, company, found?.place || "", digits, factor, note, iso, iso).run();
    else if (old.status === "pending") await db.prepare("UPDATE board_accounts SET company=?,place=?,phone=?,factor=?,note=?,requested=? WHERE id=?").bind(company, found?.place || old.place, digits, factor, note, iso, old.id).run();
    else await db.prepare("UPDATE board_accounts SET requested=? WHERE id=?").bind(iso, old.id).run();
    const id = old?.id ?? (await db.prepare("SELECT id FROM board_accounts WHERE mc=?").bind(mc).first()).id;
    if ((await db.prepare("SELECT count(*) AS n FROM board_emails WHERE account_id=?").bind(id).first()).n + emails.length <= 40) await db.batch(emails.map((e) => db.prepare("INSERT OR IGNORE INTO board_emails(account_id,email,approved,added) VALUES(?,?,0,?)").bind(id, e, iso)));
    const f = noFactor(factor) ? null : matchFactor(factor, await factors(db));
    const row = (k, v) => (v ? `<tr><td style="padding:5px 16px 5px 0;color:#626e83">${k}</td><td style="padding:5px 0"><b>${esc(v)}</b></td></tr>` : "");
    deps.later(deps.sendMail(env, mail(env.TO_ADDRESS || CONTACT, `Load board request: ${company} (MC ${mc})`.slice(0, 250), `<p>${old ? "Another request came in for a carrier you already have" : "A carrier asked for access to the load board"}.</p><table role="presentation" cellpadding="0" cellspacing="0">${row("Company", company)}${row("MC", mc)}${row("Phone", digits)}${row("Emails", emails.join(", "))}${row("Factoring", factor ? `${factor} (${f?.approves === 1 ? "approves us" : f?.approves === 0 ? "does not approve us" : "not on our list"})` : "None")}${row("Note", note)}</table><p>Nobody has checked these details. Approve or deny it in the portal under Load Board.</p>${button("https://app.swiftlinkusa.com/apps/load-board/carriers.html", "Review the request")}`)).catch((e) => console.error("Request email failed", e?.message || e)));
    return reply({ ok: true, company: found?.name || "", pay: await payFor(db, factor) });
  }
  return reply({ error: "Not found" }, 404);
}

/** /internal/access*: the portal's approval screen. */
export async function internalAccess(request, env, deps) {
  if (!env.RATECON_KEY || !timingSafeEqual(request.headers.get("Authorization") || "", "Bearer " + env.RATECON_KEY)) return json({ error: "Forbidden" }, 403);
  const staff = clean(request.headers.get("X-Employee-Email"), 200).toLowerCase();
  if (!isStaff(staff)) return json({ error: "Employee identity required" }, 403);
  const db = env.RATECONS, path = new URL(request.url).pathname.replace(/^\/internal\/access/, ""), now = deps.now(), iso = new Date(now).toISOString();
  await ensure(db);
  if (path === "" && request.method === "GET") {
    const [accounts, emails, list] = await Promise.all([db.prepare("SELECT * FROM board_accounts ORDER BY requested DESC LIMIT 1000").all(), db.prepare("SELECT account_id,email,approved,added,last_seen,(SELECT i.by FROM board_invites i WHERE i.email=board_emails.email) AS invited_by FROM board_emails ORDER BY added,email").all(), factors(db)]);
    return json({ accounts: accounts.results.map((a) => ({ ...a, factorMatch: noFactor(a.factor) ? null : matchFactor(a.factor, list), emails: emails.results.filter((e) => e.account_id === a.id).map(({ account_id, ...e }) => e) })) }, 200);
  }
  if (path === "/invites" && request.method === "GET") return internalInvites(path, null, staff, env, deps);
  if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
  let input;
  try { const raw = await request.text(); if (raw.length > 100_000) throw Error(); input = JSON.parse(raw); } catch { return json({ error: "Invalid request" }, 400); }
  if (path === "/invite") return internalInvites(path, input, staff, env, deps);
  if (path === "/factors") {
    const list = Array.isArray(input?.factors) && input.factors.length <= 500 ? input.factors.map((f) => ({ name: clean(f?.name, 80), approves: [0, 1].includes(f?.approves) ? f.approves : null })).filter((f) => f.name) : null;
    if (!list) return json({ error: "Invalid factors" }, 400);
    await db.batch([db.prepare("DELETE FROM board_factors"), ...list.map((f) => db.prepare("INSERT OR REPLACE INTO board_factors(name,approves) VALUES(?,?)").bind(f.name, f.approves))]);
    return json({ ok: true }, 200);
  }
  if (path !== "/update") return json({ error: "Not found" }, 404);
  // {id or mc, status, onboarded, factor, emails: the full list that may sign in, others: emails kept but not approved}
  const status = input?.status, emails = Array.isArray(input?.emails) ? [...new Set(input.emails.map((e) => clean(e, 200).toLowerCase()))] : null, others = Array.isArray(input?.others) ? [...new Set(input.others.map((e) => clean(e, 200).toLowerCase()))].filter((e) => !emails?.includes(e)) : [];
  if (!["pending", "approved", "denied"].includes(status) || typeof input.onboarded !== "boolean" || !emails || emails.length + others.length > 40 || ![...emails, ...others].every(isEmail)) return json({ error: "Check the email addresses and try again." }, 400);
  if (status === "approved" && !emails.length) return json({ error: "Tick at least one email that can sign in." }, 400);
  let account = Number.isInteger(input.id) ? await db.prepare("SELECT * FROM board_accounts WHERE id=?").bind(input.id).first() : null;
  if (!account && isMc(mcOf(input.mc))) {
    const mc = mcOf(input.mc);
    if (await db.prepare("SELECT 1 AS x FROM board_accounts WHERE mc=?").bind(mc).first()) return json({ error: "That MC is already on the list." }, 409);
    const found = await lookupMc(db, mc, deps);
    await db.prepare("INSERT INTO board_accounts(mc,company,place,created,requested) VALUES(?,?,?,?,?)").bind(mc, found?.name || `MC ${mc}`, found?.place || "", iso, iso).run();
    account = await db.prepare("SELECT * FROM board_accounts WHERE mc=?").bind(mc).first();
  }
  if (!account) return json({ error: "That carrier is no longer on the list." }, 404);
  const before = new Set(account.status === "approved" ? (await db.prepare("SELECT email FROM board_emails WHERE account_id=? AND approved=1").bind(account.id).all()).results.map((e) => e.email) : []);
  const keep = [...emails, ...others], ok = status === "approved", factor = typeof input.factor === "string" ? clean(input.factor, 80) : account.factor;
  await db.batch([
    db.prepare("UPDATE board_accounts SET status=?,onboarded=?,factor=?,updated=?,updated_by=? WHERE id=?").bind(status, input.onboarded ? 1 : 0, factor, iso, staff, account.id),
    db.prepare(`DELETE FROM board_emails WHERE account_id=?${keep.length ? ` AND email NOT IN (${keep.map(() => "?").join(",")})` : ""}`).bind(account.id, ...keep),
    ...emails.map((e) => db.prepare("INSERT INTO board_emails(account_id,email,approved,added) VALUES(?,?,?,?) ON CONFLICT(account_id,email) DO UPDATE SET approved=excluded.approved").bind(account.id, e, ok ? 1 : 0, iso)),
    ...others.map((e) => db.prepare("INSERT INTO board_emails(account_id,email,approved,added) VALUES(?,?,0,?) ON CONFLICT(account_id,email) DO UPDATE SET approved=0").bind(account.id, e, iso)),
  ]);
  // Welcome the addresses that just got access. Denied carriers are not emailed.
  const fresh = ok ? emails.filter((e) => !before.has(e)) : [], failed = [], pay = await payFor(db, factor);
  await Promise.all(fresh.map(async (e) => { try { await deps.sendMail(env, mail(e, "You're approved for the SwiftLink load board", `<p>Hello,</p><p>${esc(account.company)} (MC ${esc(account.mc)}) can now see our available loads and send rates.</p>${button(BOARD_URL, "Open the load board")}<p>Sign in with this email address and we'll send you a code. There's no password.</p><p><b>Getting paid:</b> ${esc(pay.text)}</p>${input.onboarded ? "" : "<p>Before your first load we'll need you to finish carrier setup. You can look and send rates in the meantime.</p>"}<p>Questions? Reply to this email.</p>`, { replyTo: [{ emailAddress: { address: env.TO_ADDRESS || CONTACT } }] })); } catch (err) { console.error("Welcome email failed", err?.message || err); failed.push(e); } }));
  return json({ ok: true, welcomed: fresh.length - failed.length, failed }, 200);
}
export const pendingCount = async (db) => { await ensure(db); return (await db.prepare("SELECT count(*) AS n FROM board_accounts a WHERE a.status='pending' OR (a.status='approved' AND EXISTS(SELECT 1 FROM board_emails e WHERE e.account_id=a.id AND e.approved=0 AND e.added>COALESCE(a.updated,'')))").first()).n; };
/** Adds each bidder's current factoring company, and whether it approves us, to a list of bids. */
export async function withFactors(db, bids) { const list = await factors(db); return bids.map((b) => (b.factor ? { ...b, factor_ok: matchFactor(b.factor, list).approves } : b)); }
