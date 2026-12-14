const isLittleEndian = new Uint8Array(Uint16Array.of(1).buffer)[0] === 1;

export function floatTiffParts({ width, height, channels, values }) {
  // A little-endian TIFF with one contiguous strip of IEEE Float64 samples.
  const fields = [
    [256, 4, [width]], [257, 4, [height]], [258, 3, Array(channels).fill(64)],
    [259, 3, [1]], [262, 3, [channels === 1 ? 1 : 2]], [273, 4, [0]],
    [277, 3, [channels]], [278, 4, [height]], [279, 4, [values.byteLength]],
    [284, 3, [1]], [339, 3, Array(channels).fill(3)],
  ];
  const directoryEnd = 8 + 2 + 12 * fields.length + 4;
  const extras = fields.reduce((size, [, , samples]) => size + (samples.length > 2 ? samples.length * 2 : 0), 0);
  const strip = Math.ceil((directoryEnd + extras) / 8) * 8;
  const header = new Uint8Array(strip);
  const view = new DataView(header.buffer);
  view.setUint16(0, 0x4949, true);
  view.setUint16(2, 42, true);
  view.setUint32(4, 8, true);
  view.setUint16(8, fields.length, true);
  let extraOffset = directoryEnd;
  for (const [index, [tag, type, samples]] of fields.entries()) {
    const offset = 10 + 12 * index;
    view.setUint16(offset, tag, true);
    view.setUint16(offset + 2, type, true);
    view.setUint32(offset + 4, samples.length, true);
    if (type === 4) view.setUint32(offset + 8, tag === 273 ? strip : samples[0], true);
    else {
      let position = offset + 8;
      if (samples.length > 2) {
        position = extraOffset;
        view.setUint32(offset + 8, position, true);
        extraOffset += 2 * samples.length;
      }
      samples.forEach((sample, i) => view.setUint16(position + 2 * i, sample, true));
    }
  }
  if (isLittleEndian) return [header, new Uint8Array(values.buffer, values.byteOffset, values.byteLength)];
  const stripView = new DataView(new ArrayBuffer(values.byteLength));
  for (let i = 0; i < values.length; i++) stripView.setFloat64(i * 8, values[i], true);
  return [header, new Uint8Array(stripView.buffer)];
}

const crcTable = Uint32Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let i = 0; i < 8; i++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
  return value;
});
const encoder = new TextEncoder();
const max32 = 0xffffffff;

function zipRecord(length, signature, fields) {
  const record = new Uint8Array(length);
  const view = new DataView(record.buffer);
  view.setUint32(0, signature, true);
  for (const [offset, size, value] of fields) {
    if (size === 2) view.setUint16(offset, value, true);
    else if (size === 4) view.setUint32(offset, value, true);
    else view.setBigUint64(offset, BigInt(value), true);
  }
  return record;
}

export function createPairArchive(writable) {
  // Store the TIFF bytes directly. The central directory is the only data kept
  // for all entries when writing to disk.
  const pieces = [];
  const directory = [];
  let offset = 0;
  async function write(chunks) {
    if (writable) {
      for (const chunk of chunks) await writable.write(chunk);
    } else pieces.push(new Blob(chunks));
    for (const chunk of chunks) offset += chunk.byteLength ?? chunk.size;
  }

  async function append(name, chunks) {
    const filename = encoder.encode(name);
    let crc = 0xffffffff, size = 0;
    for (const chunk of chunks) {
      size += chunk.byteLength;
      for (let i = 0; i < chunk.length; i++) crc = crcTable[(crc ^ chunk[i]) & 255] ^ (crc >>> 8);
    }
    crc = (crc ^ 0xffffffff) >>> 0;
    const zip64Offset = offset >= max32;
    const local = zipRecord(30, 0x04034b50, [
      [4, 2, zip64Offset ? 45 : 20], [6, 2, 0x800], [12, 2, 33],
      [14, 4, crc], [18, 4, size], [22, 4, size], [26, 2, filename.length],
    ]);
    const central = zipRecord(46, 0x02014b50, [
      [4, 2, 45], [6, 2, zip64Offset ? 45 : 20], [8, 2, 0x800], [14, 2, 33],
      [16, 4, crc], [20, 4, size], [24, 4, size], [28, 2, filename.length],
      [30, 2, zip64Offset ? 12 : 0], [42, 4, zip64Offset ? max32 : offset],
    ]);
    const extra = zip64Offset ? zipRecord(12, 0x00080001, [[4, 8, offset]]) : new Uint8Array();
    const start = offset + local.byteLength + filename.byteLength;
    directory.push([central, filename, extra]);
    await write([local, filename, ...chunks]);
    return { name, start, end: start + size };
  }

  async function finish() {
    const start = offset;
    await write([new Blob(directory.flat())]);
    const size = offset - start;
    const count = directory.length;
    if (start >= max32 || size >= max32 || count >= 0xffff) {
      const zip64End = zipRecord(56, 0x06064b50, [
        [4, 8, 44], [12, 2, 45], [14, 2, 45], [24, 8, count], [32, 8, count],
        [40, 8, size], [48, 8, start],
      ]);
      const locator = zipRecord(20, 0x07064b50, [[8, 8, offset], [16, 4, 1]]);
      await write([zip64End, locator]);
    }
    const end = zipRecord(22, 0x06054b50, [
      [8, 2, Math.min(count, 0xffff)], [10, 2, Math.min(count, 0xffff)],
      [12, 4, Math.min(size, max32)], [16, 4, Math.min(start, max32)],
    ]);
    await write([end]);
    if (writable) { await writable.close(); return null; }
    return new Blob(pieces, { type: 'application/zip' });
  }
  return { append, finish };
}
