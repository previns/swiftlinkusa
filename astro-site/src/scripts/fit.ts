// "Does it fit?": the carrier sets our pallets and their own freight on their truck. Tap to pick, turn or drag to move.
// The truck and their own freight are remembered for the next load; each load keeps its own layout (fit-pack.ts has the math).
import { arrange, LONG, problems, readPallets, stack, TRUCKS, truckFor, used, type Item, type Placed, type Truck } from "./fit-pack";

const KEY = "swiftlink-fit", NS = "http://www.w3.org/2000/svg";
type Saved = { truck?: string; mine?: Item[]; loads?: Record<string, { at: number; list: Placed[] }> };
const feet = (inches: number) => { const f = Math.floor(inches / 12 + 1e-6), i = Math.round(inches - f * 12); return i === 12 ? `${f + 1} ft` : i ? `${f} ft ${i} in` : `${f} ft`; };
const lbs = (n: number) => `${Math.round(n).toLocaleString("en-US")} lbs`;

export function fitPlanner(box: HTMLElement, truckPicked: () => string) {
  const q = <T extends Element = HTMLElement>(s: string) => box.querySelector<T>(s)!;
  const svg = q<SVGSVGElement>("svg"), picker = q<HTMLSelectElement>("[data-truck]"), add = q<HTMLFormElement>("form"), stackBox = q<HTMLInputElement>("[data-stack]");
  let token = "", ours: Item[] = [], missing = 0, canStack = false, mine: Item[] = [], list: Placed[] = [], truck: Truck = TRUCKS[0], sel = -1, saved: Saved = {};
  const read = (): Saved => { try { return JSON.parse(localStorage.getItem(KEY) || "{}") || {}; } catch { return {}; } };
  function keep() {
    saved = { ...read(), truck: truck.name, mine }; const loads = { ...saved.loads, [token]: { at: Date.now(), list } };
    saved.loads = Object.fromEntries(Object.entries(loads).sort((a, b) => b[1].at - a[1].at).slice(0, 12)); try { localStorage.setItem(KEY, JSON.stringify(saved)); } catch {}
  }
  const el = (tag: string, attrs: Record<string, string | number>, ...kids: Node[]) => { const n = document.createElementNS(NS, tag); for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v)); n.append(...kids); return n; };
  const words = (x: number, y: number, t: string, attrs: Record<string, string | number> = {}) => { const n = el("text", { x, y, ...attrs }); n.textContent = t; return n; };
  const freight = () => [...mine, ...(canStack && stackBox.checked ? stack(ours, truck.h) : ours)];
  function auto() { list = arrange(freight(), truck); sel = -1; draw(); keep(); }

  function draw() {
    const end = Math.max(truck.len, used(list) + 6), pad = 16, W = truck.w, bad = problems(list, truck);
    svg.setAttribute("viewBox", `${-pad} ${-pad - 6} ${end + pad * 2} ${W + pad * 2 + 24}`); svg.style.minWidth = `${Math.min(760, Math.round(end * 0.95))}px`;
    const mark = el("pattern", { id: "fit-mark", width: 150, height: 62, patternUnits: "userSpaceOnUse", patternTransform: "rotate(-18)" }, el("image", { href: "/img/swiftlink-logo-white.png", x: 12, y: 8, width: 104, height: 32, opacity: 0.16 }));
    const grid = el("pattern", { id: "fit-grid", width: 12, height: 12, patternUnits: "userSpaceOnUse" }, el("path", { d: "M12 0H0V12", fill: "none", stroke: "#5b7fb5", "stroke-opacity": 0.28, "stroke-width": 0.6 }));
    const g = el("g", {}), over = end > truck.len + 0.5;
    svg.replaceChildren(el("defs", {}, mark, grid), el("rect", { x: 0, y: 0, width: truck.len, height: W, rx: 2, fill: "#12294d" }), el("rect", { x: 0, y: 0, width: truck.len, height: W, rx: 2, fill: "url(#fit-grid)", stroke: "#ffd34d", "stroke-width": 2 }),
      words(0, -6, "NOSE", { fill: "#c6d5ec", "font-size": 9 }), words(truck.len, -6, "DOORS", { fill: "#c6d5ec", "font-size": 9, "text-anchor": "end" }), g);
    list.forEach((p, i) => {
      const wrong = bad.overlap.has(i) || bad.out.has(i) || bad.tall.has(i), name = `${p.mine ? "Your freight" : "This load"}, ${p.l} by ${p.w}${p.h ? ` by ${p.h}` : ""} inches${p.high > 1 ? ", two high" : ""}, ${feet(p.x)} from the nose${wrong ? ", in the way" : ""}`;
      const size = Math.max(5, Math.min(11, (p.l - 5) / 5.2, p.w / 3.2)), n = el("g", { class: "fit-item", "data-i": i, tabindex: 0, role: "button", "aria-label": name, "aria-pressed": String(i === sel) },
        el("rect", { x: p.x + 0.8, y: p.y + 0.8, width: Math.max(1, p.l - 1.6), height: Math.max(1, p.w - 1.6), rx: 2, fill: wrong ? "#e5484d" : p.mine ? "#2f7df6" : "#e0a912", stroke: i === sel ? "#ffffff" : wrong ? "#ffb3b5" : p.mine ? "#a9cbff" : "#ffe48a", "stroke-width": i === sel ? 2.6 : 1.2 }),
        words(p.x + p.l / 2, p.y + p.w / 2 + size * 0.35, `${p.l}×${p.w}`, { "font-size": size, "text-anchor": "middle", fill: wrong || p.mine ? "#ffffff" : "#14213a", "font-weight": 700 }));
      if (p.high > 1) n.append(words(p.x + p.l / 2, p.y + p.w / 2 + size * 1.5, "2 high", { "font-size": size * 0.8, "text-anchor": "middle", fill: "#14213a", "font-weight": 600 }));
      g.append(n);
    });
    svg.append(el("rect", { x: 0, y: 0, width: end, height: W, fill: "url(#fit-mark)", "pointer-events": "none" }));
    if (over) svg.append(el("line", { x1: truck.len, y1: -4, x2: truck.len, y2: W + 4, stroke: "#ff6b6b", "stroke-width": 3 }));
    const step = truck.len > 360 ? 60 : 24; for (let x = 0; x <= truck.len; x += step) svg.append(el("line", { x1: x, y1: W + 4, x2: x, y2: W + 9, stroke: "#c6d5ec", "stroke-width": 1 }), words(x, W + 19, `${x / 12}′`, { fill: "#c6d5ec", "font-size": 9, "text-anchor": "middle" }));
    verdict(bad); q("[data-tools]").classList.toggle("invisible", sel < 0); q("[data-remove]").classList.toggle("hidden", !list[sel]?.mine);
    q("[data-yours]").replaceChildren(...groups().map(([label, n, key]) => { const b = document.createElement("button"); b.type = "button"; b.dataset.key = key; b.className = "rounded-full border border-slate-700 px-3 py-1.5 text-sm text-slate-200 hover:border-red-400"; b.textContent = `${n} × ${label}  ✕`; b.setAttribute("aria-label", `Remove your ${n} pallets, ${label}`); return b; }));
  }
  const keyOf = (m: Item) => [m.l, m.w, m.h, m.lb].join();
  function groups(): [string, number, string][] { const by = new Map<string, [string, number, string]>(); for (const m of mine) { const k = keyOf(m), g = by.get(k); if (g) g[1]++; else by.set(k, [`${m.l}×${m.w}${m.h ? `×${m.h}` : ""} in${m.lb ? `, ${lbs(m.lb)}` : ""}`, 1, k]); } return [...by.values()]; }
  function verdict(bad: ReturnType<typeof problems>) {
    const out = q("[data-verdict]"), sub = q("[data-sub]"), n = bad.overlap.size + bad.out.size + bad.tall.size, end = used(list), weight = list.reduce((s, p) => s + p.lb * p.high, 0), notes: string[] = [];
    if (!n) { out.textContent = `✓ It fits. ${feet(Math.max(0, truck.len - end))} left at the doors.`; notes.push(`Uses ${feet(end)} of ${feet(truck.len)}`); }
    else {
      const why = [bad.tall.size && `${bad.tall.size} too tall for ${truck.h} in inside`, bad.out.size && (end > truck.len ? `${bad.out.size} past the doors, ${feet(end - truck.len)} over` : `${bad.out.size} outside the truck`), bad.overlap.size && `${bad.overlap.size} overlapping`].filter(Boolean);
      out.textContent = `✕ Not like this: ${why.join("; ")}.`; if (bad.overlap.size) notes.push("Move the red pallets apart, or press Arrange for me");
    }
    out.className = `text-base font-bold ${n ? "text-red-400" : "text-emerald-400"}`;
    if (weight) notes.push(`${lbs(weight)} total${weight > truck.lb ? `, more than the usual ${lbs(truck.lb)} for this truck. Check yours` : ""}`);
    if (missing) notes.push(`${missing} pallet${missing === 1 ? " has" : "s have"} no size, so ${missing === 1 ? "it isn't" : "they aren't"} shown`);
    if (list.some((p) => !p.h)) notes.push("Some heights are missing, so check those yourself");
    sub.textContent = notes.join(". ") + ".";
  }

  // ---------- moving, turning, removing
  const snap = (v: number, to: number[], near = 4) => to.reduce((b, c) => (Math.abs(c - v) <= near && Math.abs(c - v) < Math.abs(b - v) ? c : b), Infinity);
  function drop(i: number, x: number, y: number, near = 4) {
    const p = list[i], rest = list.filter((_, j) => j !== i), sx = snap(x, [0, truck.len - p.l, ...rest.flatMap((o) => [o.x + o.l, o.x - p.l, o.x])], near), sy = snap(y, [0, truck.w - p.w, ...rest.flatMap((o) => [o.y + o.w, o.y - p.w, o.y])], near);
    p.x = Math.max(0, Math.round((sx === Infinity ? x : sx) * 10) / 10); p.y = Math.max(0, Math.min(Math.max(0, truck.w - p.w), Math.round((sy === Infinity ? y : sy) * 10) / 10));
  }
  function turn() {
    const p = list[sel]; if (!p) return;
    if (p.l >= LONG && p.l >= p.w) { const s = q("[data-sub]"); s.textContent = `Pallets ${LONG} inches or longer ride lengthwise, so a pallet jack can get under them.`; return; }
    const cx = p.x + p.l / 2, cy = p.y + p.w / 2; [p.l, p.w] = [p.w, p.l]; drop(sel, cx - p.l / 2, cy - p.w / 2, 7); draw(); keep(); focus(); }
  function remove() { const p = list[sel]; if (!p?.mine) return; const k = keyOf(p), i = mine.findIndex((m) => keyOf(m) === k || keyOf({ ...m, l: m.w, w: m.l }) === k); if (i >= 0) mine.splice(i, 1); list.splice(sel, 1); sel = -1; draw(); keep(); }
  const focus = () => svg.querySelector<SVGElement>(`[data-i="${sel}"]`)?.focus({ preventScroll: true });
  let drag: { i: number; x: number; y: number; k: number; moved: boolean; was: boolean; node: SVGElement } | null = null;
  svg.addEventListener("pointerdown", (e) => {
    const node = (e.target as Element).closest<SVGElement>(".fit-item"); if (!node || e.button) { if (sel >= 0) { sel = -1; draw(); } return; }
    e.preventDefault(); const i = Number(node.dataset.i), was = sel === i; sel = i; draw(); drag = { i, x: e.clientX, y: e.clientY, k: 1 / (svg.getScreenCTM()?.a || 1), moved: false, was, node: svg.querySelector<SVGElement>(`[data-i="${i}"]`)! }; drag.node.parentNode!.append(drag.node); svg.setPointerCapture(e.pointerId);
  });
  svg.addEventListener("pointermove", (e) => { if (!drag) return; const dx = e.clientX - drag.x, dy = e.clientY - drag.y; if (!drag.moved && Math.hypot(dx, dy) < 5) return; drag.moved = true; drag.node.setAttribute("transform", `translate(${dx * drag.k} ${dy * drag.k})`); });
  svg.addEventListener("pointerup", (e) => { if (!drag) return; const d = drag; drag = null; if (d.moved) { drop(d.i, list[d.i].x + (e.clientX - d.x) * d.k, list[d.i].y + (e.clientY - d.y) * d.k); draw(); keep(); focus(); } else if (d.was) turn(); else focus(); });
  svg.addEventListener("pointercancel", () => { drag = null; draw(); });
  svg.addEventListener("focusin", (e) => { const n = (e.target as Element).closest<SVGElement>(".fit-item"); if (n && Number(n.dataset.i) !== sel && !drag) { sel = Number(n.dataset.i); draw(); focus(); } });
  svg.addEventListener("keydown", (e) => {
    const p = list[sel], far = e.shiftKey ? 12 : 1, by = ({ ArrowLeft: [-far, 0], ArrowRight: [far, 0], ArrowUp: [0, -far], ArrowDown: [0, far] } as Record<string, number[]>)[e.key]; if (!p) return;
    if (by) { e.preventDefault(); drop(sel, p.x + by[0], p.y + by[1], 0); draw(); keep(); focus(); } else if (/^(r|enter| )$/i.test(e.key)) { e.preventDefault(); turn(); } else if (/^(delete|backspace)$/i.test(e.key) && p.mine) { e.preventDefault(); remove(); }
  });
  q<HTMLButtonElement>("[data-turn]").onclick = turn; q<HTMLButtonElement>("[data-remove]").onclick = remove; q<HTMLButtonElement>("[data-auto]").onclick = auto; stackBox.onchange = auto;
  picker.replaceChildren(...TRUCKS.map((t) => new Option(t.name, t.name))); picker.onchange = () => { truck = TRUCKS.find((t) => t.name === picker.value)!; auto(); };
  q("[data-yours]").addEventListener("click", (e) => { const k = (e.target as HTMLElement).closest<HTMLElement>("[data-key]")?.dataset.key; if (!k) return; mine = mine.filter((m) => keyOf(m) !== k); auto(); });
  add.addEventListener("submit", (e) => {
    e.preventDefault(); const f = new FormData(add), num = (k: string) => Number(String(f.get(k) ?? "").replace(/[^\d.]/g, "")) || 0, n = Math.min(30, Math.floor(num("qty"))), [l, w, h, lb] = [num("l"), num("w"), num("h"), num("lb")], err = q("[data-error]");
    const bad = !n ? "Enter how many pallets." : !(l >= 6 && w >= 6 && l <= 700 && w <= 700) ? "Enter the length and width in inches." : h > 200 ? "Check the height in inches." : mine.length + n > 60 ? "That's more pallets than this can hold." : ""; err.textContent = bad; err.classList.toggle("hidden", !bad); if (bad) return;
    for (let i = 0; i < n; i++) mine.push({ l, w, h, lb, mine: true, high: 1 }); auto();
  });

  /** Sets up a load. Returns false when it has no pallet sizes to place. */
  function open(t: string, d: { rows: { label: string; lines: string[] }[]; equipment: string }): boolean {
    const p = readPallets(d.rows), said = d.rows.find((r) => /^stacking$/i.test(r.label))?.lines.join(" ") ?? ""; token = t; ours = p.items; missing = p.missing; sel = -1; if (!ours.length) return false;
    canStack = /stack/i.test(said) && !/\b(non|not|no|don'?t)\b|non-?stack/i.test(said); stackBox.checked = canStack; stackBox.closest("label")!.classList.toggle("hidden", !canStack);
    saved = read(); const ok = (x: any) => x && x.l > 0 && x.w > 0; mine = Array.isArray(saved.mine) ? saved.mine.filter(ok).slice(0, 60) : [];
    const chosen = truckPicked(); truck = (!chosen && TRUCKS.find((x) => x.name === saved.truck)) || truckFor(chosen || d.equipment); picker.value = truck.name;
    // A saved layout is only good while it still holds exactly this load's pallets and their own freight.
    const sig = (a: Item[]) => a.flatMap((i) => Array(i.high || 1).fill([Math.min(i.l, i.w), Math.max(i.l, i.w), i.h, i.mine].join())).sort().join("|"), old = saved.loads?.[t]?.list;
    if (Array.isArray(old) && old.every(ok) && sig(old) === sig([...mine, ...ours]) && saved.truck === truck.name) { list = old; draw(); } else auto(); return true;
  }
  /** The carrier picked a truck on the bid form: use it here too. */
  function useTruck(name: string) { if (!name || !ours.length) return; const t = truckFor(name); if (t.name !== truck.name && !truck.name.toLowerCase().startsWith(name.toLowerCase())) { truck = t; picker.value = t.name; auto(); } }
  return { open, useTruck };
}
