// Fills in LoadView.astro: a load's details, map, diagram and the form to bid on it (forms-worker/src/bids.js).
import { mountFactor } from "./factor";
import { optionsFor } from "./equipment";
import { fitPlanner } from "./fit";

export function loadView(endpoint: string, onSent: (rate: string) => void, onFactor: (factor: string, pay: { text: string }) => void = () => {}) {
  // The board moves this view between boxes, so its parts are found from the view itself, not the document.
  const card = document.getElementById("bid-card")!, bar = document.getElementById("bid-bar")!, $ = (id: string) => (id === "bid-card" ? card : card.querySelector<HTMLElement>("#" + id)!);
  document.body.append(bar); // pinned to the screen, so it must not sit inside a box that hides or moves
  const form = $("bid-form") as HTMLFormElement, KEEP = "swiftlink-bid-carrier", KEPT = ["mc", "phone", "email"];
  let session = "", auth: Record<string, string> = {}, token = "", turn = 0;
  let asked = "", wait = 0;
  const input = (name: string) => form.elements.namedItem(name) as HTMLInputElement;
  // Map and diagram sit side by side on a computer; the planner takes the full width there. On a phone one shows at a time.
  let has: string[] = []; let view = "map"; const wide = matchMedia("(min-width: 768px)");
  const planner = fitPlanner($("bid-fit"), () => input("equipment").value);
  function views() {
    if (!has.includes(view)) view = ["map", "diagram", "fit"].find((x) => has.includes(x)) || "map";
    const pane = view === "fit" || !has.includes("diagram") ? "fit" : "diagram", truck = has.includes("diagram") || has.includes("fit"), map = has.includes("map"), full = pane === "fit" && truck;
    $("bid-views").classList.toggle("hidden", !has.length); $("bid-tabs").classList.toggle("hidden", has.length < 2); $("bid-tabs").classList.toggle("grid", has.length > 1);
    $("bid-panes").classList.toggle("md:flex", has.includes("diagram") && has.includes("fit")); $("bid-pics").classList.toggle("md:grid-cols-2", map && truck);
    const on = { map: map && (wide.matches || view === "map"), diagram: truck && (wide.matches || view !== "map") };
    for (const id of ["map", "diagram"] as const) { $("bid-" + id).classList.toggle("hidden", !on[id]); $("bid-" + id).classList.toggle("flex", on[id]); $("bid-" + id).classList.toggle("flex-col", on[id]); }
    for (const id of ["map", "diagram"]) $("bid-" + id).classList.toggle("md:col-span-2", full); $("bid-diagram").classList.toggle("md:order-first", full);
    $("bid-diagram").querySelector("a")!.classList.toggle("hidden", pane !== "diagram"); $("bid-fit").classList.toggle("hidden", pane !== "fit");
    card.querySelectorAll<HTMLElement>("[data-view]").forEach((b) => { b.classList.toggle("hidden", !has.includes(b.dataset.view!)); b.setAttribute("aria-pressed", String(b.dataset.view === view || (wide.matches && b.dataset.view === pane))); });
  }
  wide.addEventListener("change", views); for (const id of ["bid-tabs", "bid-panes"]) $(id).addEventListener("click", (e) => { const b = (e.target as HTMLElement).closest<HTMLElement>("[data-view]"); if (b) { view = b.dataset.view!; views(); } });
  // Phone: the button stays at the bottom until the form is on screen.
  let formSeen = false; const barShow = () => bar.classList.toggle("hidden", formSeen || !card.isConnected || card.classList.contains("hidden") || form.classList.contains("hidden"));
  new IntersectionObserver((x) => { formSeen = x[0].isIntersecting; barShow(); }, { rootMargin: "0px 0px -120px 0px" }).observe(form);
  bar.querySelector("button")!.addEventListener("click", () => { form.scrollIntoView({ behavior: "smooth" }); input("rate").focus({ preventScroll: true }); });
  function error(text: string) { $("bid-error").textContent = text; $("bid-error").classList.toggle("hidden", !text); }
  let pay: ReturnType<typeof mountFactor> | null = null;
  // The options for the picked truck appear as buttons under it. Ones that also fit a newly picked truck stay ticked.
  function extras(on: string[] = new FormData(form).getAll("extras").map(String)) {
    const box = $("bid-extras"), list = optionsFor(input("equipment").value); box.classList.toggle("hidden", !list.length);
    box.querySelector("div")!.replaceChildren(...list.map((x) => { const l = document.createElement("label"), i = document.createElement("input"), t = document.createElement("span"); l.className = "cursor-pointer"; i.type = "checkbox"; i.name = "extras"; i.value = x; i.checked = on.includes(x); i.className = "sr-only peer"; t.className = "block rounded-full border border-slate-700 px-3 py-1.5 text-sm text-slate-300 peer-checked:border-orange-500 peer-checked:bg-orange-500 peer-checked:text-slate-950 peer-checked:font-semibold peer-focus-visible:outline peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-orange-500"; t.textContent = x; l.append(i, t); return l; }));
  }
  input("equipment").addEventListener("change", () => { extras(); planner.useTruck(input("equipment").value); });
  // What they typed is kept for each load on their device until they send it, so closing a load or the page loses nothing.
  const DRAFTS = "swiftlink-bid-drafts", FIELDS = ["rate", "mc", "phone", "email", "location", "eta_pickup", "eta_delivery", "equipment", "note"];
  type Draft = { at: number; v: Record<string, string>; extras: string[] };
  const drafts = (): Record<string, Draft> => { try { return JSON.parse(localStorage.getItem(DRAFTS) || "{}") || {}; } catch { return {}; } };
  function keepDraft(clear = false) {
    if (!token) return; const all = drafts(); delete all[token];
    if (!clear) all[token] = { at: Date.now(), v: Object.fromEntries(FIELDS.map((k) => [k, input(k).value])), extras: new FormData(form).getAll("extras").map(String) };
    const recent = Object.entries(all).filter(([, d]) => Date.now() - d.at < 14 * 864e5).sort((a, b) => b[1].at - a[1].at).slice(0, 30);
    try { localStorage.setItem(DRAFTS, JSON.stringify(Object.fromEntries(recent))); } catch {}
  }
  for (const type of ["input", "change"]) form.addEventListener(type, () => keepDraft());
  function mineIs(bid: { rate: string } | null) { const box = $("bid-mine"); box.textContent = bid ? `✓ You bid ${bid.rate} on this load. Send a new rate to change it.` : ""; box.classList.toggle("hidden", !bid); }
  /** Loads one load into the view. Returns what to tell the carrier when it can't be shown. */
  async function open(t: string, s: string): Promise<{ title?: string; text?: string; signIn?: boolean; carrier?: boolean }> {
    const mineNow = ++turn; token = t; session = s; auth = s ? { Authorization: `Bearer ${s}` } : {};
    let d: any;
    try { const r = await fetch(`${endpoint}/bids/${token}`, { headers: { Accept: "application/json", ...auth } }); d = await r.json(); if (mineNow !== turn) return {}; if (d.signIn) return { signIn: true }; if (!r.ok) return { title: "This link can't be used", text: d.error }; }
    catch { return mineNow === turn ? { title: "We couldn't load this page", text: "Check your connection and reload." } : {}; }
    // A different load starts clean; only the carrier's own details carry over.
    has = []; view = "map"; views(); form.reset(); extras([]); mineIs(d.bid || null); error(""); asked = ""; again();
    // Questions arrive with the lane in the subject, so the team knows which load they are about.
    if (d.lane) for (const a of document.querySelectorAll<HTMLAnchorElement>("[data-info]")) a.href = `mailto:info@swiftlinkusa.com?subject=${encodeURIComponent(`Question about load: ${d.lane}`)}`;
    if (!d.open) return { title: "This load is no longer available", text: d.lane || "" };
    $("bid-kind").textContent = [d.load, d.equipment].filter(Boolean).join(" · "); $("bid-lane").textContent = d.lane; $("bid-miles").textContent = d.miles || "";
    $("bid-rows").replaceChildren();
    for (const r of d.rows) { const box = document.createElement("div"), dt = document.createElement("dt"), dd = document.createElement("dd"); box.className = /note/i.test(r.label) || r.lines.join("").length > 90 ? "col-span-2" : "min-w-0"; dt.className = "text-slate-500 text-xs mb-0.5"; dt.textContent = r.label; dd.className = "text-slate-200 whitespace-pre-line break-words"; dd.textContent = r.lines.join("\n"); box.append(dt, dd); $("bid-rows").append(box); }
    if (d.stops?.length > 1) {
      // The same keyless Google map the load was planned on. "!", "*" and "|" are separators in this address format.
      const p = d.stops.map((x: string) => x.replace(/[!*|]/g, " ").trim()), map = $("bid-map");
      // A fresh frame each time, so showing a map never adds a step to the Back button.
      const old = map.querySelector("iframe")!, frame = old.cloneNode() as HTMLIFrameElement; frame.src = `https://www.google.com/maps/embed?origin=mfe&pb=!1m${2 * p.length + 1}!4m${2 * p.length}` + p.map((x: string) => "!4m1!2s" + encodeURIComponent(x)).join(""); old.replaceWith(frame);
      map.querySelector("a")!.href = `https://www.google.com/maps/dir/?api=1&origin=${encodeURIComponent(p[0])}&destination=${encodeURIComponent(p.at(-1))}${p.length > 2 ? `&waypoints=${encodeURIComponent(p.slice(1, -1).join("|"))}` : ""}`;
      has.push("map"); views();
    }
    const mine = turn; if (d.diagram) fetch(`${endpoint}/bids/${token}/diagram`, { headers: auth }).then((r) => (r.ok ? r.json() : null)).then((x) => { if (!x || mine !== turn) return; const box = $("bid-diagram"), img = box.querySelector("img")!; img.width = x.width; img.height = x.height; img.src = x.src; const big = box.querySelector("a")!; if (document.fullscreenEnabled) big.href = "#"; else big.removeAttribute("title"); big.onclick = (e) => { e.preventDefault(); img.requestFullscreen?.().catch(() => {}); }; has.push("diagram"); views(); }).catch(() => {});
    // The carrier's own details, remembered on their device so the next load only needs a rate.
    try { const kept = JSON.parse(localStorage.getItem(KEEP) || "{}"); if (kept.contact) kept[kept.contact.includes("@") ? "email" : "phone"] ??= kept.contact; for (const k of KEPT) if (typeof kept[k] === "string") input(k).value = kept[k]; } catch {}
    const draft = drafts()[token];
    if (draft?.v) { for (const k of FIELDS) if (typeof draft.v[k] === "string") input(k).value = draft.v[k]; extras(Array.isArray(draft.extras) ? draft.extras : []); }
    if (d.carrier) { pay = mountFactor($("bid-pay"), endpoint, session, d.carrier.factor, d.carrier.pay, onFactor); $("bid-paybox").classList.remove("hidden"); input("mc").value = d.carrier.mc; input("mc").readOnly = true; input("mc").classList.add("opacity-70"); input("phone").value ||= d.carrier.phone || ""; input("email").value ||= d.carrier.email; asked = d.carrier.mc; const c = $("bid-company"); c.textContent = `✓ ${d.carrier.company}`; c.classList.remove("hidden", "text-slate-400"); c.classList.add("text-emerald-400"); }
    if (planner.open(token, d)) { has.push("fit"); views(); }
    card.classList.remove("hidden"); barShow(); if (!d.carrier) findCompany();
    return { carrier: !!d.carrier };
  }
  // The company name appears under the MC number as soon as typing stops. It never blocks sending.
  async function findCompany() {
    const mc = input("mc").value.replace(/\D/g, "").replace(/^0+/, ""), box = $("bid-company"); if (mc === asked) return; asked = mc;
    const say = (text: string, ok = false) => { box.textContent = text; box.classList.toggle("hidden", !text); box.classList.toggle("text-emerald-400", ok); box.classList.toggle("text-slate-400", !ok); };
    if (mc.length < 3) return say("");
    say("Looking up your company…");
    try { const d = await (await fetch(`${endpoint}/bids/${token}/mc/${mc}`)).json(); if (asked !== mc) return; say(d.name ? `✓ ${[d.name, d.place].filter(Boolean).join(" · ")}` : d.name === "" ? "We don't see that MC with FMCSA. Double-check the number." : "", !!d.name); }
    catch { if (asked === mc) say(""); }
  }
  input("mc").addEventListener("input", () => { clearTimeout(wait); wait = window.setTimeout(findCompany, 900); });
  input("mc").addEventListener("change", () => { clearTimeout(wait); findCompany(); });
  // A bare ZIP (or Canadian postal code) for the truck becomes "Waukegan, IL 60085". Anything else stays as typed.
  let placing: Promise<void> | null = null;
  async function findPlace() {
    const box = input("location"), typed = box.value, code = typed.trim().toUpperCase(), key = code.match(/^(\d{5})(?:-\d{4})?$/)?.[1] || code.match(/^([A-Z]\d[A-Z]) ?\d[A-Z]\d$/)?.[1];
    if (!key) return;
    try { const place = (await (await fetch(`/zips/${key.slice(0, 2)}.json`)).json())[key]; if (place && box.value === typed) { box.value = `${place} ${code}`; keepDraft(); } } catch {}
  }
  for (const type of ["input", "change"]) input("location").addEventListener(type, () => { placing = findPlace(); });
  function again() { $("bid-sent").classList.add("hidden"); form.classList.remove("hidden"); barShow(); }
  function sent(rate: string) { $("bid-sent-text").textContent = `We got your rate${rate ? ` of ${rate}` : ""}`; $("bid-sent").classList.remove("hidden"); form.classList.add("hidden"); barShow(); $("bid-sent").scrollIntoView({ block: "center", behavior: "smooth" }); }
  $("bid-again").addEventListener("click", () => { again(); input("rate").value = ""; input("rate").focus(); });
  form.addEventListener("submit", async (e) => {
    e.preventDefault(); error(""); const btn = $("bid-submit") as HTMLButtonElement; btn.disabled = true; btn.textContent = "Sending…"; await placing;
    try {
      const r = await fetch(`${endpoint}/bids/${token}`, { method: "POST", headers: auth, body: new FormData(form) }), d = await r.json();
      if (!r.ok) { error(d.error || "Something went wrong. Please try again."); try { (window as any).turnstile?.reset(); } catch {} return; }
      try { localStorage.setItem(KEEP, JSON.stringify(Object.fromEntries(KEPT.map((k) => [k, input(k).value.trim()])))); } catch {}
      keepDraft(true); if (d.rate && session && input("mc").readOnly) mineIs({ rate: d.rate });
      onSent(d.rate || "");
    } catch { error("We couldn't send it. Check your connection and try again."); }
    finally { btn.disabled = false; btn.textContent = "Send my rate"; }
  });
  return { card, open, sent, barShow, setPay: (factor: string, p: { text: string }) => pay?.set(factor, p) };
}
