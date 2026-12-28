// Planning math for identical unstacked rectangular pallets measured on the outside in inches.
// No class determination and no pricing live here.

export const FIELDS = {
  count: { label: 'pallet count', min: 1, max: 60, integer: true },
  length: { label: 'pallet length in inches', min: 1, max: 600 },
  width: { label: 'pallet width in inches', min: 1, max: 600 },
  height: { label: 'pallet height in inches', min: 1, max: 200 },
  weight: { label: 'total shipment weight in pounds', min: 1, max: 100000 },
  usableWidth: { label: 'usable trailer width in inches', min: 12, max: 200 }
};

const round = (value, places) => {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
};

export function parseField(field, raw) {
  const spec = FIELDS[field];
  if (!spec) throw new Error(`Unknown field ${field}`);

  const text = typeof raw === 'number' ? String(raw) : String(raw ?? '').trim();
  if (text === '') return { ok: false, field, message: `Enter the ${spec.label}` };

  const value = Number(text);
  if (!Number.isFinite(value)) return { ok: false, field, message: `Enter the ${spec.label} as a number` };
  if (value <= 0) return { ok: false, field, message: `Enter a ${spec.label} greater than zero` };
  if (spec.integer && !Number.isInteger(value)) {
    return { ok: false, field, message: `Enter a whole number for the ${spec.label}` };
  }
  if (value < spec.min || value > spec.max) {
    return { ok: false, field, message: `Enter a ${spec.label} between ${spec.min} and ${spec.max}` };
  }
  return { ok: true, field, value };
}

export function parseAll(fields, input = {}) {
  const values = {};
  const errors = [];
  for (const field of fields) {
    const result = parseField(field, input[field]);
    if (result.ok) values[field] = result.value;
    else errors.push({ field: result.field, message: result.message });
  }
  return { ok: errors.length === 0, values, errors };
}

export function density(input = {}) {
  const parsed = parseAll(['count', 'length', 'width', 'height', 'weight'], input);
  if (!parsed.ok) return { ok: false, errors: parsed.errors };

  const { count, length, width, height, weight } = parsed.values;
  const cubeFeetEach = (length * width * height) / 1728;
  const totalCubeFeet = cubeFeetEach * count;

  return {
    ok: true,
    errors: [],
    count,
    weight,
    cubeFeetEach: round(cubeFeetEach, 3),
    totalCubeFeet: round(totalCubeFeet, 2),
    densityPcf: round(weight / totalCubeFeet, 2)
  };
}

export function orientation(name, acrossInches, alongInches, count, usableWidth) {
  const across = Math.floor(usableWidth / acrossInches);
  if (across < 1) {
    return { name, fits: false, across: 0, rows: 0, acrossInches, alongInches, linearInches: null, linearFeet: null };
  }
  const rows = Math.ceil(count / across);
  const linearInches = rows * alongInches;
  return {
    name,
    fits: true,
    across,
    rows,
    acrossInches,
    alongInches,
    linearInches: round(linearInches, 2),
    linearFeet: round(linearInches / 12, 2)
  };
}

export function linearFeet(input = {}) {
  const parsed = parseAll(['count', 'length', 'width', 'usableWidth'], input);
  if (!parsed.ok) return { ok: false, errors: parsed.errors };

  const { count, length, width, usableWidth } = parsed.values;
  const allowRotation = input.allowRotation === true || input.allowRotation === 'on';

  const options = [orientation('Width across the trailer', width, length, count, usableWidth)];
  if (allowRotation) {
    options.push(orientation('Length across the trailer', length, width, count, usableWidth));
  }

  const fitting = options.filter((option) => option.fits);
  const best = fitting.length
    ? fitting.reduce((winner, option) => (option.linearFeet < winner.linearFeet ? option : winner))
    : null;

  return { ok: true, errors: [], allowRotation, usableWidth, options, best, fits: Boolean(best) };
}

// NMFC 13-sub density scale for eligible commodities, not a commodity lookup.
// https://www.estes-express.com/ship/density-calculator
export function densityClass(pcf) {
  if (!Number.isFinite(pcf) || pcf <= 0) throw new RangeError('Expected positive density');
  const bands = [[50,50],[35,55],[30,60],[22.5,65],[15,70],[12,85],[10,92.5],
    [8,100],[6,125],[4,175],[2,250],[1,300],[0,400]];
  return bands.find(([min]) => pcf >= min)[1];
}
