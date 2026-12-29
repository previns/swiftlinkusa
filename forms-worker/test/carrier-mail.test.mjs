import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { internalMail, publicMail, PER_DAY } from "../src/carrier-mail.js";
import { internalAccess } from "../src/access.js";
import { ensure } from "../src/bids.js";

const SITE = "https://www.swiftlinkusa.com", KEY = "k".repeat(64);
function setup() {
  const raw = new DatabaseSync(":memory:"), isRead = (s) => /^\s*SELECT/i.test(s), stmt = (sql, a = []) => ({ sql, bind: (...b) => stmt(sql, b), first: async () => raw.prepare(sql).get(...a) ?? null, all: async () => ({ results: raw.prepare(sql).all(...a) }), run: async () => ({ results: [], meta: raw.prepare(sql).run(...a) }) });
  let clock = Date.parse("2026-12-29T15:00:00Z"); const sent = [];
  const env = { RATECONS: { prepare: (s) => stmt(s), batch: async (l) => { const out = []; for (const s of l) out.push(isRead(s.sql) ? await s.all() : await s.run()); return out; } }, RATECON_KEY: KEY };
  const deps = { now: () => clock, sendMail: async (_e, m) => { if (deps.down) throw Error("down"); sent.push(m.message); }, verifyHuman: async () => null, later: (p) => p };
  const staff = async (path, body, key = KEY, who = "preston@swiftlinkusa.com") => { const r = await internalMail(new Request("https://forms.swiftlinkusa.com/internal/mail" + path, { method: body ? "POST" : "GET", headers: { Authorization: "Bearer " + key, "X-Employee-Email": who }, ...(body ? { body: JSON.stringify(body) } : {}) }), env, deps); return { status: r.status, ...(await r.json()) }; };
  const pub = async (token, fields) => { let body; if (fields) { body = new FormData(); for (const [k, v] of Object.entries(fields)) body.set(k, v); } const r = await publicMail(new Request("https://forms.swiftlinkusa.com/mail/" + token, { method: fields ? "POST" : "GET", body }), env, deps, SITE); return { status: r.status, ...(await r.json()) }; };
  return { raw, env, deps, sent, staff, pub, advance: (d) => (clock += d * 86_400_000) };
}
const mail = (people, x = {}) => ({ ref: "7", lane: "Pasco, WA → Calexico, CA", subject: "Load available", html: "<p>Hello {{carrier}},</p>", people, ...x });
const A = { email: "A@Acme.com", name: "Acme $& <b>", mc: "123" }, B = { email: "b@bee.com", name: "Bee", mc: "456" };
const tokenIn = (m) => m.body.content.match(/unsubscribe\/#([A-Za-z0-9_-]{32})"/)[1];

test("one email each, with their name, the small print and their own unsubscribe link", async () => {
  const s = setup(), r = await s.staff("/send", mail([A, B, A]));
  assert.deepEqual(r.results.map((x) => x.result), ["sent", "sent"]); assert.equal(s.sent.length, 2);
  const a = s.sent.find((m) => m.toRecipients[0].emailAddress.address === "a@acme.com");
  assert.equal(a.toRecipients.length, 1); assert.equal(a.bccRecipients, undefined); assert.equal(a.replyTo[0].emailAddress.address, "preston@swiftlinkusa.com");
  assert.ok(a.body.content.startsWith("<p>Hello Acme $&amp; &lt;b&gt;,</p>")); assert.match(a.body.content, /31500 W 13 Mile Rd/); assert.match(a.body.content, />Unsubscribe<\/a>/);
  assert.notEqual(tokenIn(s.sent[0]), tokenIn(s.sent[1]));
});
test("unsubscribing works at once, without a reason, and stops every kind of carrier email", async () => {
  const s = setup(); await s.staff("/send", mail([A, B])); const t = tokenIn(s.sent.find((m) => m.toRecipients[0].emailAddress.address === "a@acme.com"));
  assert.deepEqual(await s.pub(t), { status: 200, email: "a@acme.com", status: "on", reason: "" }); assert.equal((await s.staff("/off")).off.length, 0, "opening the link changes nothing");
  assert.equal((await s.pub(t, { action: "off" })).status, "off");
  assert.equal((await s.pub(t, { action: "reason", reason: "Rates are too low" })).reason, "Rates are too low");
  await s.pub(t, { action: "off" }); // pressed again
  assert.deepEqual((await s.staff("/off")).off, ["a@acme.com"]); assert.deepEqual((await s.staff("/filter", { emails: ["A@ACME.com", "x@y.com"] })).off, ["a@acme.com"]);
  s.advance(10); s.sent.length = 0; assert.deepEqual((await s.staff("/send", mail([{ ...A, kind: "ours" }], { ref: "8" }))).results, [{ email: "a@acme.com", result: "off" }]);
  const inv = await (await internalAccess(new Request("https://forms.swiftlinkusa.com/internal/access/invite", { method: "POST", headers: { Authorization: "Bearer " + KEY, "X-Employee-Email": "rio@swiftlinkusa.com" }, body: JSON.stringify({ people: [{ email: "a@acme.com" }] }) }), s.env, s.deps)).json();
  assert.equal(inv.results[0].result, "stopped", "no load board invitation either"); assert.equal(s.sent.length, 0);
  const l = await s.staff("/list"); assert.equal(l.totals.off, 1); assert.equal(l.totals.off30, 1); assert.deepEqual(l.reasons.map((x) => ({ ...x })), [{ reason: "Rates are too low", n: 1 }], "counted once"); assert.equal(l.lanes[0].off, 1); assert.equal(l.lanes[0].sent, 2);
  assert.equal((await s.pub(t, { action: "on" })).status, "on"); assert.deepEqual((await s.staff("/send", mail([A], { ref: "8" }))).results[0].result, "sent"); assert.equal((await s.staff("/list")).totals.back, 1);
});
test("typing an address unsubscribes it but never hands out a way to resubscribe someone else", async () => {
  const s = setup(), r = await s.pub("leave", { email: " Dispatch@Road.com ", reason: "made up" }); assert.equal(r.status, "off"); assert.ok(!JSON.stringify(r).match(/token/));
  assert.deepEqual((await s.staff("/off")).off, ["dispatch@road.com"]); assert.equal((await s.staff("/list")).people[0].reason, "");
  assert.equal((await s.pub("leave", { email: "nope" })).status, 422); await s.pub("leave", { email: "bot@x.com", website: "x" }); assert.equal((await s.staff("/off")).off.length, 1);
  assert.equal((await s.pub("x".repeat(32))).status, 404); assert.equal((await s.pub("leave", undefined)).status, 404);
});
test("never the same load twice, days between cold emails, a daily limit, and a failed email can be retried", async () => {
  const s = setup(); await s.staff("/send", mail([A])); assert.equal((await s.staff("/send", mail([{ ...A, kind: "ours" }]))).results[0].result, "already");
  assert.equal((await s.staff("/send", mail([A], { ref: "8" }))).results[0].result, "recent"); assert.equal((await s.staff("/send", mail([{ ...A, kind: "ours" }], { ref: "8" }))).results[0].result, "sent", "someone who hauled for us can hear about each load");
  assert.equal((await s.staff("/send", mail([{ ...A, kind: "told" }], { ref: "11" }))).results[0].result, "sent"); assert.match(s.sent.at(-1).body.content, /you told SwiftLink where your trucks run/); assert.doesNotMatch(s.sent.at(-1).body.content, /FMCSA/);
  s.deps.down = true; assert.equal((await s.staff("/send", mail([B]))).results[0].result, "failed"); s.deps.down = false; assert.equal((await s.staff("/send", mail([B]))).results[0].result, "sent");
  s.advance(4); assert.equal((await s.staff("/send", mail([A], { ref: "9" }))).results[0].result, "sent");
  for (let i = 0; i < PER_DAY; i++) s.raw.prepare("INSERT INTO mail_sends VALUES('1',?,'l','','','seen','x','2027-01-02T14:00:00Z')").run("n" + i + "@x.com");
  assert.equal((await s.staff("/send", mail([B], { ref: "10" }))).results[0].result, "limit"); assert.equal((await s.staff("/load?ref=9")).left, 0);
});
test("bids from emailed carriers count for the lane; staff can add and restore; strangers get nothing", async () => {
  const s = setup(); await ensure(s.env.RATECONS); await s.staff("/send", mail([A, B])); s.advance(0.01);
  s.raw.prepare("INSERT INTO bids(ref,company,mc,name,phone,email,rate_cents,at) VALUES('7','Acme','123','','','other@acme.com',300000,'2026-12-29T16:00:00Z')").run();
  const l = await s.staff("/list"); assert.equal(l.lanes[0].bids, 1); assert.equal(l.weeks.at(-1).sent, 2); assert.equal(l.totals.people, 2);
  assert.equal((await s.staff("/set", { email: "Z@z.com", status: "off", reason: "Too many emails", comment: "called" })).changed, true); assert.equal((await s.staff("/set", { email: "z@z.com", status: "on" })).changed, true); assert.equal((await s.staff("/set", { email: "bad", status: "off" })).status, 400);
  assert.equal((await s.staff("/list", undefined, "wrong")).status, 403); assert.equal((await s.staff("/list", undefined, KEY, "x@gmail.com")).status, 403);
  s.sent.length = 0; assert.equal((await s.staff("/send", mail([A], { test: true, ref: "" }))).to, "preston@swiftlinkusa.com"); assert.equal(s.sent.length, 1); assert.equal(s.sent[0].toRecipients[0].emailAddress.address, "preston@swiftlinkusa.com"); assert.match(s.sent[0].body.content, /#sample/);
});
