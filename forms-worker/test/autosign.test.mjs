import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { PDFDocument } from "pdf-lib";
import { internalRoute, publicRoute } from "../src/ratecon.js";
import { publicAutoSign } from "../src/autosign.js";

const logo = readFileSync(new URL("../src/logo-white.png", import.meta.url)), SITE = "https://www.swiftlinkusa.com", KEY = "k".repeat(64);
function d1() {
  const db = new DatabaseSync(":memory:");
  const stmt = (sql, args = []) => ({ bind: (...a) => stmt(sql, a), first: async () => db.prepare(sql).get(...args) ?? null, all: async () => ({ results: db.prepare(sql).all(...args) }), run: async () => ({ meta: db.prepare(sql).run(...args) }) });
  return { raw: db, prepare: (sql) => stmt(sql), batch: async (list) => { db.exec("BEGIN"); try { const out = []; for (const s of list) out.push(await s.run()); db.exec("COMMIT"); return out; } catch (e) { db.exec("ROLLBACK"); throw e; } } };
}
function setup() {
  const sent = [], env = { RATECONS: d1(), RATECON_KEY: KEY, TO_ADDRESS: "info@swiftlinkusa.com" };
  let clock = Date.parse("2026-12-28T15:00:00Z");
  const deps = { logo, now: () => (clock += 1000), sendMail: async (_e, m) => sent.push(m), verifyHuman: async () => null };
  const staff = async (method, path, body) => { const res = await internalRoute(new Request("https://forms.swiftlinkusa.com/internal/ratecons" + path, { method, headers: { Authorization: "Bearer " + KEY, "X-Employee-Email": "preston@swiftlinkusa.com" }, ...(body ? { body: JSON.stringify(body) } : {}) }), env, deps); return { status: res.status, ...(await res.json().catch(() => ({}))) }; };
  const customer = async (token, action, fields) => { const f = new FormData(); for (const [k, v] of Object.entries(fields || {})) f.set(k, v); const res = await publicAutoSign(new Request(`https://forms.swiftlinkusa.com/auto-sign/${token}${action}`, { method: fields ? "POST" : "GET", ...(fields ? { body: f } : {}), headers: { Origin: SITE, "CF-Connecting-IP": "203.0.113.9" } }), env, deps, SITE); return { status: res.status, http: res, body: action === "/pdf" ? null : await res.json() }; };
  return { env, deps, sent, staff, customer, advance: (ms) => (clock += ms) };
}
const load = { load_no: "SLL2001", customer: "Acme Foods, Inc.", contact_name: "Mike Ray", email: "mike@acmefoods.com", pickup_zip: "48334", pickup_city: "Farmington Hills", pickup_state: "MI", pickup_date: "2026-12-29", delivery_zip: "30303", delivery_city: "Atlanta", delivery_state: "GA", delivery_date: "2026-12-31", rate: "2,100" };
const sign = { limit: "$2,500", name: "dana lee", email: "Dana@AcmeFoods.com", agree: "on" };
async function on(t, fields = {}) {
  const { item } = await t.staff("POST", "/autosign", { customer: load.customer, contact_name: "Dana Lee", email: "dana@acmefoods.com" });
  const token = item.link.split("#")[1], res = await t.customer(token, "/accept", { ...sign, ...fields });
  assert.equal(res.status, 200, JSON.stringify(res.body)); t.sent.length = 0;
  return { token, id: item.id };
}
const addresses = (list) => list.map((r) => r.emailAddress.address);

test("the customer sets the limit and signs; both sides get the signed agreement", async () => {
  const t = setup(), { item } = await t.staff("POST", "/autosign", { customer: load.customer, contact_name: "Dana Lee", email: "dana@acmefoods.com" });
  assert.match(item.link, /^https:\/\/www\.swiftlinkusa\.com\/auto-sign\/#[A-Za-z0-9_-]{32}$/);
  const token = item.link.split("#")[1];
  assert.equal((await t.staff("POST", `/autosign/${item.id}/send`, {})).status, 200);
  assert.deepEqual(addresses(t.sent[0].message.toRecipients), ["dana@acmefoods.com"]);
  assert.ok(t.sent[0].message.body.content.includes(item.link));
  t.sent.length = 0;
  const page = await t.customer(token, "");
  assert.equal(page.body.status, "open");
  assert.ok(page.body.terms.length && page.body.rate_terms.length);
  for (const hidden of ["id", "token", "created_by", "accepted_ip"]) assert.equal(page.body[hidden], undefined, hidden);
  for (const bad of [{ limit: "" }, { limit: "0" }, { limit: "-5" }, { limit: "2.5k" }, { limit: "1e5" }, { limit: "100,000.01" }, { name: "D" }, { email: "nope" }, { agree: "" }])
    assert.equal((await t.customer(token, "/accept", { ...sign, ...bad })).status, 422, JSON.stringify(bad));
  const ok = await t.customer(token, "/accept", sign);
  assert.equal(ok.body.limit, "$2,500.00");
  assert.equal(ok.body.signed.name, "Dana Lee");
  assert.equal(t.sent.length, 2);
  assert.deepEqual(addresses(t.sent[0].message.toRecipients), ["info@swiftlinkusa.com", "preston@swiftlinkusa.com"]);
  assert.deepEqual(addresses(t.sent[1].message.toRecipients), ["dana@acmefoods.com"]);
  const pdf = Buffer.from(t.sent[1].message.attachments[0].contentBytes, "base64");
  assert.equal((await PDFDocument.load(pdf)).getTitle(), "Acme Foods, Inc. - Auto-Sign Agreement");
  mkdirSync(new URL("./output/", import.meta.url), { recursive: true }); writeFileSync(new URL("./output/autosign.pdf", import.meta.url), pdf);
  assert.equal((await t.customer(token, "/pdf")).http.headers.get("Content-Type"), "application/pdf");
  assert.equal((await t.staff("GET", "/autosign")).items[0].limit_cents, 250000);
  assert.equal((await t.staff("POST", "/autosign", { customer: "ACME FOODS, INC.", email: "x@acmefoods.com" })).status, 409);
});

test("a rate agreement at the limit is signed on creation and the customer gets the signed copy", async () => {
  const t = setup(); const { token } = await on(t);
  // Exactly at the limit counts, and accessorials are part of the total. The customer name matches in any case.
  const made = await t.staff("POST", "", { ...load, customer: "acme foods, inc.", accessorials: [{ type: "Liftgate", amount: "400" }] });
  assert.equal(made.item.status, "confirmed");
  assert.equal(made.item.auto_signed, true);
  assert.equal(made.item.autosign, undefined);
  assert.deepEqual(made.auto, { limit_cents: 250000, held: [] });
  assert.equal(t.sent.length, 2);
  const [internal, copy] = t.sent.map((x) => x.message);
  assert.match(internal.subject, /auto-signed for/);
  assert.deepEqual(addresses(copy.toRecipients), ["dana@acmefoods.com"]);
  assert.deepEqual(addresses(copy.ccRecipients), ["mike@acmefoods.com"]);
  assert.equal(copy.attachments[0].name, "SLL2001 - Customer Rate Agreement.pdf");
  assert.match(copy.body.content, /signed automatically under your auto-sign agreement \(up to \$2,500\.00 per load\)/);
  assert.ok(copy.body.content.includes("/auto-sign/#" + token));
  assert.ok(!/Thank you for confirming/.test(copy.body.content));
  writeFileSync(new URL("./output/autosigned-ratecon.pdf", import.meta.url), Buffer.from(copy.attachments[0].contentBytes, "base64"));
  // The record never claims a click or an IP that didn't happen.
  const row = t.env.RATECONS.raw.prepare("SELECT * FROM ratecons").get();
  assert.equal(row.confirm_method, "auto"); assert.equal(row.confirmed_ip, null);
  assert.equal(JSON.parse(row.autosign).ip, "203.0.113.9");
  const view = await (await publicRoute(new Request("https://forms.swiftlinkusa.com/rate-confirmations/" + made.item.link.split("#")[1], { headers: { Origin: SITE } }), t.env, t.deps, SITE)).json();
  assert.equal(view.confirmed.auto, true);
  assert.match(view.terms.at(-1), /signed automatically/);
});

test("over the limit, other customers, and loads already signed wait for a person", async () => {
  const t = setup(); await on(t);
  const over = await t.staff("POST", "", { ...load, rate: "2,400", accessorials: [{ type: "Liftgate", amount: "100.01" }] });
  assert.equal(over.item.status, "open"); assert.deepEqual(over.auto.held, [{ load_no: "SLL2001", reason: "limit" }]);
  const other = await t.staff("POST", "", { ...load, load_no: "SLL2002", customer: "Other Co" });
  assert.equal(other.item.status, "open"); assert.equal(other.auto, null);
  assert.equal(t.sent.length, 0);
  const first = await t.staff("POST", "", { ...load, load_no: "SLL2003" });
  assert.equal(first.item.status, "confirmed");
  assert.deepEqual((await t.staff("POST", "", { ...load, load_no: "SLL2003", rate: "2,300" })).auto.held, [{ load_no: "SLL2003", reason: "signed" }]);
  await t.staff("POST", `/${first.item.id}/delete`, {});
  const again = await t.staff("POST", "", { ...load, load_no: "SLL2003", rate: "2,300" });
  assert.equal(again.item.status, "confirmed", "deleting the signed one lets the load be done again");
});

test("multi-load links sign what fits and leave the rest on the link", async () => {
  const t = setup(); await on(t);
  const made = await t.staff("POST", "", { ...load, loads: [{ ...load, load_no: "SLL1" }, { ...load, load_no: "SLL2", rate: "3,000" }, { ...load, load_no: "SLL3" }] });
  assert.deepEqual(made.items.map((x) => x.status), ["confirmed", "open", "confirmed"]);
  assert.equal(t.sent.length, 2); assert.equal(t.sent[1].message.attachments.length, 2);
  const f = new FormData(); for (const [k, v] of Object.entries({ name: "Dana Lee", email: "dana@acmefoods.com", agree: "on" })) f.set(k, v);
  const res = await publicRoute(new Request(`https://forms.swiftlinkusa.com/rate-confirmations/${made.link.split("#")[1]}/confirm`, { method: "POST", body: f }), t.env, t.deps, SITE);
  assert.equal(res.status, 200);
  assert.equal(t.sent.length, 4); assert.equal(t.sent[3].message.attachments.length, 1);
  assert.match(t.sent[3].message.body.content, /Thank you for confirming/);
});

test("revisions within the limit are signed, list what changed and replace the original; over it they wait", async () => {
  const t = setup(); await on(t);
  const a = (await t.staff("POST", "", load)).item; t.sent.length = 0;
  const rev = await t.staff("POST", `/${a.id}/revise`, { ...load, rate: "2,200" });
  assert.equal(rev.item.status, "confirmed");
  assert.equal(t.env.RATECONS.raw.prepare("SELECT superseded_by FROM ratecons WHERE id=?").get(a.id).superseded_by, rev.item.id);
  assert.match(t.sent[1].message.body.content, /What changed:\r\n- Line haul \$2,100\.00 → \$2,200\.00/);
  const big = await t.staff("POST", `/${rev.item.id}/revise`, { ...load, rate: "2,900" });
  assert.equal(big.item.status, "open");
});

test("the customer changes the limit or turns it off; each signature stays on file", async () => {
  const t = setup(); const { token } = await on(t), made = (await t.staff("POST", "", load)).item; t.sent.length = 0;
  assert.equal((await t.customer(token, "/accept", { ...sign, limit: "1,500" })).body.limit, "$1,500.00");
  assert.match(t.sent[1].message.body.content, /it was \$2,500\.00/);
  assert.equal((await t.staff("POST", "", { ...load, load_no: "SLL9" })).item.status, "open");
  const pdf = t.env.RATECONS.raw.prepare("SELECT autosign FROM ratecons WHERE id=?").get(made.id);
  assert.equal(JSON.parse(pdf.autosign).limit_cents, 250000);
  assert.equal((await t.customer(token, "/off", {})).body.status, "off");
  assert.equal((await t.customer(token, "/off", {})).status, 409);
  assert.equal((await t.staff("POST", "", { ...load, load_no: "SLL10", rate: "100" })).auto, null);
  assert.equal((await t.customer(token, "/accept", sign)).status, 200);
  assert.deepEqual(t.env.RATECONS.raw.prepare("SELECT status, limit_cents FROM ratecon_autosign ORDER BY rowid").all().map((x) => ({ ...x })), [{ status: "replaced", limit_cents: 250000 }, { status: "off", limit_cents: 150000 }, { status: "active", limit_cents: 250000 }]);
});

test("staff can turn it off, removing a customer ends it, and old links can't bring it back", async () => {
  const t = setup(); let { token, id } = await on(t);
  assert.equal((await t.staff("POST", `/autosign/${id}/off`, {})).item.status, "off");
  assert.match(t.sent[1].message.body.content, /reply to this email/);
  assert.equal((await t.customer(token, "/accept", sign)).status, 409);
  ({ token } = await on(t));
  await t.staff("POST", "/customers/remove", { name: load.customer });
  assert.equal((await t.customer(token, "/accept", sign)).status, 409);
  assert.equal((await t.staff("POST", "", load)).item.status, "open");
});

test("a limit lowered or turned off mid-creation signs nothing; changed terms and expired links stop too", async () => {
  const t = setup(); const { token } = await on(t), db = t.env.RATECONS, batch = db.batch;
  db.batch = async (list) => { if (db.trip) { db.trip = false; db.raw.exec("UPDATE ratecon_autosign SET status='off'"); } return batch(list); };
  const prepare = db.prepare; db.prepare = (sql) => { if (/confirm_method='auto'/.test(sql)) db.trip = true; return prepare(sql); };
  const made = await t.staff("POST", "", load);
  assert.equal(made.item.status, "open"); assert.equal(made.auto.held[0].reason, "off"); assert.equal(t.sent.length, 0);
  db.raw.exec("UPDATE ratecon_autosign SET status='active', rate_terms_version='2020-01-01'");
  assert.equal((await t.staff("POST", "", { ...load, load_no: "SLL7" })).auto.held[0].reason, "terms");
  assert.equal((await t.customer(token, "")).body.needs_new_terms, true);
  const u = setup(), offer = (await u.staff("POST", "/autosign", { customer: "Acme", email: "a@acme.com" })).item;
  u.advance(31 * 86_400_000);
  assert.equal((await u.customer(offer.link.split("#")[1], "/accept", sign)).status, 409);
});

test("the rate link email can carry the auto-sign offer; a failed email never undoes the signature", async () => {
  const t = setup(), made = (await t.staff("POST", "", load)).item;
  assert.equal((await t.staff("POST", `/${made.id}/send`, {})).autosign, false);
  assert.ok(!t.sent[0].message.body.content.includes("/auto-sign/"));
  assert.equal((await t.staff("POST", `/${made.id}/send`, { autosign: true })).autosign, true);
  const html = t.sent[1].message.body.content;
  assert.ok(html.includes("/rate-confirmation/#") && html.includes("/auto-sign/#"));
  writeFileSync(new URL("./output/invite.html", import.meta.url), html);
  const token = html.match(/auto-sign\/#([\w-]{32})/)[1];
  assert.equal((await t.customer(token, "/accept", sign)).status, 200);
  t.deps.sendMail = async () => { throw Error("Graph down"); };
  const next = await t.staff("POST", "", { ...load, load_no: "SLL2009" });
  assert.equal(next.item.status, "confirmed"); assert.match(next.item.email_error, /Graph down/);
});
