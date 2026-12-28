import test from 'node:test';
import assert from 'node:assert/strict';
import { parseField, parseAll, density, linearFeet, orientation, FIELDS } from './freight-math.mjs';

test('parseField accepts numbers and trimmed strings', () => {
  assert.deepEqual(parseField('length', ' 48 '), { ok: true, field: 'length', value: 48 });
  assert.equal(parseField('weight', 2400).value, 2400);
});

test('parseField rejects bad input', () => {
  const cases = [
    ['count', ''],
    ['count', '   '],
    ['count', undefined],
    ['count', 'four'],
    ['count', '2.5'],
    ['count', '0'],
    ['count', '-3'],
    ['count', '61'],
    ['length', Infinity],
    ['length', NaN],
    ['usableWidth', '4']
  ];
  for (const [field, raw] of cases) {
    const result = parseField(field, raw);
    assert.equal(result.ok, false, `expected ${field} ${String(raw)} to fail`);
    assert.equal(result.field, field);
    assert.ok(result.message.length > 0);
  }
});

test('parseField throws on an unknown field', () => {
  assert.throws(() => parseField('color', '1'), /Unknown field color/);
});

test('parseAll gathers one error per bad field', () => {
  const result = parseAll(['count', 'length'], { count: '0', length: '48' });
  assert.equal(result.ok, false);
  assert.equal(result.errors.length, 1);
  assert.equal(result.errors[0].field, 'count');
  assert.equal(result.values.length, 48);
});

test('density matches the worked example', () => {
  const result = density({ count: 4, length: 48, width: 40, height: 48, weight: 2400 });
  assert.equal(result.ok, true);
  assert.equal(result.cubeFeetEach, 53.333);
  assert.equal(result.totalCubeFeet, 213.33);
  assert.equal(result.densityPcf, 11.25);
});

test('density reports errors and no numbers for bad input', () => {
  const result = density({ count: 4, length: 48, width: 40, height: 48, weight: '-10' });
  assert.equal(result.ok, false);
  assert.equal(result.errors.length, 1);
  assert.equal(result.errors[0].field, 'weight');
  assert.equal(result.densityPcf, undefined);
});

test('density flags every missing field', () => {
  const result = density({});
  assert.equal(result.ok, false);
  assert.equal(result.errors.length, 5);
});

test('linear feet uses one orientation unless rotation is allowed', () => {
  const result = linearFeet({ count: 6, length: 48, width: 40, usableWidth: 98 });
  assert.equal(result.ok, true);
  assert.equal(result.options.length, 1);
  assert.equal(result.best.across, 2);
  assert.equal(result.best.rows, 3);
  assert.equal(result.best.linearFeet, 12);
});

test('rotation can find a shorter load', () => {
  const result = linearFeet({ count: 6, length: 48, width: 40, usableWidth: 98, allowRotation: true });
  assert.equal(result.options.length, 2);
  assert.equal(result.best.name, 'Length across the trailer');
  assert.equal(result.best.linearFeet, 10);
  assert.equal(result.allowRotation, true);
});

test('partial rows round up to a full row', () => {
  const result = linearFeet({ count: 5, length: 48, width: 40, usableWidth: 98 });
  assert.equal(result.best.rows, 3);
  assert.equal(result.best.linearInches, 144);
});

test('a checkbox value of on turns rotation on', () => {
  const result = linearFeet({ count: 2, length: 48, width: 40, usableWidth: 98, allowRotation: 'on' });
  assert.equal(result.options.length, 2);
});

test('freight too wide for the usable width does not fit', () => {
  const result = linearFeet({ count: 3, length: 60, width: 55, usableWidth: 48, allowRotation: true });
  assert.equal(result.ok, true);
  assert.equal(result.fits, false);
  assert.equal(result.best, null);
  assert.ok(result.options.every((option) => option.fits === false));
});

test('linear feet rejects bad input', () => {
  const result = linearFeet({ count: '2.5', length: '48', width: '0', usableWidth: '98' });
  assert.equal(result.ok, false);
  assert.deepEqual(
    result.errors.map((error) => error.field),
    ['count', 'width']
  );
});

test('orientation reports zero across when nothing fits', () => {
  const narrow = orientation('test', 50, 40, 4, 48);
  assert.deepEqual(
    { fits: narrow.fits, across: narrow.across, linearFeet: narrow.linearFeet },
    { fits: false, across: 0, linearFeet: null }
  );
});

test('field limits stay positive and finite', () => {
  for (const spec of Object.values(FIELDS)) {
    assert.ok(spec.min > 0 && Number.isFinite(spec.min));
    assert.ok(spec.max > spec.min && Number.isFinite(spec.max));
  }
});

import { densityClass } from './freight-math.mjs';
test('class uses full precision on either side of all 12 breakpoints', () => {
  const tiers = [400,300,250,175,125,100,92.5,85,70,65,60,55,50];
  [1,2,4,6,8,10,12,15,22.5,30,35,50].forEach((x,i) => {
    assert.equal(densityClass(x - 0.0001), tiers[i]);
    assert.equal(densityClass(x), tiers[i+1]);
  });
  assert.equal(densityClass(11.25),92.5);
  for (const x of [0,NaN,-1,Infinity]) assert.throws(()=>densityClass(x));
});
