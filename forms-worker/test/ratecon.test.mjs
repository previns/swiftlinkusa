import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { PDFDocument } from "pdf-lib";
import { parseNew, postal, internalRoute, publicRoute, isToken, TERMS_VERSION, inviteEmail, confirmationMessages, buildPdf } from "../src/ratecon.js";

const logo = readFileSync(new URL("../src/logo-white.png", import.meta.url));
const SITE = "https://www.swiftlinkusa.com";

// node:sqlite behind the small slice of the D1 API the worker uses.
function d1() {
  const db = new DatabaseSync(":memory:");
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    first: async () => db.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...args) }),
    run: async () => ({ meta: db.prepare(sql).run(...args) }),
  });
  return { raw: db, prepare: (sql) => stmt(sql), batch: async (list) => { db.exec("BEGIN"); try { const out = []; for (const s of list) out.push(await s.run()); db.exec("COMMIT"); return out; } catch (e) { db.exec("ROLLBACK"); throw e; } } };
}

function setup() {
  const sent = [];
  let clock = Date.parse("2026-10-27T15:00:00Z");
  const env = { RATECONS: d1(), RATECON_KEY: "k".repeat(64), TO_ADDRESS: "info@swiftlinkusa.com" };
  const deps = { logo, now: () => clock, sendMail: async (_env, msg) => sent.push(msg), verifyHuman: async () => null };
  return { env, deps, sent, advance: (ms) => (clock += ms) };
}
const staff = (method, path, body, key = "k".repeat(64)) => new Request("https://forms.swiftlinkusa.com/internal/ratecons" + path, {
  method, headers: { Authorization: "Bearer " + key, "X-Employee-Email": "previn@swiftlinkusa.com", "Content-Type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}),
});
const sample = { load_no: "sll1005", po: "PO-778", customer: "Acme Foods, Inc.", contact_name: "Dana Lee", email: "Dana@AcmeFoods.com", pickup_zip: "48334", pickup_city: "Farmington Hills", pickup_state: "MI", pickup_date: "2026-10-28", delivery_zip: "30303", delivery_city: "Atlanta", delivery_state: "GA", delivery_date: "2026-10-30", rate: "2,100", equipment: "Dry Van", notes: "Liftgate at delivery" };
const confirm = (token, fields) => { const f = new FormData(); for (const [k, v] of Object.entries(fields)) f.set(k, v); return new Request(`https://forms.swiftlinkusa.com/rate-confirmations/${token}/confirm`, { method: "POST", body: f, headers: { Origin: SITE, "CF-Connecting-IP": "203.0.113.9", "User-Agent": "Test" } }); };
const view = (token) => new Request(`https://forms.swiftlinkusa.com/rate-confirmations/${token}`, { headers: { Origin: SITE } });

test("validates new confirmations", () => {
  const { data } = parseNew(sample);
  assert.equal(data.load_no, "SLL1005");
  assert.equal(data.rate_cents, 210000);
  assert.equal(data.email, "dana@acmefoods.com");
  for (const bad of [{ load_no: "SLL 1005!" }, { email: "nope" }, { pickup_zip: "4833" }, { rate: "0" }, { rate: "abc" }, { delivery_date: "2026-10-01" }, { equipment: "Spaceship" }, { customer: " " }])
    assert.ok(parseNew({ ...sample, ...bad }).errors, JSON.stringify(bad));
});

test("internal API needs the key and a SwiftLink employee", async () => {
  const { env, deps } = setup();
  assert.equal((await internalRoute(staff("GET", "", null, "wrong"), env, deps)).status, 403);
  const noEmployee = new Request("https://forms.swiftlinkusa.com/internal/ratecons", { headers: { Authorization: "Bearer " + env.RATECON_KEY, "X-Employee-Email": "x@evil.com" } });
  assert.equal((await internalRoute(noEmployee, env, deps)).status, 403);
  assert.equal((await internalRoute(staff("GET", "", null), { ...env, RATECON_KEY: "" }, deps)).status, 403);
});

test("create, view, confirm once, email the signed PDF", async () => {
  const { env, deps, sent } = setup();
  const created = await (await internalRoute(staff("POST", "", sample), env, deps)).json();
  const item = created.item;
  assert.match(item.link, /^https:\/\/www\.swiftlinkusa\.com\/rate-confirmation\/#[A-Za-z0-9_-]{32}$/);
  const token = item.link.split("#")[1];
  assert.ok(isToken(token));
  assert.equal(item.token, undefined);

  const page = await publicRoute(view(token), env, deps, SITE);
  assert.equal(page.headers.get("Access-Control-Allow-Origin"), SITE);
  const pub = await page.json();
  assert.equal(pub.rate, "$2,100.00");
  assert.equal(pub.pickup.place, "Farmington Hills, MI 48334");
  for (const hidden of ["id", "token", "created_by", "email", "confirmed_ip"]) assert.equal(pub[hidden], undefined, hidden);
  assert.ok(env.RATECONS.raw.prepare("SELECT viewed_at FROM ratecons").get().viewed_at);

  assert.equal((await publicRoute(confirm(token, { name: "Dana Lee" }), env, deps, SITE)).status, 422);
  assert.equal((await publicRoute(confirm(token, { agree: "on" }), env, deps, SITE)).status, 422);
  assert.equal((await publicRoute(confirm(token, { name: "Dana Lee", email: "", agree: "on" }), env, deps, SITE)).status, 422);
  const ok = await publicRoute(confirm(token, { name: "Dana Lee", email: "Dana.Lee@AcmeFoods.com", agree: "on" }), env, deps, SITE);
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).status, "confirmed");
  assert.equal((await publicRoute(confirm(token, { name: "Someone Else", email: "x@acmefoods.com", agree: "on" }), env, deps, SITE)).status, 409);

  const row = env.RATECONS.raw.prepare("SELECT * FROM ratecons").get();
  assert.equal(row.confirmed_name, "Dana Lee");
  assert.equal(row.confirmed_ip, "203.0.113.9");
  assert.equal(row.confirmed_email, "dana.lee@acmefoods.com");
  assert.equal(row.terms_version, TERMS_VERSION);

  assert.equal(sent.length, 2);
  const [internal, customer] = sent;
  assert.equal(internal.message.attachments[0].name, "SLL1005 - Customer Rate Agreement.pdf");
  assert.deepEqual(internal.message.toRecipients.map((r) => r.emailAddress.address), ["info@swiftlinkusa.com", "previn@swiftlinkusa.com"]);
  assert.ok(internal.message.body.content.includes("Accepted by: Dana Lee (dana.lee@acmefoods.com)   Link sent to: dana@acmefoods.com"));
  assert.deepEqual(customer.message.toRecipients.map((r) => r.emailAddress.address), ["dana.lee@acmefoods.com"]);
  assert.deepEqual(customer.message.ccRecipients.map((r) => r.emailAddress.address), ["dana@acmefoods.com"]);

  const pdf = Buffer.from(internal.message.attachments[0].contentBytes, "base64");
  const doc = await PDFDocument.load(pdf);
  assert.equal(doc.getTitle(), "SLL1005 - Customer Rate Agreement");
  mkdirSync(new URL("./output/", import.meta.url), { recursive: true });
  writeFileSync(new URL("./output/ratecon.pdf", import.meta.url), pdf);

  const download = await publicRoute(new Request(`https://forms.swiftlinkusa.com/rate-confirmations/${token}/pdf`, { headers: { Origin: SITE } }), env, deps, SITE);
  assert.equal(download.headers.get("Content-Type"), "application/pdf");
  const list = await (await internalRoute(staff("GET", "", null), env, deps)).json();
  assert.equal(list.items[0].status, "confirmed");
  assert.equal((await internalRoute(staff("GET", `/${list.items[0].id}/pdf`, null), env, deps)).headers.get("Content-Type"), "application/pdf");
});

test("expired, cancelled and replaced links cannot be confirmed; email failure is recorded", async () => {
  const { env, deps, advance } = setup();
  const first = (await (await internalRoute(staff("POST", "", sample), env, deps)).json()).item;
  const second = (await (await internalRoute(staff("POST", "", sample), env, deps)).json()).item;
  const t1 = first.link.split("#")[1], t2 = second.link.split("#")[1];
  assert.equal((await (await publicRoute(view(t1), env, deps, SITE)).json()).status, "void");
  assert.equal((await publicRoute(confirm(t1, { name: "Dana Lee", email: "dana@acmefoods.com", agree: "on" }), env, deps, SITE)).status, 409);

  assert.equal((await internalRoute(staff("POST", `/${second.id}/void`, {}), env, deps)).status, 200);
  assert.equal((await publicRoute(confirm(t2, { name: "Dana Lee", email: "dana@acmefoods.com", agree: "on" }), env, deps, SITE)).status, 409);

  const third = (await (await internalRoute(staff("POST", "", { ...sample, load_no: "SLL1006" }), env, deps)).json()).item;
  advance(31 * 86_400_000);
  const t3 = third.link.split("#")[1];
  assert.equal((await (await publicRoute(view(t3), env, deps, SITE)).json()).status, "expired");
  assert.equal((await publicRoute(confirm(t3, { name: "Dana Lee", email: "dana@acmefoods.com", agree: "on" }), env, deps, SITE)).status, 409);

  const older = (await (await internalRoute(staff("POST", "", { ...sample, load_no: "SLL1008" }), env, deps)).json()).item;
  assert.equal((await publicRoute(confirm(older.link.split("#")[1], { name: "Dana Lee", title: "Old page", agree: "on" }), env, deps, SITE)).status, 200);
  const fourth = (await (await internalRoute(staff("POST", "", { ...sample, load_no: "SLL1007" }), env, deps)).json()).item;
  const failing = { ...deps, sendMail: async () => { throw new Error("Graph down"); } };
  assert.equal((await publicRoute(confirm(fourth.link.split("#")[1], { name: "Dana Lee", email: "dana@acmefoods.com", agree: "on" }), env, failing, SITE)).status, 200);
  assert.match(env.RATECONS.raw.prepare("SELECT email_error FROM ratecons WHERE load_no='SLL1007'").get().email_error, /Graph down/);

  assert.equal((await publicRoute(view("not-a-token"), env, deps, SITE)).status, 404);
  assert.equal((await publicRoute(view("A".repeat(32)), env, deps, SITE)).status, 404);
});

test("saves customers and prefills the last signer for their next link", async () => {
  const { env, deps } = setup();
  const first = (await (await internalRoute(staff("POST", "", sample), env, deps)).json()).item;
  let customers = (await (await internalRoute(staff("GET", "/customers", null), env, deps)).json()).customers;
  assert.equal(customers.length, 1);
  assert.equal(customers[0].email, "dana@acmefoods.com");
  assert.equal(customers[0].contact_name, "Dana Lee");
  const t1 = first.link.split("#")[1];
  assert.equal((await (await publicRoute(view(t1), env, deps, SITE)).json()).returning, null);
  assert.equal((await publicRoute(confirm(t1, { name: "Dana Lee", email: "dana.lee@acmefoods.com", agree: "on" }), env, deps, SITE)).status, 200);

  const second = (await (await internalRoute(staff("POST", "", { ...sample, load_no: "SLL2000", customer: "ACME FOODS, INC." }), env, deps)).json()).item;
  const t2 = second.link.split("#")[1];
  assert.deepEqual((await (await publicRoute(view(t2), env, deps, SITE)).json()).returning, { name: "Dana Lee", email: "dana.lee@acmefoods.com" });
  customers = (await (await internalRoute(staff("GET", "/customers", null), env, deps)).json()).customers;
  assert.equal(customers.length, 1);
  assert.equal(customers[0].loads, 2);
  assert.equal((await publicRoute(confirm(t2, { name: "Dana Lee", email: "dana.lee@acmefoods.com", agree: "on", method: "returning" }), env, deps, SITE)).status, 200);
  assert.equal(env.RATECONS.raw.prepare("SELECT confirm_method FROM ratecons WHERE load_no=?").get("SLL2000").confirm_method, "returning");
  assert.equal(env.RATECONS.raw.prepare("SELECT confirm_method FROM ratecons WHERE load_no=?").get("SLL1005").confirm_method, "typed");

  const other = (await (await internalRoute(staff("POST", "", { ...sample, load_no: "SLL3000", customer: "Other Co", email: "ops@other.co" }), env, deps)).json()).item;
  assert.equal((await (await publicRoute(view(other.link.split("#")[1]), env, deps, SITE)).json()).returning, null);

  assert.equal((await internalRoute(staff("POST", "/customers/remove", { name: "acme foods, inc." }), env, deps)).status, 200);
  customers = (await (await internalRoute(staff("GET", "/customers", null), env, deps)).json()).customers;
  assert.deepEqual(customers.map((c) => c.name), ["Other Co"]);
  await internalRoute(staff("POST", "", { ...sample, load_no: "SLL4000" }), env, deps);
  customers = (await (await internalRoute(staff("GET", "/customers", null), env, deps)).json()).customers;
  assert.equal(customers.length, 2);
});

test("capitalizes typed names and keeps the customer copy short", async () => {
  const { env, deps, sent } = setup();
  const item = (await (await internalRoute(staff("POST", "", { ...sample, contact_name: "dana LEE" }), env, deps)).json()).item;
  assert.equal(item.contact_name, "Dana Lee");
  assert.equal((await publicRoute(confirm(item.link.split("#")[1], { name: "mary o'neil", email: "mary@acmefoods.com", agree: "on" }), env, deps, SITE)).status, 200);
  assert.equal(env.RATECONS.raw.prepare("SELECT confirmed_name FROM ratecons").get().confirmed_name, "Mary O'Neil");
  assert.match(sent[1].message.body.content, /^Hello Mary O'Neil,/);
  assert.ok(!sent[1].message.body.content.includes("looks wrong"));
});

test("deletes old confirmations and edits saved customers", async () => {
  const { env, deps } = setup();
  const item = (await (await internalRoute(staff("POST", "", sample), env, deps)).json()).item;
  const token = item.link.split("#")[1];
  assert.equal((await internalRoute(staff("POST", `/${item.id}/delete`, {}), env, deps)).status, 200);
  assert.equal((await (await internalRoute(staff("GET", "", null), env, deps)).json()).items.length, 0);
  assert.equal((await publicRoute(view(token), env, deps, SITE)).status, 404);
  assert.equal(env.RATECONS.raw.prepare("SELECT status FROM ratecons").get().status, "deleted");
  assert.equal((await internalRoute(staff("POST", "/customers/update", { name: "acme foods, inc.", contact_name: "pat smith", email: "Pat@AcmeFoods.com" }), env, deps)).status, 200);
  const c = (await (await internalRoute(staff("GET", "/customers", null), env, deps)).json()).customers[0];
  assert.deepEqual([c.contact_name, c.email], ["Pat Smith", "pat@acmefoods.com"]);
  assert.equal((await internalRoute(staff("POST", "/customers/update", { name: "Acme Foods, Inc.", email: "nope" }), env, deps)).status, 422);
});

test("removing a customer forgets their signer; deleted links never come back as customers", async () => {
  const { env, deps } = setup();
  const a = (await (await internalRoute(staff("POST", "", sample), env, deps)).json()).item;
  await publicRoute(confirm(a.link.split("#")[1], { name: "Previn", email: "previn@swiftlinkusa.com", agree: "on" }), env, deps, SITE);
  await internalRoute(staff("POST", "/customers/remove", { name: "Acme Foods, Inc." }), env, deps);
  const b = (await (await internalRoute(staff("POST", "", { ...sample, load_no: "SLL9" }), env, deps)).json()).item;
  assert.equal((await (await publicRoute(view(b.link.split("#")[1]), env, deps, SITE)).json()).returning, null);
  const { env: env2, deps: deps2 } = setup();
  const c = (await (await internalRoute(staff("POST", "", { ...sample, customer: "Test Co" }), env2, deps2)).json()).item;
  await internalRoute(staff("POST", `/${c.id}/delete`, {}), env2, deps2);
  env2.RATECONS.raw.exec("DELETE FROM ratecon_customers");
  const { ensureSchema } = await import("../src/ratecon.js");
  const fresh = { ...env2.RATECONS };
  await ensureSchema(fresh);
  assert.equal(env2.RATECONS.raw.prepare("SELECT COUNT(*) AS n FROM ratecon_customers").get().n, 0);
});

test("invitation email has a button, a hyperlink and a copy-paste link, and can be sent", async () => {
  const { env, deps, sent } = setup();
  const item = (await (await internalRoute(staff("POST", "", { ...sample, customer: "Acme <Foods>", notes: "" }), env, deps)).json()).item;
  const mail = await (await internalRoute(staff("GET", `/${item.id}/email`, null), env, deps)).json();
  const link = item.link;
  assert.equal(mail.subject, "Rate confirmation – Load SLL1005");
  assert.equal(mail.to, "dana@acmefoods.com");
  assert.ok(mail.html.includes(`href="${link}"`), "button/hyperlink");
  assert.ok(mail.html.includes(">Review &amp; confirm rate</a>"), "button text");
  assert.ok(mail.html.includes(">Open the rate confirmation for load SLL1005</a>"), "hyperlink text");
  assert.ok(mail.html.includes(`monospace;font-size:12px;color:#1b2a4a;word-break:break-all">${link}</span>`), "copy-paste link");
  assert.ok(mail.html.includes("Hi Dana,"));
  assert.ok(!mail.html.includes("<Foods>"));
  assert.ok(mail.text.includes(link));
  const res = await internalRoute(staff("POST", `/${item.id}/send`, {}), env, deps);
  assert.equal(res.status, 200);
  const m = sent.at(-1).message;
  assert.equal(m.body.contentType, "HTML");
  assert.deepEqual([m.toRecipients[0].emailAddress.address, m.ccRecipients[0].emailAddress.address, m.replyTo[0].emailAddress.address], ["dana@acmefoods.com", "previn@swiftlinkusa.com", "previn@swiftlinkusa.com"]);
  const row = (await (await internalRoute(staff("GET", "", null), env, deps)).json()).items[0];
  assert.ok(row.sent_at); assert.equal(row.sent_by, "previn@swiftlinkusa.com");
  await publicRoute(confirm(link.split("#")[1], { name: "Dana Lee", email: "dana@acmefoods.com", agree: "on" }), env, deps, SITE);
  assert.equal((await internalRoute(staff("POST", `/${item.id}/send`, {}), env, deps)).status, 409);
  require_html: { const fsx = await import("node:fs"); fsx.mkdirSync(new URL("./output/", import.meta.url), { recursive: true }); fsx.writeFileSync(new URL("./output/invite.html", import.meta.url), mail.html); }
});

test("multi-load links: one link, approve all at once, one PDF per load", async () => {
  const { env, deps, sent } = setup();
  const shared = { customer: "Acme Foods, Inc.", contact_name: "Dana Lee", email: "dana@acmefoods.com" };
  const leg = (load_no, rate) => ({ load_no, pickup_zip: "48334", pickup_city: "Farmington", pickup_state: "MI", pickup_date: "2026-10-28", delivery_zip: "30303", delivery_city: "Atlanta", delivery_state: "GA", delivery_date: "2026-10-30", rate });
  assert.equal((await internalRoute(staff("POST", "", { ...shared, loads: [leg("SLL1", "100"), leg("sll1", "200")] }), env, deps)).status, 422);
  const bad = await (await internalRoute(staff("POST", "", { ...shared, loads: [leg("SLL1", "100"), { ...leg("SLL2", "200"), pickup_zip: "1" }] }), env, deps)).json();
  assert.match(bad.error, /^Load 2: /);
  const made = await (await internalRoute(staff("POST", "", { ...shared, loads: [leg("SLL2001", "2,100"), leg("SLL2002", "1500"), leg("SLL2003", "900")] }), env, deps)).json();
  assert.equal(made.items.length, 3);
  assert.ok(made.items.every((i) => i.link === made.link && i.batch_size === 3));
  const token = made.link.split("#")[1];
  const mail = await (await internalRoute(staff("GET", `/${made.items[1].id}/email`, null), env, deps)).json();
  assert.ok(mail.subject.includes("3 loads (SLL2001, SLL2002, SLL2003)"));
  assert.ok(mail.html.includes("Review &amp; confirm 3 loads") && mail.html.includes("$4,500.00"));
  assert.equal((await internalRoute(staff("POST", `/${made.items[2].id}/void`, {}), env, deps)).status, 200);
  const page = await (await publicRoute(view(token), env, deps, SITE)).json();
  assert.equal(page.multi, true);
  assert.deepEqual(page.loads.map((l) => l.load_no), ["SLL2001", "SLL2002"]);
  assert.equal(page.total, "$3,600.00");
  const before = sent.length;
  const ok = await publicRoute(confirm(token, { name: "dana lee", email: "dana@acmefoods.com", agree: "on" }), env, deps, SITE);
  assert.equal(ok.status, 200);
  const after = await ok.json();
  assert.equal(after.status, "confirmed");
  assert.ok(after.loads.every((l) => l.status === "confirmed"));
  const msgs = sent.slice(before);
  assert.equal(msgs.length, 2);
  assert.deepEqual(msgs[0].message.attachments.map((a) => a.name), ["SLL2001 - Customer Rate Agreement.pdf", "SLL2002 - Customer Rate Agreement.pdf"]);
  assert.match(msgs[0].message.subject, /^2 loads - Customer Rate Agreements - confirmed by Acme Foods, Inc.$/);
  assert.equal(msgs[1].message.attachments.length, 2);
  assert.equal(env.RATECONS.raw.prepare("SELECT status FROM ratecons WHERE load_no='SLL2003'").get().status, "void");
  assert.equal((await publicRoute(confirm(token, { name: "Dana Lee", email: "dana@acmefoods.com", agree: "on" }), env, deps, SITE)).status, 409);
  const one = await publicRoute(new Request(`https://forms.swiftlinkusa.com/rate-confirmations/${token}/pdf?load=${made.items[0].id}`, { headers: { Origin: SITE } }), env, deps, SITE);
  assert.match(one.headers.get("Content-Disposition"), /SLL2001 - Customer Rate Agreement.pdf/);
  const all = await publicRoute(new Request(`https://forms.swiftlinkusa.com/rate-confirmations/${token}/pdf`, { headers: { Origin: SITE } }), env, deps, SITE);
  assert.match(all.headers.get("Content-Disposition"), /SLL2001, SLL2002 - Customer Rate Agreements.pdf/);
  const combined = await PDFDocument.load(Buffer.from(await all.arrayBuffer()));
  assert.equal(combined.getPageCount(), 2);
  const list = (await (await internalRoute(staff("GET", "", null), env, deps)).json()).items.filter((i) => i.load_no.startsWith("SLL200"));
  assert.ok(list.every((i) => i.batch_size === 3 && i.link === made.link));
});

test("several contacts: pick who gets the link, everyone gets the invite and the confirmed copy", async () => {
  const { env, deps, sent } = setup();
  const body = { ...sample, cc: [{ name: "mike ross", email: "Mike@AcmeFoods.com" }, { name: "", email: "ap@acmefoods.com" }, { name: "Dup", email: "dana@acmefoods.com" }] };
  assert.equal((await internalRoute(staff("POST", "", { ...sample, cc: [{ name: "Bad", email: "nope" }] }), env, deps)).status, 422);
  const item = (await (await internalRoute(staff("POST", "", body), env, deps)).json()).item;
  assert.deepEqual(item.recipients.map((c) => c.email), ["dana@acmefoods.com", "mike@acmefoods.com", "ap@acmefoods.com"]);
  assert.equal(item.recipients[1].name, "Mike Ross");
  const mail = await (await internalRoute(staff("GET", `/${item.id}/email`, null), env, deps)).json();
  assert.equal(mail.to, "dana@acmefoods.com,mike@acmefoods.com,ap@acmefoods.com");
  assert.ok(mail.html.includes("Hello,"), "no single first name with three people");
  await internalRoute(staff("POST", `/${item.id}/send`, {}), env, deps);
  assert.deepEqual(sent.at(-1).message.toRecipients.map((r) => r.emailAddress.address), ["dana@acmefoods.com", "mike@acmefoods.com", "ap@acmefoods.com"]);
  // Saved customer keeps all three, picked; next link to just Mike leaves the others saved but unpicked.
  let cust = (await (await internalRoute(staff("GET", "/customers", null), env, deps)).json()).customers[0];
  assert.deepEqual(cust.contacts.map((c) => [c.email, c.on]), [["dana@acmefoods.com", true], ["mike@acmefoods.com", true], ["ap@acmefoods.com", true]]);
  await internalRoute(staff("POST", "", { ...sample, load_no: "SLL2000", contact_name: "Mike Ross", email: "mike@acmefoods.com" }), env, deps);
  cust = (await (await internalRoute(staff("GET", "/customers", null), env, deps)).json()).customers[0];
  assert.deepEqual(cust.contacts.map((c) => [c.email, c.on]), [["dana@acmefoods.com", false], ["mike@acmefoods.com", true], ["ap@acmefoods.com", false]]);
  assert.equal(cust.email, "mike@acmefoods.com");
  // Editing the list: the first picked becomes the main contact; an empty list is refused.
  const upd = await (await internalRoute(staff("POST", "/customers/update", { name: cust.name, contacts: [{ name: "AP", email: "ap@acmefoods.com", on: false }, { name: "Dana Lee", email: "dana@acmefoods.com" }] }), env, deps)).json();
  assert.equal(upd.email, "dana@acmefoods.com"); assert.equal(upd.contacts.length, 2);
  assert.equal((await internalRoute(staff("POST", "/customers/update", { name: cust.name, contacts: [] }), env, deps)).status, 422);
  // Confirmed by Mike: his copy goes to him, the other people on the link are copied.
  sent.length = 0;
  await publicRoute(confirm(item.link.split("#")[1], { name: "Mike Ross", email: "mike@acmefoods.com", agree: "on" }), env, deps, SITE);
  const copy = sent.find((m) => m.message.subject.startsWith("Load"));
  assert.deepEqual(copy.message.toRecipients.map((r) => r.emailAddress.address), ["mike@acmefoods.com"]);
  assert.deepEqual(copy.message.ccRecipients.map((r) => r.emailAddress.address), ["dana@acmefoods.com", "ap@acmefoods.com"]);
  assert.ok(sent.find((m) => m.message.subject.includes("confirmed by")).message.body.content.includes("Link sent to: dana@acmefoods.com, mike@acmefoods.com, ap@acmefoods.com"));
});

test("accessorials validate against the list; Other needs a description", () => {
  const extras = (accessorials) => parseNew({ ...sample, accessorials });
  assert.equal(parseNew(sample).data.accessorials, null);
  assert.equal(extras([]).data.accessorials, null);
  assert.deepEqual(JSON.parse(extras([{ type: "Detention", amount: "$1,150.50" }, { type: "Other", description: "Pier fee", amount: "75" }]).data.accessorials), [{ label: "Detention", cents: 115050 }, { label: "Pier fee", cents: 7500 }]);
  for (const bad of [[{ type: "Spaceship", amount: "10" }], [{ type: "Other", amount: "10" }], [{ type: "Lumper", amount: "0" }], [{ type: "Lumper", amount: "-5" }], [{ type: "Lumper", amount: "abc" }], [{ type: "Lumper" }], "Lumper", Array(11).fill({ type: "Lumper", amount: "1" })])
    assert.ok(extras(bad).errors, JSON.stringify(bad));
});

test("an accessorial shows the customer the breakdown, and is on the total, PDF and emails", async () => {
  const { env, deps, sent } = setup();
  const created = (await (await internalRoute(staff("POST", "", { ...sample, accessorials: [{ type: "Detention", amount: "150" }, { type: "Lumper", amount: "75.50" }] }), env, deps)).json()).item;
  assert.equal(created.rate, "$2,325.50");
  assert.equal(created.total_cents, 232550);
  assert.equal(created.rate_cents, 210000);
  assert.deepEqual(created.accessorials, [{ label: "Detention", cents: 15000 }, { label: "Lumper", cents: 7550 }]);
  const token = created.link.split("#")[1];
  const page = await (await publicRoute(view(token), env, deps, SITE)).json();
  assert.equal(page.rate, "$2,325.50");
  assert.equal(page.base_rate, "$2,100.00");
  assert.deepEqual(page.accessorials, [{ label: "Detention", amount: "$150.00" }, { label: "Lumper", amount: "$75.50" }]);
  const mail = inviteEmail({ ...created, token, accessorials: JSON.stringify(created.accessorials), cc: null });
  for (const part of ["Line haul", "$2,100.00", "Detention", "$150.00", "Lumper", "$75.50", "Total all-in", "$2,325.50"]) { assert.ok(mail.html.includes(part), part); assert.ok(mail.text.includes(part), part); }
  const res = await publicRoute(confirm(token, { name: "Dana Lee", email: "dana@acmefoods.com", agree: "on" }), env, deps, SITE);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).rate, "$2,325.50");
  assert.match(sent[0].message.body.content, /Line haul: \$2,100\.00/);
  for (const m of sent) { assert.match(m.message.body.content, /Detention/); assert.match(m.message.body.content, /\$2,325\.50/); }
  const row = await env.RATECONS.prepare("SELECT * FROM ratecons").first();
  const pdf = await PDFDocument.load(await buildPdf(row, logo));
  assert.equal(pdf.getPageCount(), 1);
  mkdirSync(new URL("./output/", import.meta.url), { recursive: true });
  writeFileSync(new URL("./output/agreement-accessorials.pdf", import.meta.url), await buildPdf(row, logo));
});

test("no accessorials: the customer, PDF and emails stay the standard agreement", async () => {
  const { env, deps, sent } = setup();
  const created = (await (await internalRoute(staff("POST", "", sample), env, deps)).json()).item;
  assert.equal(created.rate, "$2,100.00");
  assert.deepEqual(created.accessorials, []);
  const token = created.link.split("#")[1];
  const page = await (await publicRoute(view(token), env, deps, SITE)).json();
  assert.equal(page.rate, "$2,100.00");
  assert.deepEqual(page.accessorials, []);
  const row = await env.RATECONS.prepare("SELECT * FROM ratecons").first();
  assert.equal(row.accessorials, null);
  const mail = inviteEmail(row);
  assert.ok(!mail.text.includes("Total"));
  assert.ok(!mail.text.includes("Line haul"));
  assert.match(mail.text, /Rate: \$2,100\.00/);
  await publicRoute(confirm(token, { name: "Dana Lee", email: "dana@acmefoods.com", agree: "on" }), env, deps, SITE);
  for (const m of sent) assert.ok(!/Total|including/.test(m.message.body.content), m.message.subject);
});

test("multi-load links total each load's accessorials", async () => {
  const { env, deps } = setup();
  const two = { customer: sample.customer, contact_name: sample.contact_name, email: sample.email, loads: [{ ...sample, load_no: "SLL1", accessorials: [{ type: "Tarps", amount: "125" }] }, { ...sample, load_no: "SLL2" }] };
  const made = await (await internalRoute(staff("POST", "", two), env, deps)).json();
  const page = await (await publicRoute(view(made.link.split("#")[1]), env, deps, SITE)).json();
  assert.equal(page.total, "$4,325.00");
  assert.equal(page.loads[0].rate, "$2,225.00");
  assert.deepEqual(page.loads[0].accessorials, [{ label: "Tarps", amount: "$125.00" }]);
  assert.deepEqual(page.loads[1].accessorials, []);
  const rows = (await env.RATECONS.prepare("SELECT * FROM ratecons ORDER BY rowid").all()).results;
  assert.match(inviteEmail(rows).html, /Includes Tarps \$125\.00/);
});

test("modify a confirmed agreement: revision link, change list, replaces the original once confirmed", async () => {
  const { env, deps, sent } = setup();
  const raw = env.RATECONS.raw;
  const withLumper = { ...sample, accessorials: [{ type: "Lumper", amount: "75" }] };
  const first = (await (await internalRoute(staff("POST", "", withLumper), env, deps)).json()).item;
  const revise = (id, body) => internalRoute(staff("POST", `/${id}/revise`, body), env, deps);
  // Waiting agreements can't be modified; they get a new link instead.
  assert.equal((await revise(first.id, { ...withLumper, rate: "2,200" })).status, 409);
  await publicRoute(confirm(first.link.split("#")[1], { name: "Dana Lee", email: "dana@acmefoods.com", agree: "on" }), env, deps, SITE);
  sent.length = 0;

  // Nothing changed: refused. Load number and customer can't be changed by the request.
  assert.equal((await revise(first.id, withLumper)).status, 422);
  const res = await revise(first.id, { ...withLumper, load_no: "OTHER1", customer: "Someone Else", accessorials: [{ type: "Detention", amount: "150" }] });
  assert.equal(res.status, 200);
  const rev = (await res.json()).item;
  assert.equal(rev.load_no, "SLL1005");
  assert.equal(rev.customer, "Acme Foods, Inc.");
  assert.equal(rev.revision, 2);
  assert.equal(rev.revises, first.id);
  assert.equal(rev.status, "open");
  assert.equal(rev.rate, "$2,250.00");
  assert.deepEqual(rev.changes, ["Removed Lumper ($75.00)", "Added Detention $150.00", "New total $2,250.00 (was $2,175.00)"]);
  // The confirmed original stays in force until the customer confirms the revision.
  assert.equal(raw.prepare("SELECT status, superseded_by FROM ratecons WHERE id=?").get(first.id).status, "confirmed");

  const mail = await (await internalRoute(staff("GET", `/${rev.id}/email`), env, deps)).json();
  assert.equal(mail.subject, "Revised rate confirmation – Load SLL1005");
  assert.ok(mail.html.includes("What changed") && mail.html.includes("Added Detention $150.00"));
  assert.ok(mail.text.includes("- Removed Lumper ($75.00)"));

  // A second revision before the first is confirmed replaces the waiting one.
  const rev2 = (await (await revise(first.id, { ...withLumper, rate: "2,300" })).json()).item;
  assert.equal(raw.prepare("SELECT status FROM ratecons WHERE id=?").get(rev.id).status, "void");
  assert.deepEqual(rev2.changes, ["Line haul $2,100.00 → $2,300.00", "New total $2,375.00 (was $2,175.00)"]);

  const token = rev2.link.split("#")[1];
  const pub = await (await publicRoute(view(token), env, deps, SITE)).json();
  assert.equal(pub.revision, 2);
  assert.deepEqual(pub.changes, rev2.changes);
  assert.equal((await publicRoute(confirm(token, { name: "Dana Lee", email: "dana@acmefoods.com", agree: "on" }), env, deps, SITE)).status, 200);
  assert.equal(raw.prepare("SELECT superseded_by FROM ratecons WHERE id=?").get(first.id).superseded_by, rev2.id);
  const [internal, customer] = sent;
  assert.equal(internal.message.subject, "SLL1005 - Revised Customer Rate Agreement (Rev 2) - confirmed by Acme Foods, Inc.");
  assert.ok(internal.message.body.content.includes(`replaces agreement ${first.id}`));
  assert.equal(internal.message.attachments[0].name, "SLL1005 - Customer Rate Agreement (Rev 2).pdf");
  assert.equal(customer.message.subject, "Load SLL1005 - your revised rate confirmation");
  const doc = await PDFDocument.load(Buffer.from(internal.message.attachments[0].contentBytes, "base64"));
  assert.equal(doc.getTitle(), "SLL1005 - Customer Rate Agreement (Rev 2)");
  writeFileSync(new URL("./output/ratecon-rev2.pdf", import.meta.url), Buffer.from(internal.message.attachments[0].contentBytes, "base64"));

  // The replaced agreement can't be modified again; the latest one can (revision 3).
  assert.equal((await revise(first.id, { ...withLumper, rate: "2,400" })).status, 409);
  const list = (await (await internalRoute(staff("GET", ""), env, deps)).json()).items;
  assert.equal(list.find((x) => x.id === first.id).superseded_by, rev2.id);
  const rev3 = (await (await revise(rev2.id, { ...withLumper, rate: "2,300", pickup_date: "2026-10-29", delivery_date: "2026-10-31" })).json()).item;
  assert.equal(rev3.revision, 3);
  assert.deepEqual(rev3.changes, ["Pickup date Wed, Oct 28, 2026 → Thu, Oct 29, 2026", "Delivery date Fri, Oct 30, 2026 → Sat, Oct 31, 2026"]);
});

test("extra pickups and drop-offs: validated, kept in route order, shown on the page, PDF and emails", async () => {
  const stops = [{ type: "pickup", zip: "48201", city: "Detroit", state: "MI", date: "2026-10-28" }, { type: "delivery", zip: "43604", city: "Toledo", state: "OH", date: "2026-10-29" }];
  assert.equal(JSON.parse(parseNew({ ...sample, stops }).data.stops).length, 2);
  assert.equal(parseNew(sample).data.stops, null, "no stops: nothing stored");
  for (const [bad, msg] of [[[{ ...stops[0], type: "x" }], /pickup or drop-off/], [[{ ...stops[0], zip: "123" }], /5-digit/], [[{ ...stops[0], date: "2026-10-27" }], /before the first pickup/], [[{ ...stops[1], date: "2026-10-31" }], /after the final delivery/], [Array(9).fill(stops[0]), /Up to 8/]])
    assert.match(parseNew({ ...sample, stops: bad }).errors.join(" "), msg);
  const { env, deps, sent } = setup();
  const created = await (await internalRoute(staff("POST", "", { ...sample, stops }), env, deps)).json();
  const token = created.item.link.split("#")[1];
  const pub = await (await publicRoute(view(token), env, deps, SITE)).json();
  assert.deepEqual(pub.stops.map((x) => [x.label, x.place, x.date]), [["Pickup 2", "Detroit, MI 48201", "2026-10-28"], ["Drop-off 1", "Toledo, OH 43604", "2026-10-29"]]);
  const mail = await (await internalRoute(staff("GET", `/${created.item.id}/email`), env, deps)).json();
  assert.match(mail.text, /Farmington Hills, MI 48334 -> Detroit, MI 48201 -> Toledo, OH 43604 -> Atlanta, GA 30303/);
  assert.match(mail.text, /Final delivery: /);
  const pdf = await buildPdf({ ...created.item, stops: JSON.stringify(stops), status: "confirmed", confirmed_at: "2026-10-27T16:00:00Z", confirmed_name: "Dana Lee", terms_version: TERMS_VERSION }, logo);
  assert.ok(pdf.length > 1000);
});

test("Canadian postal codes work anywhere a ZIP does, tidied to A1A 1A1", () => {
  assert.equal(postal("m5v2t6"), "M5V 2T6");assert.equal(postal("N8T-1A1"), "N8T 1A1");assert.equal(postal("48334"), "48334");
  for (const bad of ["D5V 2T6", "M5V 2T", "4833", "M5V 2T6 9", "<b>"]) assert.equal(postal(bad), "", bad);
  const { data } = parseNew({ ...sample, delivery_zip: "m5v 2t6", delivery_city: "Toronto", delivery_state: "on", stops: [{ type: "delivery", zip: "n8t1a1", date: sample.delivery_date }] });
  assert.equal(data.delivery_zip, "M5V 2T6");assert.equal(data.delivery_state, "ON");assert.equal(JSON.parse(data.stops)[0].zip, "N8T 1A1");
  assert.match(parseNew({ ...sample, pickup_zip: "Z5V 2T6" }).errors.join(" "), /Canadian postal code/);
});
