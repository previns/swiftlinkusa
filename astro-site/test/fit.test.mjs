// Run with: npx esbuild src/scripts/fit-pack.ts --format=esm --outfile=/tmp/fit-pack.mjs && node --test test/fit.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
const { arrange, problems, readPallets, stack, TRUCKS, truckFor, used } = await import(process.env.FIT_PACK || "/tmp/fit-pack.mjs");
const T = (n) => TRUCKS.find((t) => t.name.startsWith(n)), many = (n, l, w, h = 48, mine = false) => Array.from({ length: n }, () => ({ l, w, h, lb: 0, mine, high: 1 }));
const clean = (list, t) => { const p = problems(list, t); return p.overlap.size + p.out.size + p.tall.size === 0; };
test("reads pallets the way the load page writes them", () => {
  const r = readPallets([{ label: "Pallets", lines: ["4 total", "1 · 105×42×75 in · 815 lbs", "2 · 48x40x60 in · 1,900 lbs each", "1 · ?×40×60 in", "3"] }]);
  assert.deepEqual(r.items.map((i) => [i.l, i.w, i.h, i.lb]), [[105, 42, 75, 815], [48, 40, 60, 1900], [48, 40, 60, 1900]]); assert.equal(r.missing, 4); assert.equal(readPallets([]).items.length, 0);
});
test("known answers", () => {
  const v = T("Dry van 53"); let a = arrange(many(26, 48, 40), v); assert.ok(clean(a, v)); assert.ok(used(a) <= 624, "26 standard pallets, straight or better: " + used(a));
  a = arrange(many(30, 48, 40), v); assert.ok(clean(a, v), "30 pallets turned sideways fit a 53"); assert.equal(used(a), 600);
  assert.ok(!clean(arrange(many(40, 48, 40), v), v)); assert.equal(used(arrange(many(6, 48, 40), v)), 120, "same 10 ft the builder shows");
  assert.ok(!clean(arrange(many(1, 48, 40, 110), v), v), "too tall"); assert.ok(!clean(arrange(many(1, 120, 110), v), v), "too wide either way");
  assert.ok(clean(arrange(many(1, 40, 60), T("Cargo")), T("Cargo")), "turned to get through");
});
test("the carrier's freight stays at the nose, nothing overlaps, nothing is lost", () => {
  let seed = 7; const rnd = (a, b) => a + ((seed = (seed * 48271) % 2147483647) % (b - a + 1));
  for (let k = 0; k < 150; k++) { const t = TRUCKS[k % TRUCKS.length], items = Array.from({ length: rnd(1, 22) }, (_, i) => ({ l: rnd(20, 60), w: rnd(20, 50), h: 40, lb: 0, mine: i % 3 === 0, high: 1 })), a = arrange(items, t); assert.equal(a.length, items.length); assert.equal(problems(a, t).overlap.size, 0, "run " + k); assert.ok(a.every((p) => p.x >= 0 && p.y >= 0)); }
  const a = arrange([...many(4, 48, 40), ...many(2, 48, 40, 48, true)], T("Dry van 53")); assert.equal(Math.min(...a.filter((p) => p.mine).map((p) => p.x)), 0);
});
test("two high only when both clear the roof", () => { assert.deepEqual(stack(many(5, 48, 40, 50), 108).map((i) => i.high), [2, 2, 1]); assert.equal(stack(many(4, 48, 40, 60), 108).length, 4); });
test("trucks", () => { assert.equal(truckFor("Dry Van / Reefer").name, "Dry van 53′"); assert.equal(truckFor("Straight truck, reefer").name, "Straight truck 26′"); assert.equal(truckFor("Sprinter / Cargo Van").name, "Sprinter van"); });
test("96 in and longer rides lengthwise", () => {
  const v = T("Dry van 53"); for (const [l, w] of [[96, 48], [48, 96], [120, 40], [72, 97]]) { const a = arrange([...many(3, l, w), ...many(6, 48, 40)], v); assert.ok(a.filter((p) => Math.max(p.l, p.w) >= 96).every((p) => p.l >= p.w), `${l}x${w}`); assert.ok(clean(a, v)); }
  assert.equal(used(arrange(many(2, 96, 48), v)), 96, "two side by side"); assert.equal(used(arrange([...many(1, 96, 48), ...many(2, 48, 48)], v)), 96, "short ones sit beside the long one");
});
