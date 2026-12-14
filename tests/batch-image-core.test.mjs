import assert from 'node:assert/strict';
import test from 'node:test';
import { binRaster, bindPairSteps, compilePairSteps, compileSteps, createReducer, matchImagePairs, medianAt, numericSuffix, numpyBlob, rasterStats } from '../batch-image-core.mjs';
import { createPairArchive, floatTiffParts } from '../batch-image-archive.mjs';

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

test('preserves folder and operand order for cross-folder and result calculations', () => {
  const files = [{ weight: 1 }, { weight: 2 }, { weight: 3 }, { weight: 4 }];
  const groups = new Map([[1, [1, 0]], [2, [2, 3]]]);
  const selection = [1, 0, 2, 3];
  const steps = compileSteps([
    { operation: 'mean', input: '组1' },
    { operation: 'mean', input: '组2：2-1', factor: 2, binMode: 'sum', keep: false },
    { operation: 'divide', input: '步骤2, 步骤1, 组1:2' },
  ], selection, null, files, groups);
  assert.deepEqual(steps[0].operands.map(operand => operand.file), [1, 0]);
  assert.deepEqual(steps[1].operands.map(operand => operand.file), [3, 2]);
  assert.deepEqual([steps[1].factor, steps[1].binMode, steps[1].keep], [2, 'sum', false]);
  assert.deepEqual(steps[2].operands, [{ step: 1, weight: 1 }, { step: 0, weight: 1 }, { file: 0, weight: 1 }]);
  assert.throws(() => compileSteps([{ operation: 'mean', input: '组3' }], selection, null, files, groups), /没有选中的图片/);
  assert.throws(() => compileSteps([{ operation: 'bin', input: '组1' }], selection, null, files, groups), /恰好 1 个输入/);
  assert.throws(() => compileSteps([{ operation: 'bin', input: '组1:1', factor: 2.5 }], selection, null, files, groups), /正整数/);
});

test('population and sample standard deviations use the finite count at each pixel', () => {
  const population = createReducer('deviation', 4, 3);
  const sample = createReducer('sampleDeviation', 4, 3);
  for (const values of [[10, 10, NaN, NaN], [12, 14, 8, Infinity], [14, NaN, NaN, NaN]]) {
    population.add(values, 1);
    sample.add(values, 1);
  }
  assert.deepEqual([...population.finish().values], [Math.sqrt(8 / 3), 2, 0, NaN]);
  assert.deepEqual([...sample.finish().values], [2, Math.sqrt(8), NaN, NaN]);
});

test('pairs selected files by their actual decimal sequence instead of their position', () => {
  const files = ['run_002.50.tif', 'camera0001.png', 'take1.tiff', 'A_2.5.png', 'nested/A_2.500.jpg', 'plain.png']
    .map(path => ({ path, weight: 1 }));
  assert.deepEqual(matchImagePairs([0, 1], [2, 3], files), [
    { key: '2.5', files: [0, 3] }, { key: '1', files: [1, 2] },
  ]);
  assert.throws(() => matchImagePairs([0, 1], [2], files), /右组缺少 1 个序号（2.5）/);
  assert.throws(() => matchImagePairs([0, 1], [2, 3, 4], files), /右组的序号 2.5 重复/);
  assert.throws(() => matchImagePairs([5], [2], files), /没有数字序号/);
});

test('binds left and right inputs separately for each pair and keeps the last output', () => {
  const plan = compilePairSteps([
    { operation: 'subtract', input: '右图, 左图' },
    { operation: 'divide', input: '上一步，左图' },
  ]);
  assert.ok(plan.every(step => step.keep === false));
  const bound = bindPairSteps(plan, { key: '1', files: [3, 7] }, Array.from({ length: 8 }, (_, weight) => ({ weight })));
  assert.deepEqual(bound[0].operands, [{ file: 7, weight: 7 }, { file: 3, weight: 3 }]);
  assert.deepEqual(bound[1].operands, [{ step: 0, weight: 1 }, { file: 3, weight: 3 }]);
  assert.deepEqual(plan[0].operands.map(operand => operand.file), [1, 0]);
});

test('exports Float64 TIFF bytes and ZIP entries without changing negative values or NaN', async () => {
  const image = { width: 2, height: 1, channels: 1, values: Float64Array.of(-0.125, NaN) };
  const [header, bytes] = floatTiffParts(image);
  const pixels = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  assert.equal(pixels.getFloat64(0, true), -0.125);
  assert.ok(Number.isNaN(pixels.getFloat64(8, true)));
  assert.equal(new DataView(header.buffer).getUint16(2, true), 42);
  const archive = createPairArchive();
  const entry = await archive.append('result_1.tiff', [header, bytes]);
  const archiveBlob = await archive.finish();
  const zip = new DataView(await archiveBlob.arrayBuffer());
  assert.equal(zip.getUint32(0, true), 0x04034b50);
  assert.equal(zip.getUint32(22, true), header.length + bytes.length);
  const eocd = zip.byteLength - 22;
  assert.equal(zip.getUint16(eocd + 10, true), 1);
  assert.equal(zip.getUint32(zip.getUint32(eocd + 16, true), true), 0x02014b50);
  assert.equal(entry.name, 'result_1.tiff');
  const reused = new Uint8Array(await archiveBlob.slice(entry.start, entry.end).arrayBuffer());
  assert.deepEqual(reused, new Uint8Array(await new Blob([header, bytes]).arrayBuffer()));
});

test('bins centered blocks, crops odd remainders at the right or bottom, and preserves channels', () => {
  const raster = {
    width: 8, height: 5, channels: 3,
    values: Float64Array.from({ length: 8 * 5 * 3 }, (_, index) => 10 * Math.floor(index / 3) + index % 3),
  };
  const bins = binRaster(raster, 3, 'mean');
  assert.deepEqual([bins.width, bins.height, bins.crop], [2, 1, { left: 1, top: 1, right: 1, bottom: 1 }]);
  assert.deepEqual([...bins.values], [180, 181, 182, 210, 211, 212]);
  const odd = binRaster({ width: 5, height: 5, channels: 1, values: Float64Array.from({ length: 25 }, (_, index) => index) }, 2, 'sum');
  assert.deepEqual(odd.crop, { left: 0, top: 0, right: 1, bottom: 1 });
  assert.deepEqual([...odd.values], [12, 20, 52, 60]);
  assert.equal(binRaster(raster, 1, 'mean'), raster);
  assert.throws(() => binRaster(raster, 6, 'mean'), /超出图片尺寸/);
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
