import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSteps, createReducer, medianAt, numericSuffix, numpyBlob, rasterStats } from '../batch-image-core.mjs';

test('resolves numeric suffixes, file ranges, reference and earlier steps in operand order', () => {
  assert.equal(numericSuffix('folder/run_2.7205.tiff'), 2.7205);
  assert.equal(numericSuffix('offwave/offWave.tiff'), null);
  const files = [{ weight: 2 }, { weight: 1 }, { weight: 4 }];
  const plan = compileSteps([
    { operation: 'mean', input: '2-1' },
    { operation: 'subtract', input: '上一步，参考图' },
  ], [1, 0], 2, files);
  assert.deepEqual(plan[0].operands, [{ file: 0, weight: 2 }, { file: 1, weight: 1 }]);
  assert.deepEqual(plan[1].operands, [{ step: 0, weight: 1 }, { file: 2, weight: 4 }]);
  assert.throws(() => compileSteps([{ operation: 'absolute', input: '全部' }], [0, 1, 2], null, files));
  assert.throws(() => compileSteps([{ operation: 'mean', input: '步骤1' }], [0], null, files));
});

test('preserves fractional intermediate results and marks zero denominators', () => {
  const mean = createReducer('mean', 2, 2);
  mean.add([10, 7], 1);
  mean.add([11, 8], 1);
  const subtract = createReducer('subtract', 2, 2);
  subtract.add(mean.finish().values, 1);
  subtract.add([8, 2], 1);
  assert.deepEqual([...subtract.finish().values], [2.5, 5.5]);
  const divide = createReducer('divide', 2, 2);
  divide.add([5, 11], 1);
  divide.add([2, 0], 1);
  const output = divide.finish();
  assert.deepEqual([...output.values], [2.5, NaN]);
  assert.deepEqual(rasterStats({ ...output, width: 2, height: 1, channels: 1 }), {
    min: 2.5, max: 2.5, mean: 2.5, valid: 1, invalidPixels: 1, zeroPixels: 1,
  });
});

test('weighted means ignore zero weights and compute per-sample effective weights', () => {
  const weighted = createReducer('weighted', 2, 3);
  weighted.add([10, 12], 1);
  weighted.add([20, NaN], 3);
  weighted.add([255, 255], 0);
  assert.deepEqual([...weighted.finish().values], [17.5, 12]);
});

test('exact median finds both central members for even stacks, including duplicates', () => {
  for (const values of [[4, 1, 3, 2], [9, 9, 4, 9, -3, -3], [2, -1, 2, 7, 2, 1, 5], [1, 1, 1, 1], [3, 4], []]) {
    const sorted = [...values].sort((a, b) => a - b);
    const midpoint = Math.floor(values.length / 2);
    const expected = values.length % 2 ? sorted[midpoint] : (sorted[midpoint - 1] + sorted[midpoint]) / 2;
    assert.equal(medianAt(Float64Array.from(values), values.length), expected);
  }
});

test('NPY stores little-endian Float64 values and shape without preview mapping', async () => {
  const blob = numpyBlob({ width: 2, height: 1, channels: 1, values: Float64Array.of(-2.5, NaN) });
  const data = new DataView(await blob.arrayBuffer());
  const length = data.getUint16(8, true);
  assert.match(new TextDecoder().decode(new Uint8Array(data.buffer, 10, length)), /'<f8'.*\(1, 2\)/);
  assert.equal(data.getFloat64(10 + length, true), -2.5);
  assert.ok(Number.isNaN(data.getFloat64(18 + length, true)));
});
