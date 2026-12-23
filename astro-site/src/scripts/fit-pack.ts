// The arithmetic behind "Does it fit?": reading a load's pallets, and finding the shortest layout. All sizes in inches;
// x runs from the nose to the doors, y from the driver's side. No page code here, so it can be tested on its own.
export type Truck = { name: string; len: number; w: number; h: number; lb: number };
export type Item = { l: number; w: number; h: number; lb: number; mine: boolean; high: number };
export type Placed = Item & { x: number; y: number };

// Same sizes as the Quote Email Builder's load diagram. lb is a usual payload, only used for a heads-up.
export const TRUCKS: Truck[] = [
  { name: "Dry van 53′", len: 636, w: 98, h: 108, lb: 45000 }, { name: "Dry van 48′", len: 576, w: 98, h: 108, lb: 46000 }, { name: "Reefer 53′", len: 636, w: 98, h: 100, lb: 43500 },
  { name: "Straight truck 26′", len: 312, w: 96, h: 96, lb: 10000 }, { name: "Straight truck 24′", len: 288, w: 96, h: 96, lb: 10000 }, { name: "Straight truck 16′", len: 192, w: 92, h: 84, lb: 5000 },
  { name: "Sprinter van", len: 168, w: 53, h: 75, lb: 3500 }, { name: "Cargo van", len: 120, w: 52, h: 53, lb: 3000 },
  { name: "Flatbed 48′", len: 576, w: 102, h: 102, lb: 48000 }, { name: "Flatbed 53′", len: 636, w: 102, h: 102, lb: 47000 }, { name: "Step deck 48′", len: 576, w: 102, h: 120, lb: 47000 }, { name: "Conestoga 53′", len: 636, w: 100, h: 96, lb: 44000 }, { name: "Hotshot 40′", len: 480, w: 102, h: 102, lb: 16500 },
];
/** This long or longer always rides lengthwise: turned across the truck, a pallet jack can't get into it. */
export const LONG = 96;

/** The first truck that goes with a load's equipment, or with the truck the carrier picked on the bid form. */
export function truckFor(text: string): Truck {
  const t = text.toLowerCase(), find = (name: string) => TRUCKS.find((x) => x.name.startsWith(name))!;
  for (const [re, name] of [[/dry van/, "Dry van 53"], [/straight/, "Straight truck 26"], [/reefer/, "Reefer"], [/step/, "Step deck"], [/conestoga/, "Conestoga"], [/hotshot/, "Hotshot"], [/flatbed/, "Flatbed 48"], [/sprinter/, "Sprinter"], [/cargo van/, "Cargo van"]] as const) if (re.test(t)) return find(name);
  return TRUCKS[0];
}

/** "2 · 48×40×60 in · 900 lbs each" lines from the load, one entry per pallet. missing: pallets whose size we don't have. */
export function readPallets(rows: { label: string; lines: string[] }[]): { items: Item[]; missing: number } {
  const lines = rows.find((r) => /^pallets$/i.test(r.label))?.lines ?? [], items: Item[] = []; let missing = 0;
  for (const line of lines) {
    if (/^\d+ total$/i.test(line)) continue;
    const q = Math.min(60, Number(line.match(/^(\d+)/)?.[1]) || 0), d = line.match(/([\d.]+|\?)\s*[x×]\s*([\d.]+|\?)\s*[x×]\s*([\d.]+|\?)\s*in/i), lb = Number(line.match(/([\d,.]+)\s*lbs/)?.[1]?.replace(/,/g, "")) || 0;
    const [l, w, h] = d ? d.slice(1, 4).map(Number) : [0, 0, 0];
    if (!(l > 0 && w > 0)) { missing += q || 1; continue; }
    for (let i = 0; i < q && items.length < 80; i++) items.push({ l, w, h: h || 0, lb, mine: false, high: 1 });
  }
  return { items, missing };
}
/** Pairs of the same pallet, two high, when both clear the roof. An odd one stays on the floor. */
export function stack(items: Item[], roof: number): Item[] {
  const out: Item[] = [], open = new Map<string, Item>();
  for (const it of items) {
    const key = [it.l, it.w, it.h, it.lb].join(), below = open.get(key);
    if (it.mine || !it.h || it.h * 2 > roof) out.push({ ...it }); else if (below) { below.high = 2; open.delete(key); } else { const x = { ...it }; open.set(key, x); out.push(x); }
  }
  return out;
}

const hits = (a: Placed, b: Placed) => Math.min(a.x + a.l, b.x + b.l) - Math.max(a.x, b.x) > 0.5 && Math.min(a.y + a.w, b.y + b.w) - Math.max(a.y, b.y) > 0.5;
/** Which pallets are in the way of each other, stick out, or are too tall. */
export function problems(list: Placed[], t: Truck) {
  const overlap = new Set<number>(), out = new Set<number>(), tall = new Set<number>();
  list.forEach((a, i) => { if (a.x < -0.5 || a.y < -0.5 || a.x + a.l > t.len + 0.5 || a.y + a.w > t.w + 0.5) out.add(i); if (a.h * a.high > t.h) tall.add(i); for (let j = i + 1; j < list.length; j++) if (hits(a, list[j])) { overlap.add(i); overlap.add(j); } });
  return { overlap, out, tall };
}
export const used = (list: Placed[]) => list.reduce((m, p) => Math.max(m, p.x + p.l), 0);

// Puts each pallet at the first open corner toward the nose. turn: which ways round a pallet may go.
function place(items: Item[], W: number, turn: "both" | "as" | "across"): Placed[] {
  const done: Placed[] = [];
  for (const it of items) {
    let best: Placed | null = null; const ways: [number, number][] = Math.max(it.l, it.w) >= LONG ? [[Math.max(it.l, it.w), Math.min(it.l, it.w)]] : turn === "as" ? [[it.l, it.w]] : turn === "across" ? [[it.w, it.l]] : [[it.l, it.w], [it.w, it.l]];
    const fits = ways.filter(([, w]) => w <= W), tries = fits.length || Math.max(it.l, it.w) >= LONG ? fits : ([[it.l, it.w], [it.w, it.l]] as [number, number][]).filter(([, w]) => w <= W);
    const xs = [...new Set([0, ...done.map((d) => d.x + d.l)])].sort((a, b) => a - b), ys = [...new Set([0, ...done.map((d) => d.y + d.w)])].sort((a, b) => a - b);
    for (const [l, w] of tries) for (const x of xs) { if (best && x + l > best.x + best.l) break; for (const y of ys) { if (y + w > W + 0.01) break; const p = { ...it, l, w, x, y }; if (best && x + l === best.x + best.l && y >= best.y) continue; if (!done.some((d) => hits(p, d))) { best = p; break; } } }
    // Wider than the truck either way round: set it down past everything, where it shows as sticking out.
    done.push(best ?? { ...it, l: Math.max(it.l, it.w), w: Math.min(it.l, it.w), x: used(done), y: 0 });
  }
  return done;
}
/** The shortest of several ways to load. The carrier's own freight keeps to the nose, since it is already on the truck. */
export function arrange(items: Item[], t: Truck): Placed[] {
  const mine = items.filter((i) => i.mine), load = items.filter((i) => !i.mine), area = (a: Item, b: Item) => b.l * b.w - a.l * a.w, long = (a: Item, b: Item) => Math.max(b.l, b.w) - Math.max(a.l, a.w);
  let best: Placed[] | null = null, score = Infinity;
  for (const turn of ["as", "across", "both"] as const) for (const sort of [null, area, long]) {
    const list = place(sort ? [...[...mine].sort(sort), ...[...load].sort(sort)] : [...mine, ...load], t.w, turn), s = used(list) + problems(list, t).out.size * 1e4;
    if (s < score - 0.01) { best = list; score = s; }
  }
  return best ?? [];
}
