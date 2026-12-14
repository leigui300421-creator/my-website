export const operations = {
  mean: '平均值',
  weighted: '加权平均',
  sum: '相加',
  subtract: '相减',
  divide: '相除',
  multiply: '相乘',
  absolute: '绝对差',
  max: '最大值',
  min: '最小值',
  median: '中位数',
  deviation: '总体标准差',
  sampleDeviation: '样本标准差',
  bin: '像素合并',
};

export const imageExtension = /\.(?:tiff?|png|jpe?g|bmp|webp|gif|avif|hei[cf]|apng)$/i;

export function numericSuffix(path) {
  const match = path.split('/').at(-1).replace(/\.[^.]+$/, '').match(/(?:^|[_\s])([+-]?\d+(?:\.\d+)?)$/);
  return match ? Number(match[1]) : null;
}

function sequenceKey(path) {
  const stem = path.split('/').at(-1).replace(/\.[^.]+$/, '');
  const match = stem.match(/(?:^|[_\s])([+-]?\d+(?:\.\d+)?)$/) ?? stem.match(/(\d+(?:\.\d+)?)$/);
  if (!match) return null;
  const value = match[1];
  const [integer, decimal = ''] = value.replace(/^[+-]/, '').split('.');
  const whole = integer.replace(/^0+(?=\d)/, '');
  const fraction = decimal.replace(/0+$/, '');
  const negative = value.startsWith('-') && (whole !== '0' || fraction);
  return (negative ? '-' : '') + whole + (fraction ? '.' + fraction : '');
}

export function matchImagePairs(left, right, files) {
  function indexByKey(indices, side) {
    if (!indices.length) throw new Error(`${side}没有选中的图片。`);
    const keys = new Map();
    for (const index of indices) {
      const path = files[index].path;
      const key = sequenceKey(path);
      if (key === null) throw new Error(`${side}的“${path}”文件名末尾没有数字序号。`);
      if (keys.has(key)) throw new Error(`${side}的序号 ${key} 重复：${files[keys.get(key)].path}、${path}。`);
      keys.set(key, index);
    }
    return keys;
  }
  const leftKeys = indexByKey(left, '左组');
  const rightKeys = indexByKey(right, '右组');
  const missingRight = [...leftKeys.keys()].filter(key => !rightKeys.has(key));
  const missingLeft = [...rightKeys.keys()].filter(key => !leftKeys.has(key));
  if (missingRight.length || missingLeft.length) {
    const countMissing = (keys, side) => keys.length
      ? `${side}缺少 ${keys.length} 个序号（${keys.slice(0, 6).join('、')}${keys.length > 6 ? '等' : ''}）` : '';
    throw new Error([countMissing(missingRight, '右组'), countMissing(missingLeft, '左组')].filter(Boolean).join('；') + '。');
  }
  return Array.from(leftKeys, ([key, index]) => ({ key, files: [index, rightKeys.get(key)] }));
}

export function compilePairSteps(steps) {
  const local = steps.map(step => ({
    ...step,
    input: step.input.replace(/(^|[，,、;；\s])(左图|右图)(?=$|[，,、;；\s])/g, (_, prefix, side) => prefix + (side === '左图' ? '1' : '2')),
    keep: false,
  }));
  return compileSteps(local, [0, 1], null, [{ weight: 1 }, { weight: 1 }])
    .map((step, index) => ({ ...step, input: steps[index].input }));
}

export function bindPairSteps(steps, pair, files) {
  return steps.map((step, index) => {
    const operands = step.operands.map(operand => {
      if (operand.file === undefined) return operand;
      const file = pair.files[operand.file];
      return { file, weight: files[file].weight };
    });
    if (step.operation === 'weighted' && !validWeightSum(operands)) {
      throw new Error(`步骤 ${index + 1} 的权重和必须是大于零的有限值。`);
    }
    return { ...step, operands };
  });
}

function validWeightSum(operands) {
  const total = operands.reduce((sum, { weight }) => sum + weight, 0);
  return total > 0 && Number.isFinite(total);
}

export function compileSteps(steps, selection, reference, files, groups = new Map()) {
  return steps.map(({ operation, input, factor = '1', binMode = 'mean', keep = true }, stepIndex) => {
    const tokens = input.trim().split(/[，,、;；\s]+/).filter(Boolean);
    const operands = tokens.flatMap(token => {
      if (token === '全部') return selection.map(index => ({ file: index }));
      if (token === '参考图') {
        if (reference === null) throw new Error('请先在文件列表设置参考图。');
        return [{ file: reference }];
      }
      const previous = token.match(/^步骤(\d+)$/);
      if (previous || token === '上一步') {
        const index = previous ? Number(previous[1]) - 1 : stepIndex - 1;
        if (index < 0 || index >= stepIndex) throw new Error(`步骤 ${stepIndex + 1} 只能引用之前的步骤。`);
        return [{ step: index }];
      }
      const group = token.match(/^组(\d+)(?:[:：](.+))?$/);
      const indices = group ? groups.get(Number(group[1])) : selection;
      if (!indices?.length) throw new Error(`步骤 ${stepIndex + 1} 的输入“${token}”没有选中的图片。`);
      if (group && !group[2]) return indices.map(index => ({ file: index }));
      const range = (group ? group[2] : token).match(/^(\d+)(?:[-–](\d+))?$/);
      const from = Number(range?.[1]), to = Number(range?.[2] ?? range?.[1]);
      if (!range || from < 1 || to < 1 || from > indices.length || to > indices.length) {
        throw new Error(`步骤 ${stepIndex + 1} 的输入“${token}”无效，图片序号为 1–${indices.length}。`);
      }
      const direction = Math.sign(to - from) || 1;
      return Array.from({ length: Math.abs(to - from) + 1 }, (_, i) => ({ file: indices[from - 1 + direction * i] }));
    }).map(operand => ({ ...operand, weight: operand.file === undefined ? 1 : files[operand.file].weight }));
    const minimum = ['subtract', 'divide', 'absolute', 'sampleDeviation'].includes(operation) ? 2 : 1;
    const exact = operation === 'absolute' || operation === 'bin';
    if (!Object.hasOwn(operations, operation) || operands.length < minimum || (exact && operands.length !== minimum)) {
      throw new Error(`步骤 ${stepIndex + 1} 的“${operations[operation]}”需要${exact ? '恰好' : '至少'} ${minimum} 个输入。`);
    }
    if (operation === 'weighted' && !validWeightSum(operands)) {
      throw new Error(`步骤 ${stepIndex + 1} 的权重和必须是大于零的有限值。`);
    }
    const size = Number(factor);
    if (!Number.isSafeInteger(size) || size < 1 || !['mean', 'sum'].includes(binMode)) {
      throw new Error(`步骤 ${stepIndex + 1} 的合并因子 A 必须是正整数，并选择平均或求和。`);
    }
    return { operation, input, operands, factor: size, binMode, keep };
  });
}

export function createReducer(operation, length, operandCount) {
  const values = new Float64Array(length);
  const deviation = operation === 'deviation' || operation === 'sampleDeviation';
  const counts = operation === 'mean' || deviation ? new Uint32Array(length) : null;
  const extras = deviation || operation === 'weighted' ? new Float64Array(length) : null;
  const zeros = operation === 'divide' ? new Uint8Array(length) : null;
  let count = 0;

  function add(data, weight) {
    const first = count++ === 0;
    if (operation === 'weighted' && weight === 0) return;
    for (let i = 0; i < length; i++) {
      const value = data[i];
      const stored = values[i];
      const finite = Number.isFinite(value);
      switch (operation) {
        case 'mean':
          if (finite) { values[i] += value; counts[i]++; }
          break;
        case 'weighted':
          if (finite) { values[i] += value * weight; extras[i] += weight; }
          break;
        case 'deviation':
        case 'sampleDeviation':
          if (finite) {
            const delta = value - stored;
            values[i] += delta / ++counts[i];
            extras[i] += delta * (value - values[i]);
          }
          break;
        case 'sum':
          values[i] = finite ? stored + value : NaN;
          break;
        case 'max':
        case 'min':
          if (first) values[i] = finite ? value : NaN;
          else if (finite && (!Number.isFinite(stored) || (operation === 'max' ? value > stored : value < stored))) values[i] = value;
          break;
        default:
          if (zeros && !first && value === 0) zeros[i] = 1;
          if (!finite) values[i] = NaN;
          else if (first) values[i] = value;
          else if (operation === 'subtract') values[i] = stored - value;
          else if (operation === 'divide') values[i] = value === 0 ? NaN : stored / value;
          else if (operation === 'multiply') values[i] = stored * value;
          else values[i] = Math.abs(stored - value);
      }
    }
  }

  function finish() {
    for (let i = 0; i < length; i++) {
      if (deviation) {
        const divisor = counts[i] - (operation === 'sampleDeviation' ? 1 : 0);
        values[i] = divisor > 0 ? Math.sqrt(Math.max(0, extras[i] / divisor)) : NaN;
      }
      if (operation === 'mean') values[i] /= counts[i];
      if (operation === 'weighted') values[i] /= extras[i];
      if (!Number.isFinite(values[i]) || !count || (count !== operandCount && ['absolute', 'subtract', 'divide'].includes(operation))) values[i] = NaN;
    }
    return { values, zeros };
  }

  return { add, finish };
}

export function binRaster(raster, factor, mode) {
  if (factor === 1) return raster;
  const { width: originalWidth, height: originalHeight, channels, values } = raster;
  const width = Math.floor(originalWidth / factor);
  const height = Math.floor(originalHeight / factor);
  if (!width || !height) throw new Error(`合并因子 ${factor} 超出图片尺寸 ${originalWidth} × ${originalHeight}。`);
  const extraWidth = originalWidth - width * factor;
  const extraHeight = originalHeight - height * factor;
  const left = Math.floor(extraWidth / 2);
  const top = Math.floor(extraHeight / 2);
  const binned = new Float64Array(width * height * channels);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      for (let c = 0; c < channels; c++) {
        let total = 0, valid = 0;
        for (let dy = 0; dy < factor; dy++) {
          let index = ((top + y * factor + dy) * originalWidth + left + x * factor) * channels + c;
          for (let dx = 0; dx < factor; dx++, index += channels) {
            const value = values[index];
            if (Number.isFinite(value)) { total += value; valid++; }
          }
        }
        const value = mode === 'mean' ? total / valid : total;
        binned[(y * width + x) * channels + c] = valid && Number.isFinite(value) ? value : NaN;
      }
    }
  }
  return {
    width, height, channels, values: binned, transformed: true,
    crop: { left, top, right: extraWidth - left, bottom: extraHeight - top },
  };
}

function selectNth(data, length, index) {
  let low = 0;
  let high = length - 1;
  while (low < high) {
    const pivot = data[Math.floor((low + high) / 2)];
    let left = low, right = high, cursor = low;
    while (cursor <= right) {
      if (data[cursor] < pivot) {
        const value = data[left];
        data[left++] = data[cursor];
        data[cursor++] = value;
      } else if (data[cursor] > pivot) {
        const value = data[right];
        data[right--] = data[cursor];
        data[cursor] = value;
      } else cursor++;
    }
    if (index < left) high = left - 1;
    else if (index > right) low = right + 1;
    else return pivot;
  }
  return data[index];
}

export function medianAt(samples, length) {
  if (!length) return NaN;
  const middle = Math.floor(length / 2);
  const upper = selectNth(samples, length, middle);
  if (length % 2) return upper;
  let lower = samples[0];
  for (let i = 1; i < middle; i++) lower = Math.max(lower, samples[i]);
  return lower / 2 + upper / 2;
}

export function rasterStats({ width, height, channels, values, zeros }) {
  let min = Infinity, max = -Infinity, valid = 0, invalidPixels = 0, zeroPixels = 0;
  let mean = 0;
  for (let pixel = 0; pixel < width * height; pixel++) {
    let invalid = false, zero = false;
    for (let c = 0; c < channels; c++) {
      const index = pixel * channels + c;
      zero ||= Boolean(zeros?.[index]);
      const value = values[index];
      if (!Number.isFinite(value)) { invalid = true; continue; }
      min = Math.min(min, value);
      max = Math.max(max, value);
      valid++;
      const delta = value - mean;
      mean = Number.isFinite(delta) ? mean + delta / valid : mean * ((valid - 1) / valid) + value / valid;
    }
    invalidPixels += Number(invalid);
    zeroPixels += Number(zero);
  }
  return { min: valid ? min : null, max: valid ? max : null, mean: valid ? mean : null, valid, invalidPixels, zeroPixels };
}

export function numpyBlob({ width, height, channels, values }) {
  const shape = channels === 1 ? `${height}, ${width}` : `${height}, ${width}, ${channels}`;
  const descriptor = `{'descr': '<f8', 'fortran_order': False, 'shape': (${shape}), }`;
  const padding = (64 - ((10 + descriptor.length + 1) % 64)) % 64;
  const encoded = new TextEncoder().encode(descriptor + ' '.repeat(padding) + '\n');
  const header = new Uint8Array(10 + encoded.length);
  header.set([0x93, 0x4e, 0x55, 0x4d, 0x50, 0x59, 1, 0]);
  new DataView(header.buffer).setUint16(8, encoded.length, true);
  header.set(encoded, 10);
  if (new Uint8Array(Uint16Array.of(1).buffer)[0] === 1) return new Blob([header, values]);
  const bytes = new DataView(new ArrayBuffer(values.byteLength));
  for (let i = 0; i < values.length; i++) bytes.setFloat64(i * 8, values[i], true);
  return new Blob([header, bytes.buffer]);
}
