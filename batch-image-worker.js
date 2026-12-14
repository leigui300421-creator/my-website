const modules = Promise.all([import('./batch-image-core.mjs'), import('./batch-image-decode.mjs')]);

self.addEventListener('message', async ({ data: request }) => {
  try {
    const [core, { decodeImage }] = await modules;
    const { type, files, page, steps, x, y } = request;
    const progress = (phase, done, total) => self.postMessage({ type: 'progress', phase, done, total });
    const load = async (index, rows) => {
      const entry = files[index];
      try {
        return await decodeImage(entry.file, page, rows);
      } catch (error) {
        throw new Error(`${entry.path}：${error.message}`);
      }
    };
    if (type === 'curve') {
      const indices = request.indices;
      const first = await load(indices[0]);
      if (x >= first.width || y >= first.height) throw new Error('所选坐标超出输入图片范围。');
      const points = [];
      for (let i = 0; i < indices.length; i++) {
        const raster = i === 0 ? first : await load(indices[i], [y, y + 1]);
        assertCompatible(first, raster, files[indices[i]].path);
        const offset = ((i === 0 ? y : 0) * raster.width + x) * raster.channels;
        points.push(Array.from(raster.values.subarray(offset, offset + raster.channels)));
        if (i % 8 === 0 || i === indices.length - 1) progress('读取像素序列', i + 1, indices.length);
      }
      self.postMessage({ type, points });
      return;
    }
    if (type === 'preview') {
      const raster = await load(request.index);
      self.postMessage({ type, raster, stats: core.rasterStats(raster) }, [raster.values.buffer]);
      return;
    }
    if (type === 'paired') {
      const data = await exportPairs(core, request, load, progress);
      self.postMessage({ type, ...data }, [data.preview.raster.values.buffer]);
      return;
    }
    const { outputs, stages } = await runPipeline(core, files, steps, load, progress);
    self.postMessage({ type, outputs, stages }, outputs.map(({ raster }) => raster.values.buffer));
  } catch (error) {
    self.postMessage({ type: 'error', message: error.message || String(error) });
  }
});

async function exportPairs(core, { files, pairs, steps, fileHandle }, load, progress) {
  const { createPairArchive, floatTiffParts } = await import('./batch-image-archive.mjs');
  const writable = fileHandle ? await fileHandle.createWritable() : null;
  const archive = createPairArchive(writable);
  const entries = [];
  let preview, previewStages;
  try {
    for (const [index, pair] of pairs.entries()) {
      progress(`正在处理序号 ${pair.key}`, index, pairs.length);
      const decoded = new Map();
      const read = async (file, rows) => {
        if (decoded.has(file)) return cropResult(decoded.get(file), rows);
        const raster = await load(file, rows);
        if (!rows && raster.values.byteLength <= 32 * 1024 * 1024) decoded.set(file, raster);
        return raster;
      };
      try {
        const plan = core.bindPairSteps(steps, pair, files);
        const { outputs, stages } = await runPipeline(core, files, plan, read, () => {}, index === 0);
        const final = outputs[0];
        entries.push(await archive.append(`result_${pair.key}.tiff`, floatTiffParts(final.raster)));
        if (index === 0) {
          preview = { ...final, key: pair.key };
          previewStages = stages;
        }
      } catch (error) {
        throw new Error(`序号 ${pair.key}：${error.message}`);
      }
    }
    progress('正在完成结果 ZIP', pairs.length, pairs.length);
    const zip = await archive.finish();
    const archiveFile = writable ? await fileHandle.getFile().catch(() => null) : null;
    return { preview, stages: previewStages, count: pairs.length, zip, archiveFile, entries, saved: Boolean(writable) };
  } catch (error) {
    if (writable) {
      try { await writable.abort(); } catch {}
    }
    throw error;
  }
}

function assertCompatible(expected, actual, name) {
  if (expected.width !== actual.width || expected.height !== actual.height || expected.channels !== actual.channels) {
    throw new Error(`${name} 的尺寸或通道与当前步骤不一致（${actual.width} × ${actual.height}，${actual.channels} 通道；预期 ${expected.width} × ${expected.height}，${expected.channels} 通道）。`);
  }
}

async function runPipeline(core, files, steps, load, progress, measureStats = true) {
  const results = new Map();
  const outputs = [];
  const stages = [];
  const lastUse = new Map();
  for (const [index, step] of steps.entries()) {
    for (const operand of step.operands) if (operand.step !== undefined) lastUse.set(operand.step, index);
  }

  const read = async (operand, rows) => operand.file === undefined
    ? cropResult(results.get(operand.step), rows)
    : load(operand.file, rows);
  const name = operand => operand.file === undefined ? `步骤 ${operand.step + 1}` : files[operand.file].path;

  for (let position = 0; position < steps.length;) {
    const step = steps[position];
    const factor = step.factor ?? 1;
    const get = async (operand, rows) => {
      if (factor === 1) return read(operand, rows);
      const input = await read(operand);
      if (factor > Math.min(input.width, input.height)) {
        throw new Error(`${name(operand)} 的尺寸为 ${input.width} × ${input.height}，无法按 ${factor} × ${factor} 合并。`);
      }
      return cropResult(core.binRaster(input, factor, step.binMode), rows);
    };
    const first = await get(step.operands[0]);
    const group = [step];
    // Adjacent reductions with identical operands can share each decoded image.
    while (position + group.length < steps.length && step.operation !== 'median' && step.operation !== 'bin') {
      const next = steps[position + group.length];
      if (next.operation === 'median' || next.operation === 'bin' ||
          (next.factor ?? 1) !== factor || (factor > 1 && next.binMode !== step.binMode) ||
          next.operands.length !== step.operands.length || group.length >= 4 ||
          (group.length + 1) * first.values.length * 20 > 120 * 1024 * 1024 ||
          !next.operands.every((operand, index) => operand.file === step.operands[index].file && operand.step === step.operands[index].step)) break;
      group.push(next);
    }
    const phase = group.length === 1 ? `步骤 ${position + 1} · ${core.operations[step.operation]}` : `步骤 ${position + 1}–${position + group.length} · 共用输入`;
    let computed;
    if (step.operation === 'bin') {
      computed = [{ values: factor > 1 ? first.values : Float64Array.from(first.values), crop: first.crop }];
      progress(phase, 1, 1);
    } else if (step.operation === 'median') {
      computed = [{ values: await computeMedian(core, first, step.operands, get, name, progress, phase) }];
    } else {
      const reducers = group.map(item => core.createReducer(item.operation, first.values.length, item.operands.length));
      const consume = (raster, index) => {
        assertCompatible(first, raster, name(step.operands[index]));
        for (let i = 0; i < group.length; i++) reducers[i].add(raster.values, group[i].operands[index].weight);
      };
      consume(first, 0);
      progress(phase, 1, step.operands.length);
      // Limit decompressed images in flight, preserving operand order for subtraction and division.
      const concurrency = factor > 1 ? 1 : Math.max(1, Math.min(3, Math.floor(24 * 1024 * 1024 / first.values.byteLength)));
      for (let index = 1; index < step.operands.length; index += concurrency) {
        const rasters = await Promise.all(step.operands.slice(index, index + concurrency).map(operand => get(operand)));
        rasters.forEach((raster, offset) => consume(raster, index + offset));
        if (index % 6 < concurrency || index + rasters.length === step.operands.length) progress(phase, index + rasters.length, step.operands.length);
      }
      computed = reducers.map(reducer => reducer.finish());
    }
    const { width, height, channels } = first;
    const transformed = factor > 1 || step.operands.some(operand => results.get(operand.step)?.transformed);
    for (const [offset, output] of computed.entries()) {
      const index = position + offset;
      const result = { width, height, channels, bits: 64, format: 'Float64', transformed, ...output };
      const stats = measureStats ? core.rasterStats(result) : null;
      stages.push({ stats, width, height, operands: group[offset].operands.length, crop: output.crop });
      if (lastUse.has(index)) results.set(index, result);
      if (group[offset].keep || index === steps.length - 1) {
        const { zeros, ...raster } = result;
        outputs.push({ index, raster, stats });
      }
    }
    position += group.length;
    for (const [index, last] of lastUse) {
      if (last < position) { results.delete(index); lastUse.delete(index); }
    }
  }
  return { outputs, stages };
}

function cropResult(raster, rows) {
  if (!rows) return raster;
  const stride = raster.width * raster.channels;
  return { ...raster, values: raster.values.subarray(rows[0] * stride, rows[1] * stride) };
}

async function computeMedian(core, first, operands, get, name, progress, phase) {
  const stride = first.width * first.channels;
  const workingBytes = 64 * 1024 * 1024;
  const chunkRows = Math.max(1, Math.min(first.height, Math.floor(workingBytes / (operands.length * stride * 8))));
  if (!Number.isSafeInteger(operands.length * stride) || operands.length * stride * 8 > workingBytes * 2) {
    throw new Error('中位数的单行工作区过大，请减少图片数量或使用宽度较小的图片。');
  }
  const output = new Float64Array(first.values.length);
  const scratch = new Float64Array(operands.length);
  const total = Math.ceil(first.height / chunkRows) * operands.length;
  let done = 0;
  for (let top = 0; top < first.height; top += chunkRows) {
    const bottom = Math.min(first.height, top + chunkRows);
    const size = (bottom - top) * stride;
    const samples = new Float64Array(size * operands.length);
    for (const [index, operand] of operands.entries()) {
      const raster = index === 0 ? cropResult(first, [top, bottom]) : await get(operand, [top, bottom]);
      assertCompatible(first, raster, name(operand));
      samples.set(raster.values, index * size);
      done++;
      if (done % 8 === 0 || done === total) progress(phase, done, total);
    }
    for (let pixel = 0; pixel < size; pixel++) {
      let count = 0;
      for (let index = 0; index < operands.length; index++) {
        const value = samples[index * size + pixel];
        if (Number.isFinite(value)) scratch[count++] = value;
      }
      output[top * stride + pixel] = core.medianAt(scratch, count);
    }
  }
  return output;
}
