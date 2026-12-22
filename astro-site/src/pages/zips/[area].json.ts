import type { APIRoute, GetStaticPaths } from 'astro';
import raw from '../../data/zips.txt?raw';

// City and state by ZIP for the carrier bid page, split by the code's first two characters (/zips/60.json) so a phone
// downloads a few kilobytes instead of the whole list. Built from src/data/zips.txt (GeoNames, CC BY 4.0).
export const prerender = true;
const areas = new Map<string, Record<string, string>>();
for (const line of raw.split('\n')) {
  if (!line || line[0] === '#') continue;
  const [code, city, state] = line.split('|'), area = code.slice(0, 2);
  if (!areas.has(area)) areas.set(area, {});
  areas.get(area)![code] = `${city}, ${state}`;
}
export const getStaticPaths: GetStaticPaths = () => [...areas.keys()].map(area => ({ params: { area } }));
export const GET: APIRoute = ({ params }) => new Response(JSON.stringify(areas.get(params.area!)), { headers: { 'Content-Type': 'application/json' } });
