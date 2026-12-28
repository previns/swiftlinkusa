import guides from './guides.json';
export { guides };
export const tools = [
  {slug: 'freight-density-calculator', mode: 'density', title: 'Freight planner & class calculator',
   description: 'Estimate LTL class and density, compare full and partial truckloads, and check equipment and liftgate needs.'},
  {slug: 'linear-feet-calculator', mode: 'linear', title: 'Linear feet calculator',
   description: 'Estimate trailer floor space for identical pallets. Compare orientations and see how many rows you need.'},
] as const;
export const resources = [...tools, ...guides];
