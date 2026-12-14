let pngCodec;
let heifCodec;
let avifCodec;

function geometry(width, height, channels = 3) {
  if (!Number.isSafeInteger(width * height * channels) || width < 1 || height < 1 || width * height * channels > 48_000_000) {
    throw new Error('图片尺寸无效或超过单张 4800 万通道样本的内存上限。');
  }
  return { width, height, channels };
}

function pageIndex(page, count, label) {
  if (page >= count) throw new Error(`所选${label}为 ${page + 1}，文件只有 ${count} ${label}。`);
}

function withoutAlpha(rgba, channels) {
  const values = new rgba.constructor(rgba.length / 4 * channels);
  for (let index = 0, j = 0; index < rgba.length; index += 4) {
    for (let c = 0; c < channels; c++) values[j++] = rgba[index + c];
  }
  return values;
}

export function cropRows(raster, rows) {
  if (!rows) return raster;
  const stride = raster.width * raster.channels;
  return { ...raster, values: raster.values.subarray(rows[0] * stride, rows[1] * stride) };
}

async function decodeTiff(file, page, rows) {
  if (!globalThis.GeoTIFF) importScripts('batch-image-codecs/geotiff.js');
  const tiff = file.size < 4 * 1024 * 1024
    ? await GeoTIFF.fromArrayBuffer(await file.arrayBuffer())
    : await GeoTIFF.fromBlob(file);
  const frames = await tiff.getImageCount();
  pageIndex(page, frames, '页');
  const image = await tiff.getImage(page);
  const directory = image.getFileDirectory();
  const photo = directory.PhotometricInterpretation ?? 1;
  const gray = photo === 0 || photo === 1;
  const raw = gray || photo === 2;
  const channels = gray ? 1 : 3;
  const dimensions = geometry(image.getWidth(), image.getHeight(), channels);
  const sourceBits = Array.from(directory.BitsPerSample ?? [8]);
  const sampleFormat = Array.from(directory.SampleFormat ?? [1]);
  const options = rows ? { window: [0, rows[0], dimensions.width, rows[1]] } : {};
  let values, bits = Math.max(...sourceBits.slice(0, channels));
  if (raw) {
    if (image.getSamplesPerPixel() < channels) throw new Error('TIFF 缺少颜色通道。');
    const samples = Array.from({ length: channels }, (_, index) => index);
    const planes = await image.readRasters({ ...options, samples });
    if (channels === 1) values = planes[0];
    else {
      const sameType = planes.every(plane => plane.constructor === planes[0].constructor);
      values = sameType ? new planes[0].constructor(planes[0].length * channels) : new Float64Array(planes[0].length * channels);
      for (let pixel = 0; pixel < planes[0].length; pixel++) {
        for (let c = 0; c < channels; c++) values[pixel * channels + c] = planes[c][pixel];
      }
    }
  } else {
    if (photo !== 3 && bits > 8) throw new Error('此高位深 TIFF 色彩模型无法按原始精度解码。');
    values = await image.readRGB({ ...options, interleave: true });
    if (values.length !== dimensions.width * (rows ? rows[1] - rows[0] : dimensions.height) * 3) {
      throw new Error('无法读取此 TIFF 的 RGB 通道。');
    }
    bits = 8;
  }
  return {
    ...dimensions, values, bits, frames, page, format: 'TIFF', inverted: photo === 0,
    detail: raw ? (sampleFormat.includes(3) ? '浮点样本' : '整数样本') : '已解码为 RGB',
  };
}

async function decodePng(file, page) {
  const codec = await (pngCodec ??= import('./batch-image-codecs/png.mjs'));
  const bytes = new Uint8Array(await file.arrayBuffer());
  const header = codec.readHeader(bytes);
  const gray = header.colorType === 0 || header.colorType === 4;
  const options = { outputDepth: header.depth === 16 ? 16 : 8 };
  const dimensions = geometry(header.width, header.height, gray ? 1 : 3);
  // acTL must precede IDAT. Reading the metadata avoids expanding all frames on frame 1.
  const view = new DataView(bytes.buffer);
  let frames = 1, animated = false;
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const size = view.getUint32(offset);
    const type = view.getUint32(offset + 4);
    if (type === 0x6163544c && size === 8 && offset + 20 <= bytes.length) {
      frames = view.getUint32(offset + 8);
      animated = true;
      break;
    }
    if (type === 0x49444154 || offset + 12 + size > bytes.length) break;
    offset += 12 + size;
  }
  pageIndex(page, frames, '帧');
  const rgba = animated
    ? codec.decodeFrames(bytes, { ...options, maxFrames: page + 1 }).frames[page]?.data
    : codec.decode(bytes, options).data;
  if (!rgba) throw new Error('无法解码所选 PNG 帧。');
  const values = withoutAlpha(rgba, dimensions.channels);
  if (gray && header.depth < 8) {
    const max = 2 ** header.depth - 1;
    for (let i = 0; i < values.length; i++) values[i] = Math.round(values[i] * max / 255);
  }
  return { ...dimensions, values, bits: gray ? header.depth : options.outputDepth, page, frames, format: animated ? 'APNG' : 'PNG' };
}

async function decodeHeif(file, page, format) {
  if (!heifCodec) {
    importScripts('batch-image-codecs/libheif.js');
    heifCodec = libheif({ locateFile: name => new URL(`batch-image-codecs/${name}`, self.location.href).href });
  }
  const codec = await heifCodec;
  const decoder = new codec.HeifDecoder();
  let images = [];
  let decoded;
  try {
    images = decoder.decode(new Uint8Array(await file.arrayBuffer()));
    if (!images.length) throw new Error(`无法读取此 ${format} 文件。`);
    images.sort((a, b) => Number(b.is_primary()) - Number(a.is_primary()));
    pageIndex(page, images.length, '图');
    const image = images[page];
    // The Emscripten distribution exposes these two methods as raw C functions.
    const pointer = image.handle.$$.ptr;
    const bits = Math.max(codec._heif_image_handle_get_luma_bits_per_pixel(pointer), codec._heif_image_handle_get_chroma_bits_per_pixel(pointer));
    if (bits < 1 || bits > 16) throw new Error('无法确认此 HEIF 图像的样本位深。');
    const highDepth = bits > 8;
    const chroma = highDepth ? codec.heif_chroma_interleaved_RRGGBB_LE : codec.heif_chroma_interleaved_RGB;
    const dimensions = geometry(image.get_width(), image.get_height());
    decoded = await codec.heif_js_decode_image2(image.handle, codec.heif_colorspace_RGB, chroma);
    if (!decoded || decoded.code) throw new Error(`${format} 解码失败（${bits} 位）。`);
    const plane = decoded.channels.find(channel => channel.id === codec.heif_channel_interleaved);
    if (!plane || plane.width !== dimensions.width || plane.height !== dimensions.height) throw new Error('解码后的尺寸和文件标记不一致。');
    const values = highDepth ? new Uint16Array(plane.width * plane.height * 3) : new Uint8Array(plane.width * plane.height * 3);
    const data = new DataView(plane.data.buffer, plane.data.byteOffset, plane.data.byteLength);
    const samplesPerRow = plane.width * 3;
    for (let y = 0; y < plane.height; y++) {
      const start = plane.stride * y;
      if (!highDepth) values.set(plane.data.subarray(start, start + samplesPerRow), y * samplesPerRow);
      else for (let i = 0; i < samplesPerRow; i++) values[y * samplesPerRow + i] = data.getUint16(start + i * 2, true);
    }
    return { ...dimensions, values, bits, page, frames: images.length, format, detail: '已解码为 RGB' };
  } finally {
    if (decoded?.image) codec.heif_image_release(decoded.image);
    for (const image of images) image.free();
    if (decoder.decoder) codec.heif_context_free(decoder.decoder);
  }
}

function avifHeader(bytes) {
  const data = new DataView(bytes);
  const containerSkip = new Map([
    [0x6d657461, 4], [0x69707270, 0], [0x6970636f, 0], // meta, iprp, ipco
    [0x6d6f6f76, 0], [0x7472616b, 0], [0x6d646961, 0], [0x6d696e66, 0], [0x7374626c, 0],
    [0x73747364, 8], [0x61763031, 78], // stsd, av01 visual sample entry
  ]);
  let bits = 0, animated = false;
  function scan(start, end, depth) {
    if (depth > 10) return;
    for (let offset = start; offset + 8 <= end;) {
      let size = data.getUint32(offset), header = 8;
      const type = data.getUint32(offset + 4);
      if (size === 1) {
        if (offset + 16 > end) return;
        header = 16;
        size = Number(data.getBigUint64(offset + 8));
      }
      if (size === 0) size = end - offset;
      if (!Number.isSafeInteger(size) || size < header || offset + size > end) return;
      const payload = offset + header;
      if (type === 0x6d6f6f76) animated = true;
      if (type === 0x61763143 && size >= header + 4) {
        const flags = data.getUint8(payload + 2);
        bits = Math.max(bits, flags & 0x40 ? (flags & 0x20 ? 12 : 10) : 8);
      }
      if (containerSkip.has(type)) scan(payload + containerSkip.get(type), offset + size, depth + 1);
      offset += size;
    }
  }
  scan(0, data.byteLength, 0);
  return { bits, animated };
}

async function decodeAvif(file, page) {
  const bytes = await file.arrayBuffer();
  const { bits, animated } = avifHeader(bytes);
  if (!bits) throw new Error('无法确认此 AVIF 文件的样本位深。');
  if (animated && bits === 8) return decodeNative(file, page, 'image/avif', 'AVIF');
  if (page && animated) throw new Error('高位深 AVIF 序列目前支持读取首帧。');
  pageIndex(page, 1, '帧');
  const codec = await (avifCodec ??= import('./batch-image-codecs/avif/decode.js'));
  const rgba = await codec.default(bytes, { bitDepth: bits });
  const dimensions = geometry(rgba.width, rgba.height);
  return { ...dimensions, values: withoutAlpha(rgba.data, 3), bits, page, frames: 1, format: 'AVIF', detail: '已解码为 RGB' };
}

async function decodeNative(file, page, mime, format) {
  if (globalThis.ImageDecoder && await ImageDecoder.isTypeSupported(mime)) {
    const decoder = new ImageDecoder({ type: mime, data: file.stream(), colorSpaceConversion: 'none' });
    let frame;
    try {
      await decoder.tracks.ready;
      if (!decoder.tracks.selectedTrack) throw new Error('文件没有可读取的图像轨道。');
      let frames = decoder.tracks.selectedTrack.frameCount;
      if (page && page >= frames) {
        await decoder.completed;
        frames = decoder.tracks.selectedTrack.frameCount;
      }
      pageIndex(page, frames, '帧');
      frame = (await decoder.decode({ frameIndex: page })).image;
      const dimensions = geometry(frame.codedWidth, frame.codedHeight);
      const rgba = new Uint8Array(dimensions.width * dimensions.height * 4);
      await frame.copyTo(rgba, { format: 'RGBA', layout: [{ offset: 0, stride: dimensions.width * 4 }] });
      return { ...dimensions, values: withoutAlpha(rgba, 3), bits: 8, page, frames: decoder.tracks.selectedTrack.frameCount, format, detail: '已解码为 RGB' };
    } catch (error) {
      if (page) throw error;
    } finally {
      frame?.close();
      decoder.close();
    }
  }
  if (page) throw new Error('此浏览器的图像解码器无法读取所选帧。');
  const bitmap = await createImageBitmap(file, { imageOrientation: 'none', premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
  try {
    const dimensions = geometry(bitmap.width, bitmap.height);
    const context = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d', { willReadFrequently: true });
    context.drawImage(bitmap, 0, 0);
    const rgba = context.getImageData(0, 0, bitmap.width, bitmap.height).data;
    return { ...dimensions, values: withoutAlpha(rgba, 3), bits: 8, page, frames: 1, format, detail: '浏览器 RGB 解码' };
  } finally {
    bitmap.close();
  }
}

export async function decodeImage(file, page, rows) {
  const extension = file.name.split('.').at(-1).toLowerCase();
  if (extension === 'tiff' || extension === 'tif') return decodeTiff(file, page, rows);
  if (extension === 'png' || extension === 'apng') return cropRows(await decodePng(file, page), rows);
  if (extension === 'heic' || extension === 'heif') return cropRows(await decodeHeif(file, page, 'HEIF'), rows);
  if (extension === 'avif') return cropRows(await decodeAvif(file, page), rows);
  const format = /^jpe?g$/.test(extension) ? 'jpeg' : extension;
  return cropRows(await decodeNative(file, page, `image/${format}`, format.toUpperCase()), rows);
}
