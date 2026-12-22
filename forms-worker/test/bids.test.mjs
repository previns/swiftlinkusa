import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { internalBids, publicBids, publicBoard, parseBid, bidMessage, lookupMc } from "../src/bids.js";

const SITE = "https://www.swiftlinkusa.com", KEY = "k".repeat(64);
function setup() {
  const raw = new DatabaseSync(":memory:"), stmt = (sql, a = []) => ({ bind: (...b) => stmt(sql, b), first: async () => raw.prepare(sql).get(...a) ?? null, all: async () => ({ results: raw.prepare(sql).all(...a) }), run: async () => ({ meta: raw.prepare(sql).run(...a) }) });
  let clock = Date.parse("2026-12-22T15:00:00Z"); const sent = [];
  const env = { RATECONS: { prepare: (s) => stmt(s), batch: async (l) => { for (const s of l) await s.run(); } }, RATECON_KEY: KEY }, deps = { now: () => clock, sendMail: async (_e, m) => sent.push(m), verifyHuman: async () => null, asked: [], fetch: async (u) => { deps.asked.push(String(u)); if (deps.down) throw Error("down"); return Response.json(/123456/.test(decodeURIComponent(u)) ? [{ legal_name: "ACME <b>FREIGHT</b> LLC", phy_city: "Gary", phy_state: "IN" }] : []); } };
  const staff = (method, path, body, key = KEY, who = "rio@swiftlinkusa.com") => internalBids(new Request("https://forms.swiftlinkusa.com/internal/bids" + path, { method, headers: { Authorization: "Bearer " + key, "X-Employee-Email": who }, ...(body ? { body: JSON.stringify(body) } : {}) }), env, deps);
  const pub = (token, fields) => { let body; if (fields) { body = new FormData(); for (const [k, v] of Object.entries(fields)) body.set(k, v); } return publicBids(new Request("https://forms.swiftlinkusa.com/bids/" + token, { method: fields ? "POST" : "GET", body }), env, deps, SITE); };
  return { env, deps, sent, staff, pub, advance: (ms) => (clock += ms) };
}
const load = { ref: "7", by: "preston@swiftlinkusa.com", lane: "Libertyville, IL → Clinton, PA", load: "Full Truck Load", equipment: "Dry Van", miles: "470 mi", rows: [{ label: "Pickup", lines: ["Tomorrow"] }, { label: "Reference", lines: ["CUSTOMER-PO"] }] };
const offer = { mc: "MC-0123456", contact: "Dana@Acme.com", rate: "$1,450", location: "Gary, IN", eta_pickup: "Today 3pm", eta_delivery: "Tomorrow 9am", company: "Lies Inc" };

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
  for (const bad of [{ mc: "none" }, { contact: "" }, { contact: "123" }, { contact: "x@" }, { rate: "abc" }, { rate: "5" }, { rate: "-900" }]) { const f = new FormData(); for (const [k, v] of Object.entries({ ...offer, ...bad })) f.set(k, v); assert.ok(parseBid(f).error, JSON.stringify(bad)); }
});
test("a load posted by the team inbox gets one copy of the alert, not two", () => {
  const bid = { company: "A", mc: "1234", name: "B", phone: "2485550100", email: "a@b.com", rate_cents: 100000 };
  assert.equal(bidMessage({ posted_by: "info@swiftlinkusa.com" }, { lane: "A" }, bid).message.ccRecipients, undefined);
});
test("one contact box takes a phone or an email; pages opened before the change still work", () => {
  const parse = (o) => { const f = new FormData(); for (const [k, v] of Object.entries(o)) f.set(k, v); return parseBid(f).bid; };
  assert.equal(parse({ ...offer, contact: "+1 (248) 555-0100" }).phone, "2485550100"); assert.equal(parse(offer).email, "dana@acme.com");
  const old = parse({ rate: "900", mc: "1234", phone: "2485550100", email: "A@b.com", available: "Gary" }); assert.deepEqual([old.phone, old.email, old.available], ["2485550100", "a@b.com", "Gary"]);
  assert.equal(bidMessage({ posted_by: "p@swiftlinkusa.com" }, { lane: "A" }, { ...parse({ ...offer, contact: "2485550100" }), company: "X" }).message.replyTo, undefined);
});
test("company lookup: cached, needs an open load's link, and FMCSA being down never blocks a bid", async () => {
  const s = setup(), token = (await (await s.staff("POST", "/loads", { loads: [load] })).json()).links["7"].split("#")[1];
  assert.equal((await (await s.pub(token + "/mc/123456")).json()).place, "Gary, IN"); await s.pub(token + "/mc/0123456"); assert.equal(s.deps.asked.length, 1);
  assert.equal((await (await s.pub(token + "/mc/777777")).json()).name, ""); assert.equal((await s.pub("a".repeat(32) + "/mc/123456")).status, 404);
  s.deps.down = true; assert.equal((await (await s.pub(token + "/mc/888888")).json()).name, null);
  assert.equal((await s.pub(token, { ...offer, mc: "888888" })).status, 200); assert.equal((await (await s.staff("GET", "?refs=7")).json()).bids[0].company, "MC 888888");
  s.env.SUBMIT_LIMIT = { limit: async () => ({ success: false }) }; s.deps.down = false; assert.equal((await (await s.pub(token + "/mc/999999")).json()).name, null);
});
test("public load board: only loads marked public, nothing sensitive, stale and covered ones drop off, and bids work from it", async () => {
  const s = setup(), T = (n) => new Date(Date.parse("2026-12-22T15:00:00Z") + n * 3_600_000).toISOString(), board = async () => (await (await publicBoard(null, s.env, s.deps, SITE)).json()).loads;
  const rows = [{ label: "Pickup", lines: ["Tomorrow 8-3"] }, { label: "Stop 1 (delivery)", lines: ["Gary, IN 46402", "Noon"] }, { label: "Commodity", lines: ["Copper coils"] }, { label: "Total weight", lines: ["40,000 lbs"] }, { label: "Notes", lines: ["Ask for Bath Concepts"] }];
  const pub = { ...load, lane: "Libertyville, IL 60048 → Toronto, ON M5V 2T6", rows, public: true, posted: T(-1) };
  const { links } = await (await s.staff("POST", "/loads", { loads: [pub, { ...load, ref: "8", posted: T(-1) }, { ...pub, ref: "9", posted: T(-80) }] })).json();
  const [one, ...rest] = await board(); assert.equal(rest.length, 0); assert.equal(one.lane, "Libertyville, IL → Toronto, ON"); assert.equal(one.weight, "40,000 lbs");
  assert.ok(!links["7"].includes(one.id), "the board never exposes the emailed link");
  const seen = await (await s.pub(one.id)).json(); assert.ok(!/Copper|Bath|60048|46402|M5V/.test(JSON.stringify(seen)), JSON.stringify(seen)); assert.equal((await (await s.pub(links["7"].split("#")[1])).json()).rows.length, 5);
  assert.equal((await s.pub(one.id, offer)).status, 200); assert.equal((await (await s.staff("GET", "?refs=7")).json()).bids.length, 1); assert.match(s.sent[0].message.subject, /60048/, "staff get the full lane");
  await s.staff("POST", "/loads", { loads: [{ ...pub, public: false }] }); assert.equal((await board()).length, 0); assert.equal((await s.pub(one.id)).status, 404); assert.equal((await s.pub(links["7"].split("#")[1])).status, 200);
  await s.staff("POST", "/loads", { loads: [pub] }); assert.equal((await board())[0].id, one.id); await s.staff("POST", "/close", { ref: "7" }); assert.equal((await board()).length, 0);
});
