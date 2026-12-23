// Trucks a carrier can pick on the bid form, and the options that make sense for each. Add or rename them here.
const ANY = ["Team drivers", "Hazmat", "TWIC card"], BOX = ["Liftgate", "Pallet jack", "Straps / load bars", "Air ride"], OPEN = ["Straps", "Chains & binders", "Tarps", "Dunnage"];
export const TRUCKS: Record<string, Record<string, string[]>> = {
  "Vans and reefers": { "Dry van": [...BOX, "Swing doors", "Roll door", ...ANY], "Reefer": [...BOX, "Food grade", "Continuous temp", ...ANY] },
  "Straight and small trucks": { "Straight truck": [...BOX, "Dock high", ...ANY], "Straight truck, reefer": [...BOX, "Dock high", ...ANY], "Sprinter van": ["Straps / load bars", "Pallet jack", "Dock high", ...ANY], "Cargo van": ["Straps / load bars", "Pallet jack", ...ANY] },
  "Open deck": { "Flatbed": [...OPEN, "Coil racks", "Pipe stakes", "Oversize permits", ...ANY], "Step deck": [...OPEN, "Ramps", "Oversize permits", ...ANY], "Conestoga": [...OPEN, "Coil racks", ...ANY], "Hotshot": [...OPEN, "Ramps", ...ANY], "RGN / lowboy": [...OPEN, "Ramps", "Oversize permits", ...ANY] },
  "Other": { "Power only": ["Drop trailer", ...ANY], "Container chassis": ["Tri-axle", "Genset", ...ANY] },
};
export const optionsFor = (truck: string) => Object.values(TRUCKS).find((g) => truck in g)?.[truck] ?? [];
