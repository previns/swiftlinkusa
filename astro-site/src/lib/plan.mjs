// Comparison thresholds for preliminary quotes, not carrier acceptance limits.
export function plan({count,length,width,height,weight,feet,handling,access,pickup,delivery,priority}) {
  const reasons=[], warnings=[];
  const cold=handling==='cold', hazardous=handling==='hazmat', drive=access==='drive';
  const large=feet===null || feet>53 || width>98 || height>105 || weight>44000;
  const deck=access==='side'||drive||handling==='machine';
  const partial=count>6 || feet>12 || weight>10000;
  const full=feet>=40 || weight>=32000 || priority==='exclusive';
  const compact=feet!==null && feet<=16 && weight<=7000 && height<=84 && width<=90;
  let quote=full?'FTL':partial?'Partial':'LTL';
  let service=full?'Full truckload (FTL)':partial?'Partial truckload vs. volume LTL':'Less-than-truckload (LTL)';
  if (large || deck) {
    service=large || drive ? 'Heavy haul or specialized equipment review' : 'Compare partial and full open-deck service';
    if (full && !large && !drive) service='Full truckload with equipment review';
    quote=large || drive?'Heavy Haul':full?'FTL':'Review';
  } else if (priority==='urgent') {
    service='Expedited, direct service';
    quote='Expedited';
  } else if (cold && !full) {
    service='Compare temperature-controlled shared and full truckloads';
    quote='Review';
  }
  let equipment='Dry van for enclosed transport';
  if (drive) equipment='Lowboy with a removable gooseneck (RGN) for roll-on access. Confirm ramps and clearance.';
  else if (deck) equipment=height>105?'Compare step deck and lowboy for lower deck height.':'Compare flatbed and step deck for side or overhead loading.';
  else if (height>105) equipment=height>120?'Compare a lowboy or RGN with a specialist. Confirm total loaded height and access.':'Ask whether a step deck works if open loading is available. Confirm loaded height.';
  else if (width>98) equipment='Ask about flatbed or step deck clearance and route review if open transport is suitable.';
  else if (large) equipment='Check dimensions and payload with a specialist before selecting a trailer.';
  else if (compact && (priority==='exclusive'||pickup==='ground'||delivery==='ground'||priority==='urgent'))
    equipment='Straight truck (box truck) for local access, or dry van with suitable unloading equipment.';
  if (handling==='machine' && access==='rear') {
    warnings.push('Confirm whether rear-door loading is required or open transport is possible.');
  }
  if (cold) {
    equipment=deck||large?'Specialist review for temperature control and loading clearance.':'Refrigerated trailer (reefer). Confirm temperature range and ventilation.';
  }
  if (handling==='unknown'||access==='unknown') {
    warnings.push('Confirm cargo and loading method before choosing equipment.');
    if (!large && !drive) quote='Review';
    if (handling==='unknown') equipment='Confirm protection, temperature and handling requirements first.';
  }
  if (hazardous) {
    service='Hazardous materials review';
    equipment='Confirm commodity, paperwork and compatible equipment with a qualified carrier.';
    quote='Hazmat';
  }
  if (large) warnings.push('Size or weight may require special equipment or multiple vehicles.');
  if (priority==='urgent' && quote!=='Expedited') warnings.push('Confirm the deadline and availability before dispatch.');
  const ground=[],unknown=[];
  for (const [place,facility] of [['pickup',pickup],['delivery',delivery]]) {
    if (facility==='ground') ground.push(place);
    if (facility==='unknown') unknown.push(place);
  }
  let liftgate='Usually not needed when both stops have a dock or a forklift.';
  if (unknown.length) liftgate='Confirm dock or forklift access at '+unknown.join(' and ')+'.';
  if (ground.length) {
    const where=ground.join(' and ');
    liftgate=deck||large||hazardous||weight/count>2000||width>48||length>60
      ? 'Arrange a loading plan at '+where+'. Do not assume a liftgate will work.'
      : 'Request a liftgate at '+where+'. Confirm platform dimensions and capacity for the heaviest unit.';
    if (unknown.length) liftgate+=' Check access at '+unknown[0]+'.';
  }
  if (quote==='FTL') reasons.push(priority==='exclusive'?'You requested exclusive space.':'This load uses a large share of trailer floor space or payload.');
  if (quote==='Partial') reasons.push('Compare shared capacity with fewer transfers against volume LTL.');
  if (quote==='LTL') reasons.push('A smaller footprint with flexible timing may fit a shared LTL network.');
  return {service,equipment,liftgate,reasons,warnings,quote};
}
