import { test } from "node:test";
import assert from "node:assert/strict";
import { internalAccess, publicAccess, matchFactor } from "../src/access.js";
import { DatabaseSync } from "node:sqlite";
import { internalBids, publicBids, carrierBoard, parseBid, bidMessage, lookupMc } from "../src/bids.js";
import { publicOffer } from "../src/counter.js";

const SITE = "https://www.swiftlinkusa.com", KEY = "k".repeat(64);
function setup() {
  const raw = new DatabaseSync(":memory:"), stmt = (sql, a = []) => ({ bind: (...b) => stmt(sql, b), first: async () => raw.prepare(sql).get(...a) ?? null, all: async () => ({ results: raw.prepare(sql).all(...a) }), run: async () => ({ meta: raw.prepare(sql).run(...a) }) });
  let clock = Date.parse("2026-12-22T15:00:00Z"); const sent = [];
  const env = { RATECONS: { prepare: (s) => stmt(s), batch: async (l) => { const out = []; for (const s of l) out.push(await s.run()); return out; } }, RATECON_KEY: KEY }, deps = { now: () => clock, sendMail: async (_e, m) => sent.push(m), verifyHuman: async () => null, asked: [], fetch: async (u) => { deps.asked.push(String(u)); if (deps.down) throw Error("down"); return Response.json(/123456/.test(decodeURIComponent(u)) ? [{ legal_name: "ACME <b>FREIGHT</b> LLC", phy_city: "Gary", phy_state: "IN" }] : []); } };
  const staff = (method, path, body, key = KEY, who = "rio@swiftlinkusa.com") => internalBids(new Request("https://forms.swiftlinkusa.com/internal/bids" + path, { method, headers: { Authorization: "Bearer " + key, "X-Employee-Email": who }, ...(body ? { body: JSON.stringify(body) } : {}) }), env, deps);
  const pub = (token, fields, auth) => { let body; if (fields) { body = new FormData(); for (const [k, v] of Object.entries(fields)) body.set(k, v); } return publicBids(new Request("https://forms.swiftlinkusa.com/bids/" + token, { method: fields ? "POST" : "GET", body, headers: auth ? { Authorization: "Bearer " + auth } : {} }), env, deps, SITE); };
  return { env, deps, sent, staff, pub, advance: (ms) => (clock += ms) };
}
const load = { ref: "7", by: "preston@swiftlinkusa.com", lane: "Libertyville, IL → Clinton, PA", load: "Full Truck Load", equipment: "Dry Van", miles: "470 mi", rows: [{ label: "Pickup", lines: ["Tomorrow"] }, { label: "Reference", lines: ["CUSTOMER-PO"] }] };
const offer = { mc: "MC-0123456", phone: "(248) 555-0100", email: "Dana@Acme.com", rate: "$1,450", location: "Gary, IN", eta_pickup: "Today 3pm", eta_delivery: "Tomorrow 9am", company: "Lies Inc" };

test("publish, bid, notify the owner, read it back", async () => {
  const s = setup(), { links } = await (await s.staff("POST", "/loads", { loads: [load] })).json(), token = links["7"].split("#")[1];
  const shown = await (await s.pub(token)).json();
  assert.equal(shown.open, true); assert.ok(!JSON.stringify(shown).includes("CUSTOMER-PO") && !JSON.stringify(shown).includes("preston"), "nothing internal");
  assert.equal((await s.pub(token, offer)).status, 200);
  const m = s.sent[0].message; assert.equal(m.toRecipients[0].emailAddress.address, "preston@swiftlinkusa.com"); assert.equal(m.ccRecipients[0].emailAddress.address, "info@swiftlinkusa.com"); assert.equal(m.replyTo[0].emailAddress.address, "dana@acme.com"); assert.ok(!m.body.content.includes("<b>FREIGHT</b>") && m.body.content.includes("Today 3pm"));
  const { bids } = await (await s.staff("GET", "?refs=7,8")).json(); assert.equal(bids.length, 1); assert.equal(bids[0].mc, "123456"); assert.equal(bids[0].rate_cents, 145000); assert.equal(bids[0].ip, undefined); assert.equal(bids[0].company, "ACME <b>FREIGHT</b> LLC", "FMCSA's name, not what the form sent"); assert.equal(bids[0].eta_delivery, "Tomorrow 9am");
  // Editing the load keeps the link; closing it stops bids; publishing again reopens it.
  assert.equal((await (await s.staff("POST", "/loads", { loads: [{ ...load, miles: "480 mi" }] })).json()).links["7"], links["7"]);
  await s.staff("POST", "/close", { ref: "7" }); assert.deepEqual(await (await s.pub(token)).json(), { open: false, lane: load.lane }); assert.equal((await s.pub(token, offer)).status, 409);
  await s.staff("POST", "/loads", { loads: [load] }); assert.equal((await (await s.pub(token)).json()).open, true);
  s.advance(15 * 86_400_000); assert.equal((await (await s.pub(token)).json()).open, false, "expires");
});
test("a failed notification does not lose the bid; bots are ignored", async () => {
  const s = setup(); s.deps.sendMail = async () => { throw Error("mail down"); };
  const token = (await (await s.staff("POST", "/loads", { loads: [load] })).json()).links["7"].split("#")[1];
  assert.equal((await s.pub(token, offer)).status, 200); await s.pub(token, { ...offer, website: "x" });
  assert.equal((await (await s.staff("GET", "?refs=7")).json()).bids.length, 1);
  s.deps.verifyHuman = async () => new Response("", { status: 403 }); assert.equal((await s.pub(token, offer)).status, 403);
});
test("the internal API needs the key and an employee; bad links and bad offers are refused", async () => {
  const s = setup(); assert.equal((await s.staff("GET", "?refs=7", null, "wrong")).status, 403); assert.equal((await s.staff("GET", "?refs=7", null, KEY, "x@evil.com")).status, 403);
  assert.equal((await s.staff("GET", "?refs=1%27")).status, 400); assert.equal((await s.pub("nope")).status, 404); assert.equal((await s.pub("a".repeat(32))).status, 404);
  assert.equal((await s.staff("POST", "/loads", { loads: [{ ...load, by: "x@evil.com" }] })).status, 400);
  for (const bad of [{ mc: "none" }, { phone: "" }, { email: "" }, { phone: "123" }, { email: "x@" }, { rate: "abc" }, { rate: "5" }, { rate: "-900" }]) { const f = new FormData(); for (const [k, v] of Object.entries({ ...offer, ...bad })) f.set(k, v); assert.ok(parseBid(f).error, JSON.stringify(bad)); }
});
test("a load posted by the team inbox gets one copy of the alert, not two", () => {
  const bid = { company: "A", mc: "1234", name: "B", phone: "2485550100", email: "a@b.com", rate_cents: 100000 };
  assert.equal(bidMessage({ posted_by: "info@swiftlinkusa.com" }, { lane: "A" }, bid).message.ccRecipients, undefined);
});
test("phone and email are both required; a page opened before that change is told to reload", () => {
  const parse = (o) => { const f = new FormData(); for (const [k, v] of Object.entries(o)) f.set(k, v); return parseBid(f); };
  const { bid } = parse({ ...offer, phone: "+1 (248) 555-0100" }); assert.deepEqual([bid.phone, bid.email], ["2485550100", "dana@acme.com"]);
  assert.match(parse({ ...offer, phone: "" }).error, /phone/); assert.match(parse({ ...offer, email: "" }).error, /email/); assert.match(parse({ rate: "900", mc: "1234", contact: "a@b.com" }).error, /Reload/);
});
test("company lookup: cached, needs an open load's link, and FMCSA being down never blocks a bid", async () => {
  const s = setup(), token = (await (await s.staff("POST", "/loads", { loads: [load] })).json()).links["7"].split("#")[1];
  assert.equal((await (await s.pub(token + "/mc/123456")).json()).place, "Gary, IN"); await s.pub(token + "/mc/0123456"); assert.equal(s.deps.asked.length, 1);
  assert.equal((await (await s.pub(token + "/mc/777777")).json()).name, ""); assert.equal((await s.pub("a".repeat(32) + "/mc/123456")).status, 404);
  s.deps.down = true; assert.equal((await (await s.pub(token + "/mc/888888")).json()).name, null);
  assert.equal((await s.pub(token, { ...offer, mc: "888888" })).status, 200); assert.equal((await (await s.staff("GET", "?refs=7")).json()).bids[0].company, "MC 888888");
  s.env.SUBMIT_LIMIT = { limit: async () => ({ success: false }) }; s.deps.down = false; assert.equal((await (await s.pub(token + "/mc/999999")).json()).name, null);
});

test("a changed price says what it was; the exact same bid twice is kept once and emails once", async () => {
  const s = setup(), token = (await (await s.staff("POST", "/loads", { loads: [load] })).json()).links["7"].split("#")[1], all = async () => (await (await s.staff("GET", "?refs=7")).json()).bids;
  await s.pub(token, { ...offer, rate: "2000" }); assert.match(s.sent.at(-1).message.subject, /^\$2,000(\.00)? bid from /); assert.ok(!/>Was</.test(s.sent.at(-1).message.body.content));
  assert.equal((await s.pub(token, { ...offer, rate: "2000" })).status, 200); assert.equal((await all()).length, 1); assert.equal(s.sent.length, 1);
  await s.pub(token, { ...offer, rate: "1800" }); assert.match(s.sent.at(-1).message.subject, /^\$1,800(\.00)? new price \(was \$2,000(\.00)?\) from /); assert.match(s.sent.at(-1).message.body.content, />Was</); assert.equal((await all()).length, 2);
  await s.pub(token, { ...offer, rate: "1800", note: "Can load at 7" }); assert.equal(s.sent.length, 3, "new details still reach us"); assert.match(s.sent.at(-1).message.subject, / bid from /);
});

// ---------- load board access
const LIST = [["Triumph", 0], ["RTS Financial", 1], ["Orange Commercial Funding", 1], ["Self-funded (no factor)", 1], ["eCapital", null]].map(([name, approves]) => ({ name, approves }));
function board() {
  const s = setup(); s.jobs = []; s.deps.later = (p) => s.jobs.push(p);
  const form = (o) => { const f = new FormData(); for (const [k, v] of Object.entries(o)) f.set(k, v); return f; };
  s.acc = async (path, fields, auth) => { const r = await publicAccess(new Request("https://forms.swiftlinkusa.com/access" + path, { method: fields ? "POST" : "GET", ...(fields ? { body: form(fields) } : {}), headers: auth ? { Authorization: "Bearer " + auth } : {} }), s.env, s.deps, SITE); await Promise.all(s.jobs.splice(0)); return [r.status, await r.json()]; };
  s.adm = async (path, body, who = "rio@swiftlinkusa.com", key = KEY) => { const r = await internalAccess(new Request("https://forms.swiftlinkusa.com/internal/access" + path, { method: body ? "POST" : "GET", headers: { Authorization: "Bearer " + key, "X-Employee-Email": who }, ...(body ? { body: JSON.stringify(body) } : {}) }), s.env, s.deps); return [r.status, await r.json()]; };
  s.loads = async (auth) => { const r = await carrierBoard(new Request("https://forms.swiftlinkusa.com/loads", { headers: auth ? { Authorization: "Bearer " + auth } : {} }), s.env, s.deps, SITE); return [r.status, await r.json()]; };
  s.signIn = async (email) => { const n = s.sent.length; await s.acc("/code", { email }); const m = s.sent.slice(n).find((x) => /code/.test(x.message.subject)); return m ? (await s.acc("/verify", { email, code: m.message.subject.slice(0, 6) }))[1].token : null; };
  return s;
}
const ask = { mc: "123456", emails: "dispatch@acme.com, Owner@acme.com", phone: "248-555-0100", factors: "yes", factor: "Triumph Business Capital, LLC" };
test("factoring names match the way people write them", () => {
  assert.deepEqual(matchFactor("triumph business capital llc", LIST), { approves: 0, name: "Triumph" }); assert.equal(matchFactor("RTS", LIST).approves, 1); assert.equal(matchFactor("Orange Commercial", LIST).approves, 1);
  for (const x of ["ecapital", "Riviera Finance", "Capital Funding", "Self"]) assert.equal(matchFactor(x, LIST).approves, null, x);
});
test("the board is closed until staff approve the email; then code sign-in opens it with full details", async () => {
  const s = board(); await s.adm("/factors", { factors: LIST });
  await s.staff("POST", "/loads", { loads: [{ ...load, public: true, posted: "2026-12-22T14:00:00Z", stops: ["Libertyville, IL 60048", "Clinton, PA 15026"], rows: [{ label: "Commodity", lines: ["Copper"] }] }] });
  const [st, res] = await s.acc("/request", ask); assert.equal(st, 200); assert.match(res.company, /ACME/); assert.match(res.pay.text, /not set up with Triumph.*2-day quick pay for a 3% fee, or Net 21/);
  assert.equal(s.sent.at(-1).message.toRecipients[0].emailAddress.address, "info@swiftlinkusa.com"); assert.ok(!s.sent.at(-1).message.body.content.includes("<b>FREIGHT</b>"));
  assert.equal((await s.loads())[0], 401); assert.equal(await s.signIn("dispatch@acme.com"), null, "pending carriers get no code");
  const a = (await s.adm(""))[1].accounts[0]; assert.equal(a.factorMatch.approves, 0); assert.deepEqual(a.emails.map((e) => [e.email, e.approved]), [["dispatch@acme.com", 0], ["owner@acme.com", 0]]);
  const up = await s.adm("/update", { id: a.id, status: "approved", onboarded: false, emails: ["dispatch@acme.com"], others: ["owner@acme.com"] }); assert.equal(up[1].welcomed, 1); assert.match(s.sent.at(-1).message.body.content, /Net 21/);
  assert.equal(await s.signIn("owner@acme.com"), null, "only ticked emails get in");
  const t = await s.signIn("DISPATCH@acme.com".toLowerCase()); assert.match(t, /^[a-f0-9]{64}$/);
  const [, b] = await s.loads(t); assert.equal(b.loads[0].commodity, "Copper"); assert.equal((await s.acc("/me", null, t))[1].company, res.company);
  // A board link needs the session; the bid is made as the approved company no matter what is typed.
  const id = b.loads[0].id; assert.equal((await s.pub(id)).status, 401); assert.equal((await s.pub(id, offer)).status, 401);
  const seen = await (await s.pub(id, null, t)).json(); assert.equal(seen.carrier.mc, "123456"); assert.equal(seen.stops.length, 2);
  assert.equal((await s.pub(id, { rate: "900", mc: "999999" }, t)).status, 200); const bid = (await (await s.staff("GET", "?refs=7")).json()).bids[0]; assert.deepEqual([bid.mc, bid.signed_in, bid.access, bid.email], ["123456", 1, "approved", "dispatch@acme.com"]);
  // Taking the email or the carrier off works at once, on sessions already open.
  await s.adm("/update", { id: a.id, status: "denied", onboarded: false, emails: ["dispatch@acme.com"] }); assert.equal((await s.loads(t))[0], 401); assert.equal((await s.pub(id, null, t)).status, 401);
});
test("a stranger using an approved MC gets nothing and changes nothing", async () => {
  const s = board(); await s.adm("/update", { mc: "123456", status: "approved", onboarded: true, emails: ["dispatch@acme.com"], factor: "RTS" });
  const pending = async () => (await (await s.staff("GET", "")).json()).pending; assert.equal(await pending(), 0); s.advance(1000);
  await s.acc("/request", { ...ask, emails: "thief@evil.com", phone: "3055550000" }); const a = (await s.adm(""))[1].accounts[0];
  assert.deepEqual([a.status, a.onboarded, a.factor, a.phone], ["approved", 1, "RTS", ""]); assert.equal(await pending(), 1); assert.equal(await s.signIn("thief@evil.com"), null); assert.ok(await s.signIn("dispatch@acme.com"));
});
test("codes: five tries, ten minutes, one use, five an hour, and the same answer for everyone", async () => {
  const s = board(), email = "d@acme.com"; await s.adm("/update", { mc: "123456", status: "approved", onboarded: true, emails: [email] });
  const code = async () => { const n = s.sent.length; await s.acc("/code", { email }); return s.sent[n]?.message.subject.slice(0, 6); }, use = (c) => s.acc("/verify", { email, code: c });
  assert.deepEqual(await s.acc("/code", { email: "nobody@x.com" }), await s.acc("/code", { email })); let c = await code(); const no = c === "000000" ? "111111" : "000000";
  for (let i = 0; i < 5; i++) assert.equal((await use(no))[0], 422); assert.equal((await use(c))[0], 422, "locked after five");
  c = await code(); s.advance(11 * 60_000); assert.equal((await use(c))[0], 422, "expired"); c = await code(); assert.equal((await use(c))[0], 200); assert.equal((await use(c))[0], 422, "single use");
  assert.ok(await code()); assert.equal(await code(), undefined, "sixth in an hour is not sent"); s.advance(3_700_000); assert.ok(await code());
  const t = await s.signIn(email); assert.equal((await s.acc("/me", null, t))[0], 200); await s.acc("/signout", {}, t); assert.equal((await s.acc("/me", null, t))[0], 401);
  const t2 = await s.signIn(email); s.advance(31 * 86_400_000); assert.equal((await s.acc("/me", null, t2))[0], 401, "sessions end after 30 days");
});
test("requests are checked, and the internal API needs the key", async () => {
  const s = board(); for (const bad of [{ mc: "" }, { emails: "" }, { emails: "a@b.com nope" }, { emails: Array.from({ length: 11 }, (_, i) => `a${i}@b.com`).join(" ") }, { phone: "1" }, { factor: "" }]) assert.equal((await s.acc("/request", { ...ask, ...bad }))[0], 422, JSON.stringify(bad));
  assert.match((await s.acc("/request", { ...ask, factors: "no", factor: "" }))[1].pay.text, /^SwiftLink can pay you directly/);
  assert.equal((await s.adm("", null, "rio@swiftlinkusa.com", "x"))[0], 403); assert.equal((await s.adm("", null, "x@evil.com"))[0], 403); assert.equal((await s.adm("/update", { mc: "5555", status: "approved", onboarded: true, emails: [] }))[0], 400);
});
test("diagram: shown on the load's page, only real pictures, cleared when the load no longer has one; bids can be deleted", async () => {
  const s = setup(), token = (await (await s.staff("POST", "/loads", { loads: [load] })).json()).links["7"].split("#")[1], pic = { src: "data:image/jpeg;base64,AAAA", width: 100, height: 50 };
  assert.equal((await (await s.pub(token)).json()).diagram, false); assert.equal((await s.staff("POST", "/diagram", { ref: "7", diagram: { ...pic, src: "data:image/svg+xml;base64,AAAA" } })).status, 400);
  await s.staff("POST", "/diagram", { ref: "7", diagram: pic }); assert.equal((await (await s.pub(token)).json()).diagram, true); assert.deepEqual(await (await s.pub(token + "/diagram")).json(), pic);
  await s.staff("POST", "/diagram", { ref: "7", diagram: null }); assert.equal((await s.pub(token + "/diagram")).status, 404);
  await s.pub(token, offer); const all = async () => (await (await s.staff("GET", "?refs=7")).json()).bids; await s.staff("POST", "/delete", { id: (await all())[0].id }); assert.equal((await all()).length, 0);
});

test("a signed-in carrier changes their factoring company; staff are told, and nothing else about them changes", async () => {
  const s = board(); await s.adm("/factors", { factors: LIST }); await s.adm("/update", { mc: "123456", status: "approved", onboarded: true, emails: ["d@acme.com"], factor: "Triumph" });
  assert.equal((await s.acc("/factor", { factor: "RTS" }))[0], 401); const t = await s.signIn("d@acme.com"), n = s.sent.length;
  const [st, d] = await s.acc("/factor", { factor: "RTS Financial" }, t); assert.equal(st, 200); assert.equal(d.pay.ok, true); assert.equal((await s.acc("/me", null, t))[1].factor, "RTS Financial");
  assert.equal(s.sent.length, n + 1); assert.equal(s.sent.at(-1).message.toRecipients[0].emailAddress.address, "info@swiftlinkusa.com"); assert.match(s.sent.at(-1).message.body.content, /Before: <b>Triumph<.*Now: <b>RTS Financial<\/b> \(approves us\)/);
  await s.acc("/factor", { factor: "RTS Financial" }, t); assert.equal(s.sent.length, n + 1, "no email when nothing changed");
  const a = (await s.adm(""))[1].accounts[0]; assert.deepEqual([a.status, a.onboarded, a.factor_was, a.factorMatch.approves], ["approved", 1, "Triumph", 1]);
  assert.equal((await s.acc("/factor", { factor: "" }, t))[0], 422); assert.match((await s.acc("/factor", { factors: "no" }, t))[1].pay.text, /^SwiftLink can pay you directly/);
  await s.acc("/factor", { factor: "Triumph" }, t); await s.staff("POST", "/loads", { loads: [{ ...load, public: true, posted: "2026-12-22T14:00:00Z" }] }); const id = (await s.loads(t))[1].loads[0].id;
  assert.equal((await (await s.pub(id, null, t)).json()).carrier.factor, "Triumph"); assert.equal((await s.pub(id, { rate: "900" }, t)).status, 422, "phone is required, signed in or not"); await s.pub(id, { rate: "900", phone: "2485550100" }, t); const bid = (await (await s.staff("GET", "?refs=7")).json()).bids[0]; assert.deepEqual([bid.factor, bid.factor_ok], ["Triumph", 0]);
});

test("carriers see what their own company bid on each load, and equipment reaches the team", async () => {
  const s = board(); await s.adm("/update", { mc: "123456", status: "approved", onboarded: true, emails: ["d@acme.com", "o@acme.com"] }); await s.adm("/update", { mc: "777777", status: "approved", onboarded: true, emails: ["x@other.com"] });
  await s.staff("POST", "/loads", { loads: [{ ...load, public: true, posted: "2026-12-22T14:00:00Z" }] }); const t = await s.signIn("d@acme.com"), mate = await s.signIn("o@acme.com"), rival = await s.signIn("x@other.com"), one = async (a) => (await s.loads(a))[1].loads[0], id = (await one(t)).id;
  assert.equal((await one(t)).bid, null); const f = new FormData(); for (const [k, v] of [["rate", "1450"], ["phone", "2485550100"], ["equipment", "Straight truck"], ["extras", "Liftgate"], ["extras", "Pallet jack"], ["extras", "Liftgate"]]) f.append(k, v);
  await publicBids(new Request("https://forms.swiftlinkusa.com/bids/" + id, { method: "POST", body: f, headers: { Authorization: "Bearer " + t } }), s.env, s.deps, SITE);
  assert.equal((await (await s.staff("GET", "?refs=7")).json()).bids[0].equipment, "Straight truck: Liftgate, Pallet jack"); assert.match(s.sent.at(-1).message.body.content, /Equipment.*Straight truck: Liftgate, Pallet jack/);
  await s.pub(id, { rate: "1400", phone: "2485550100" }, t); assert.equal((await one(t)).bid.rate, "$1,400"); assert.equal((await one(mate)).bid.rate, "$1,400"); assert.equal((await one(rival)).bid, null, "never another carrier's rate");
  assert.equal((await (await s.pub(id, null, t)).json()).bid.rate, "$1,400"); assert.equal((await (await s.pub(id, null, rival)).json()).bid, null);
  for (const b of (await (await s.staff("GET", "?refs=7")).json()).bids) await s.staff("POST", "/delete", { id: b.id }); assert.equal((await one(t)).bid, null, "gone when staff delete it");
});

test("invitations: one private email each, tracked, never to people who opted out, have access or were just invited", async () => {
  const s = board(); await s.adm("/update", { mc: "123456", status: "approved", onboarded: true, emails: ["in@acme.com"] }); s.sent.length = 0;
  const go = async (people, extra = {}) => (await s.adm("/invite", { people: people.map((email) => ({ email, name: "Acme <b>" })), note: "Saw you run\nIL to PA", ...extra }))[1], list = async () => Object.fromEntries((await s.adm("/invites"))[1].invites.map((i) => [i.email, i.status]));
  const r = await go(["A@x.com", "a@x.com", "b@x.com", "in@acme.com"]); assert.deepEqual(Object.fromEntries(r.results.map((x) => [x.email, x.result])), { "a@x.com": "sent", "b@x.com": "sent", "in@acme.com": "approved" });
  assert.equal(s.sent.length, 2); const m = s.sent[0].message; assert.equal(m.toRecipients.length, 1); assert.equal(m.replyTo[0].emailAddress.address, "rio@swiftlinkusa.com"); assert.match(m.body.content, /Hello Acme &lt;b&gt;,/); assert.match(m.body.content, /Saw you run<br>IL to PA/); assert.match(m.body.content, /31500 W 13 Mile Rd/);
  const link = (i, k) => s.sent[i].message.body.content.match(new RegExp("#" + k + "=([a-f0-9]{40})"))[1]; assert.notEqual(link(0, "join"), link(1, "join"));
  assert.equal((await go(["a@x.com"])).results[0].result, "recent"); assert.deepEqual((await s.acc("/invite/" + link(0, "join")))[1], { email: "a@x.com", name: "Acme <b>" }); assert.equal((await list())["a@x.com"], "opened"); assert.equal((await s.acc("/invite/" + "0".repeat(40)))[0], 404);
  await s.acc("/stop/" + link(1, "stop"), {}); s.advance(8 * 86_400_000); assert.deepEqual((await go(["a@x.com", "b@x.com"])).results.map((x) => x.result).sort(), ["sent", "stopped"]);
  await s.acc("/request", { ...ask, mc: "654321", emails: "a@x.com" }); const l = await list(); assert.equal(l["a@x.com"], "asked"); assert.equal(l["b@x.com"], "stopped"); assert.equal(await s.signIn("a@x.com"), null, "an invitation is not an approval");
  assert.equal((await s.adm(""))[1].accounts.find((a) => a.mc === "654321").emails[0].invited_by, "rio@swiftlinkusa.com");
  const n = s.sent.length; assert.match((await go(["z@x.com"], { preview: true })).html, /Get load board access/); await go(["z@x.com"], { test: true }); assert.equal(s.sent.length, n + 1); assert.equal(s.sent.at(-1).message.toRecipients[0].emailAddress.address, "rio@swiftlinkusa.com"); assert.ok(!("z@x.com" in (await list())));
  assert.equal((await s.adm("/invite", { people: [{ email: "nope" }] }))[0], 400); assert.equal((await s.adm("/invite", { people: [] }, "x@evil.com"))[0], 403);
});

// ---------- counter offers
async function bidding() {
  const s = setup(), token = (await (await s.staff("POST", "/loads", { loads: [load] })).json()).links["7"].split("#")[1]; await s.pub(token, offer); s.sent.length = 0;
  s.read = async () => (await s.staff("GET", "?refs=7")).json();
  s.counter = async (rate, id, who = "previn@swiftlinkusa.com") => { const r = await s.staff("POST", "/counter", { id: id ?? (await s.read()).bids[0].id, rate }, KEY, who); return [r.status, await r.json()]; };
  s.link = () => s.sent.filter((m) => /Counter-offer/.test(m.message.subject)).at(-1).message.body.content.match(/counter\/#([A-Za-z0-9_-]{32})/)[1];
  s.offer = async (t, fields) => { let body; if (fields) { body = new FormData(); for (const [k, v] of Object.entries(fields)) body.set(k, v); } const r = await publicOffer(new Request("https://forms.swiftlinkusa.com/offers/" + t, { method: fields ? "POST" : "GET", body }), s.env, s.deps, SITE); return [r.status, await r.json()]; };
  s.bidToken = token; return s;
}
test("counter: the carrier gets a short email, counters back, gets another, and accepts once", async () => {
  const s = await bidding(); assert.deepEqual(await s.counter(1300), [200, { ok: true, to: "dana@acme.com" }]);
  const m = s.sent[0].message; assert.equal(m.subject, "Counter-offer: $1,300 | " + load.lane); assert.deepEqual([m.toRecipients[0].emailAddress.address, m.replyTo[0].emailAddress.address], ["dana@acme.com", "previn@swiftlinkusa.com"]); assert.deepEqual(m.ccRecipients, [{ emailAddress: { address: "info@swiftlinkusa.com" } }]);
  assert.ok(m.body.content.replace(/<[^>]+>/g, " ").split(/\s+/).length < 40, "very short");
  const one = s.link(), [, seen] = await s.offer(one); assert.deepEqual([seen.state, seen.offer, seen.yours], ["open", "$1,300", "$1,450"]); assert.ok(!JSON.stringify(seen).includes("previn")); assert.equal((await s.read()).counters[0].status, "open", "opening the link answers nothing");
  assert.equal((await s.offer(one, { action: "counter", rate: "abc" }))[0], 422); assert.equal((await s.offer(one, { action: "counter", rate: "1300" }))[0], 422);
  const [, back] = await s.offer(one, { action: "counter", rate: "$1,400" }); assert.deepEqual([back.state, back.reply], ["countered", "$1,400"]);
  const a = s.sent.at(-1).message; assert.match(a.subject, /^\$1,400 counter-offer from .* \(we offered \$1,300\)/); assert.deepEqual(a.toRecipients.map((x) => x.emailAddress.address), ["previn@swiftlinkusa.com", "preston@swiftlinkusa.com"]); assert.match(a.body.content, /cover\.html\?load=7/); assert.ok(!a.body.content.includes("<b>FREIGHT</b>"));
  let d = await s.read(); assert.deepEqual([d.bids[0].rate_cents, d.bids[0].phone, d.bids[0].eta_pickup], [140000, "2485550100", "Today 3pm"]);
  await s.counter(1350); const two = s.link(), n = s.sent.length; assert.equal((await s.offer(one, { action: "accept" }))[1].state, "countered", "an answered offer can't be accepted later");
  assert.equal((await s.offer(two, { action: "accept" }))[1].state, "accepted"); await s.offer(two, { action: "accept" }); await s.offer(two, { action: "counter", rate: "1900" });
  d = await s.read(); assert.equal(d.bids.length, 3); assert.equal(d.bids[0].rate_cents, 135000); assert.deepEqual([d.counters.length, d.counters[0].status, d.counters[0].by], [1, "accepted", "previn@swiftlinkusa.com"]); assert.equal(d.counters[0].token, undefined);
  assert.equal(s.sent.length, n + 1); assert.match(s.sent.at(-1).message.subject, /^Accepted \$1,350: /); assert.match(s.sent.at(-1).message.body.content, /Nothing is booked yet/);
});
test("counter: refused when it makes no sense, sent once on a double click, and replaced by a newer one", async () => {
  const s = await bidding(), id = (await s.read()).bids[0].id;
  assert.equal((await s.counter(1450))[0], 409); assert.equal((await s.counter("x"))[0], 400); assert.equal((await s.counter(1300, 999))[0], 404); assert.equal((await s.counter(1300, id, "x@evil.com"))[0], 403); assert.equal(s.sent.length, 0);
  await s.counter(1300); await s.counter(1300); assert.equal(s.sent.length, 1); const old = s.link();
  await s.counter(1350); assert.equal((await s.offer(old))[1].state, "replaced"); assert.equal((await s.offer(old, { action: "accept" }))[1].state, "replaced"); assert.equal((await s.read()).bids.length, 1);
  await s.pub(s.bidToken, { ...offer, rate: "1500" }); assert.match((await s.counter(1300, id))[1].error, /just changed/);
  assert.equal((await s.offer("a".repeat(32)))[0], 404); assert.equal((await s.offer("nope"))[0], 404);
});
test("counter: a failed email leaves nothing behind; covering the load or deleting the bid ends the offer", async () => {
  const s = await bidding(), send = s.deps.sendMail; s.deps.sendMail = async () => { throw Error("mail down"); }; assert.equal((await s.counter(1300))[0], 502); assert.equal((await s.read()).counters.length, 0);
  s.deps.sendMail = send; await s.counter(1300); const t = s.link(); await s.staff("POST", "/close", { ref: "7" }); assert.equal((await s.offer(t, { action: "accept" }))[1].state, "withdrawn"); assert.equal((await s.counter(1200))[0], 409);
  await s.staff("POST", "/loads", { loads: [load] }); assert.equal((await s.offer(t))[1].state, "withdrawn", "reopening the load doesn't revive it"); await s.counter(1250); await s.staff("POST", "/delete", { id: (await s.read()).bids[0].id });
  assert.equal((await s.offer(s.link(), { action: "accept" }))[1].state, "withdrawn"); assert.equal((await s.read()).bids.length, 0);
});

test("live stamp: changes with every bid, counter-offer, answer and delete, and only then", async () => {
  const s = await bidding(), stamp = async () => (await (await s.staff("GET", "?version=1&refs=7")).json()).version, seen = new Set([await stamp()]), fresh = async () => { const v = await stamp(); assert.ok(!seen.has(v), v); seen.add(v); assert.equal(await stamp(), v); };
  await s.pub(s.bidToken, { ...offer, rate: "1440" }); await fresh(); await s.counter(1300); await fresh(); await s.offer(s.link()); await s.offer(s.link(), { action: "accept" }); await fresh();
  await s.staff("POST", "/delete", { id: (await s.read()).bids[0].id }); await fresh(); assert.equal((await (await s.staff("GET", "?version=1&refs=")).json()).version, "");
});
