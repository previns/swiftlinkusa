import assert from 'node:assert/strict';
import test from 'node:test';
import { plan } from './plan.mjs';
const example = { count:4,length:48,width:40,height:48,weight:2400,feet:8,
  handling:'dry',access:'rear',pickup:'dock',delivery:'forklift',priority:'flexible' };
const run = changes => plan({...example,...changes});

for (const [label,changes,quote,equipment] of [
  ['default',{},'LTL',/Dry van/],
  ['volume',{count:12,feet:24},'Partial',/Dry van/],
  ['full deck',{count:26,feet:52},'FTL',/Dry van/],
  ['urgent',{priority:'urgent'},'Expedited',/Straight truck/],
  ['reefer',{handling:'cold'},'Review',/reefer/],
  ['rolling machinery',{handling:'machine',access:'drive'},'Heavy Haul',/Lowboy/],
  ['side loading',{access:'side'},'Review',/flatbed/],
  ['height',{height:116},'Heavy Haul',/step deck/],
  ['oversized',{feet:null,width:110},'Heavy Haul',/flatbed/],
  ['sensitive',{handling:'hazmat'},'Hazmat',/qualified carrier/],
  ['conflict',{handling:'cold',access:'side'},'Review',/Specialist/],
]) test(label,()=>{
  const a=run(changes);
  assert.equal(a.quote,quote);
  assert.match(a.equipment,equipment);
});
test('check both ends independently',()=>{
  assert.match(run({pickup:'ground',delivery:'unknown'}).liftgate,/at pickup.*delivery/);
  assert.match(run({delivery:'ground'}).liftgate,/at delivery/);
  assert.match(run({delivery:'ground',pickup:'ground'}).liftgate,/at pickup and delivery/);
});
test('never assume a liftgate can handle machinery or a heavy unit',()=>{
  for(const changes of [{handling:'machine'},{weight:14000},{width:85}])
    assert.match(run({...changes,pickup:'ground'}).liftgate,/Do not assume/);
});
