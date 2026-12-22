import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { internalBids, publicBids, parseBid, bidMessage } from "../src/bids.js";

const SITE = "https://www.swiftlinkusa.com", KEY = "k".repeat(64);
function setup() {
  const raw = new DatabaseSync(":memory:"), stmt = (sql, a = []) => ({ bind: (...b) => stmt(sql, b), first: async () => raw.prepare(sql).get(...a) ?? null, all: async () => ({ results: raw.prepare(sql).all(...a) }), run: async () => ({ meta: raw.prepare(sql).run(...a) }) });
  let clock = Date.parse("2026-12-22T15:00:00Z"); const sent = [];
  const env = { RATECONS: { prepare: (s) => stmt(s), batch: async (l) => { for (const s of l) await s.run(); } }, RATECON_KEY: KEY }, deps = { now: () => clock, sendMail: async (_e, m) => sent.push(m), verifyHuman: async () => null };
  const staff = (method, path, body, key = KEY, who = "rio@swiftlinkusa.com") => internalBids(new Request("https://forms.swiftlinkusa.com/internal/bids" + path, { method, headers: { Authorization: "Bearer " + key, "X-Employee-Email": who }, ...(body ? { body: JSON.stringify(body) } : {}) }), env, deps);
  const pub = (token, fields) => { let body; if (fields) { body = new FormData(); for (const [k, v] of Object.entries(fields)) body.set(k, v); } return publicBids(new Request("https://forms.swiftlinkusa.com/bids/" + token, { method: fields ? "POST" : "GET", body }), env, deps, SITE); };
  return { env, deps, sent, staff, pub, advance: (ms) => (clock += ms) };
}
const load = { ref: "7", by: "preston@swiftlinkusa.com", lane: "Libertyville, IL → Clinton, PA", load: "Full Truck Load", equipment: "Dry Van", miles: "470 mi", rows: [{ label: "Pickup", lines: ["Tomorrow"] }, { label: "Reference", lines: ["CUSTOMER-PO"] }] };
const offer = { company: "Acme <b>Freight</b>", mc: "MC-0123456", name: "Dana Lee", phone: "+1 (248) 555-0100", email: "Dana@Acme.com", rate: "$1,450", available: "Gary, IN", note: "" };

test("publish, bid, notify the owner, read it back", async () => {
  const s = setup(), { links } = await (await s.staff("POST", "/loads", { loads: [load] })).json(), token = links["7"].split("#")[1];
  const shown = await (await s.pub(token)).json();
  assert.equal(shown.open, true); assert.ok(!JSON.stringify(shown).includes("CUSTOMER-PO") && !JSON.stringify(shown).includes("preston"), "nothing internal");
  assert.equal((await s.pub(token, offer)).status, 200);
  const m = s.sent[0].message; assert.equal(m.toRecipients[0].emailAddress.address, "preston@swiftlinkusa.com"); assert.equal(m.ccRecipients[0].emailAddress.address, "info@swiftlinkusa.com"); assert.equal(m.replyTo[0].emailAddress.address, "dana@acme.com"); assert.ok(!m.body.content.includes("<b>Freight</b>"));
  const { bids } = await (await s.staff("GET", "?refs=7,8")).json(); assert.equal(bids.length, 1); assert.equal(bids[0].mc, "123456"); assert.equal(bids[0].rate_cents, 145000); assert.equal(bids[0].ip, undefined);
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
  for (const bad of [{ company: "" }, { mc: "none" }, { phone: "123" }, { email: "x" }, { rate: "abc" }, { rate: "5" }, { rate: "-900" }]) { const f = new FormData(); for (const [k, v] of Object.entries({ ...offer, ...bad })) f.set(k, v); assert.ok(parseBid(f).error, JSON.stringify(bad)); }
});
test("a load posted by the team inbox gets one copy of the alert, not two", () => {
  const bid = { company: "A", mc: "1234", name: "B", phone: "2485550100", email: "a@b.com", rate_cents: 100000 };
  assert.equal(bidMessage({ posted_by: "info@swiftlinkusa.com" }, { lane: "A" }, bid).message.ccRecipients, undefined);
});
