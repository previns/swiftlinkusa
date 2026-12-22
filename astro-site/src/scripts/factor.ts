// "Getting paid" for a signed-in carrier, with a way to change their factoring company on the spot. Used on the load board
// and on each load's page. The answer comes from the team's own list (forms-worker/src/access.js).
export function mountFactor(box: HTMLElement, api: string, session: string, factor: string, pay: { text: string }, onChange: (factor: string, pay: { text: string }) => void = () => {}) {
  const auth = { Authorization: `Bearer ${session}` }, q = <T extends HTMLElement>(s: string) => box.querySelector<T>(s)!;
  const form = q<HTMLFormElement>("form"), open = q<HTMLButtonElement>("[data-change]"), name = q<HTMLInputElement>("[name=factor]"), none = q<HTMLInputElement>("[name=factors]"), hint = q("[data-hint]"), err = q("[data-error]");
  const say = (el: HTMLElement, text: string) => { el.textContent = text; el.classList.toggle("hidden", !text); };
  let current = factor, asked = "", wait = 0;
  const show = (text: string) => { q("[data-pay]").textContent = text; }, edit = (on: boolean) => { form.classList.toggle("hidden", !on); open.classList.toggle("hidden", on); say(err, ""); };
  show(pay.text); box.classList.remove("hidden");
  async function check() {
    const v = none.checked ? "" : name.value.trim(); if (!none.checked && v.length < 2) { asked = ""; return say(hint, ""); }
    const key = asked = `${none.checked}|${v}`;
    try { const d = await (await fetch(`${api}/access/factor?name=${encodeURIComponent(v)}`)).json(); if (asked === key) say(hint, d.text || ""); } catch { if (asked === key) say(hint, ""); }
  }
  open.onclick = () => { name.value = current; none.checked = !current; name.disabled = !current; say(hint, ""); edit(true); (current ? name : none).focus(); name.select(); };
  q<HTMLButtonElement>("[data-cancel]").onclick = () => { edit(false); open.focus(); };
  name.oninput = () => { clearTimeout(wait); wait = window.setTimeout(check, 600); };
  none.onchange = () => { name.disabled = none.checked; check(); if (!none.checked) name.focus(); };
  form.onsubmit = async (e) => {
    e.preventDefault(); say(err, ""); const btn = q<HTMLButtonElement>("[type=submit]"); btn.disabled = true;
    try {
      const r = await fetch(`${api}/access/factor`, { method: "POST", headers: auth, body: new FormData(form) }), d = await r.json();
      if (r.status === 401) { location.href = "/load-board/"; return; } if (!r.ok) return say(err, d.error || "Something went wrong. Please try again.");
      current = d.factor; show(`Saved. ${d.pay.text}`); edit(false); open.focus(); onChange(d.factor, d.pay);
    } catch { say(err, "We couldn't save it. Check your connection and try again."); } finally { btn.disabled = false; }
  };
  return { set(f: string, p: { text: string }) { current = f; show(p.text); } };
}
