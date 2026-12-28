import { density, densityClass, linearFeet } from '../lib/freight-math.mjs';
import { plan } from '../lib/plan.mjs';

export function mountPlanner() {
  const form = document.querySelector<HTMLFormElement>('#load-plan');
  if (!form) return;
  const get = (id: string) => document.getElementById(id)!;
  const quote = get('plan-quote') as HTMLAnchorElement;
  const set = (id: string, value: string) => { get(id).textContent = value; };
  const fmt = (n: number) => n.toLocaleString('en-US',{maximumFractionDigits:2});
  let handoff = '';

  function update() {
    if (!form) return;
    const values = Object.fromEntries(new FormData(form));
    const result = density(values);
    handoff = '';
    get('summary').hidden = true;
    if (!result.ok || !form.checkValidity()) {
      set('issue',result.errors?.[0]?.message || 'Check each size and weight.');
      return;
    }
    const count=Number(values.count), length=Number(values.length), width=Number(values.width);
    const weight=Number(values.weight), height=Number(values.height);
    const floor = linearFeet({...values, usableWidth:98});
    const feet = floor.best?.linearFeet ?? null;
    const exact = weight * 1728 / (count * length * width * height);
    const cls = densityClass(exact);
    const advice = plan({...values,count,length,width,height,weight,feet});
    set('issue','');
    set('pcf',exact < 0.01 ? '<0.01' : fmt(exact));
    set('class',String(cls));
    set('measure',`${fmt(result.totalCubeFeet)} ft³ · ${feet===null?'Check trailer width':fmt(feet)+' linear ft'}`);
    for (const key of ['service','equipment','liftgate'] as const) set(key,advice[key]);
    set('why',advice.reasons.join(' '));
    set('warnings',advice.warnings.join(' '));
    quote.href='/quote/?service='+encodeURIComponent(advice.quote)+'&planner=1';
    const answers = Array.from(form.querySelectorAll('select'), s => s.selectedOptions[0].textContent);
    const notes = [
      `${count} units, each ${length} × ${width} × ${height} in. ${weight} lb total.`,
      `${answers[0]}. ${answers[1]}. Pickup: ${answers[2]}. Delivery: ${answers[3]}. ${answers[4]}.`,
      `Please confirm service and equipment. ${advice.equipment}. ${advice.liftgate}`,
      `Density estimate only: ${fmt(exact)} lb/ft³. Check NMFC item before using class ${cls}.`
    ].join('\n');
    handoff = JSON.stringify({count,weight,notes,service:advice.quote});
    get('summary').hidden=false;
  }

  quote.addEventListener('click', () => {
    if (!handoff) return;
    try { sessionStorage.setItem('swiftlink.plan',handoff); }
    catch { quote.href=quote.href.replace('&planner=1',''); }
  });
  form.addEventListener('input',update);
  form.addEventListener('reset',()=>setTimeout(update,0));
  form.addEventListener('submit',event=>{
    event.preventDefault();
    update();
    get('options').focus();
  });
  update();
}
