// Pictures on the server without dependencies: read a PNG, cut a piece out, write a PNG, and tell whether two
// pictures are the same. The app sends PNG when asked (`format: 'png'`); JPEG is never decoded here.
import { deflateSync, inflateSync } from 'node:zlib';

// Own table: `zlib.crc32` only exists in recent versions of Node.
const crcTable = new Uint32Array(256);
for (let n = 0; n < 256; n += 1) {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  crcTable[n] = c >>> 0;
}
const crc32 = (data) => {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i += 1) c = crcTable[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};

// Width and height of a PNG or JPEG.
export function imageSize(data) {
  if (data.length > 24 && data.readUInt32BE(0) === 0x89504e47) return { width: data.readUInt32BE(16), height: data.readUInt32BE(20) };
  for (let offset = 2; offset + 9 < data.length && data[offset] === 0xff;) {
    const marker = data[offset + 1];
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { width: data.readUInt16BE(offset + 7), height: data.readUInt16BE(offset + 5) };
    }
    offset += 2 + data.readUInt16BE(offset + 2);
  }
  return null;
}

// A PNG as { width, height, data }, three bytes a pixel (RGB). Reads what phones and browsers write: 8 or 16 bits
// a channel, grey, RGB or palette, with or without alpha (dropped), not interlaced.
export function decodePng(file) {
  if (file.length < 33 || file.readUInt32BE(0) !== 0x89504e47 || file.readUInt32BE(4) !== 0x0d0a1a0a) throw new Error('not a PNG');
  let width = 0, height = 0, depth = 0, type = 0, interlace = 0, palette = null;
  const parts = [];
  for (let offset = 8; offset + 12 <= file.length;) {
    const length = file.readUInt32BE(offset);
    const name = file.toString('latin1', offset + 4, offset + 8);
    const body = file.subarray(offset + 8, offset + 8 + length);
    if (name === 'IHDR') {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      depth = body[8];
      type = body[9];
      interlace = body[12];
    } else if (name === 'PLTE') palette = body;
    else if (name === 'IDAT') parts.push(body);
    else if (name === 'IEND') break;
    offset += 12 + length;
  }
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[type];
  if (!channels || interlace || (depth !== 8 && depth !== 16) || (type === 3 && !palette)) {
    throw new Error(`a PNG this cannot read (colour type ${type}, ${depth} bits${interlace ? ', interlaced' : ''})`);
  }
  const bytes = depth / 8;
  const step = channels * bytes;
  const stride = width * step;
  const raw = inflateSync(Buffer.concat(parts));
  if (raw.length < (stride + 1) * height) throw new Error('a PNG cut short');
  const data = Buffer.alloc(width * height * 3);
  let previous = Buffer.alloc(stride);
  let line = Buffer.alloc(stride);
  for (let y = 0; y < height; y += 1) {
    const start = y * (stride + 1);
    const filter = raw[start];
    for (let x = 0; x < stride; x += 1) {
      const value = raw[start + 1 + x];
      const left = x >= step ? line[x - step] : 0;
      const up = previous[x];
      let predicted = 0;
      if (filter === 1) predicted = left;
      else if (filter === 2) predicted = up;
      else if (filter === 3) predicted = (left + up) >> 1;
      else if (filter === 4) {
        const corner = x >= step ? previous[x - step] : 0;
        const estimate = left + up - corner;
        const a = Math.abs(estimate - left), b = Math.abs(estimate - up), c = Math.abs(estimate - corner);
        predicted = a <= b && a <= c ? left : b <= c ? up : corner;
      }
      line[x] = (value + predicted) & 0xff;
    }
    for (let x = 0; x < width; x += 1) {
      const from = x * step;
      const to = (y * width + x) * 3;
      if (type === 2 || type === 6) {
        data[to] = line[from];
        data[to + 1] = line[from + bytes];
        data[to + 2] = line[from + 2 * bytes];
      } else if (type === 3) {
        const entry = line[from] * 3;
        data[to] = palette[entry];
        data[to + 1] = palette[entry + 1];
        data[to + 2] = palette[entry + 2];
      } else {
        data[to] = data[to + 1] = data[to + 2] = line[from];
      }
    }
    [previous, line] = [line, previous];
  }
  return { width, height, data };
}

const chunk = (name, body) => {
  const out = Buffer.alloc(12 + body.length);
  out.writeUInt32BE(body.length, 0);
  out.write(name, 4, 'latin1');
  body.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + body.length)), 8 + body.length);
  return out;
};

// An RGB picture as a PNG file. Each line takes whichever of the plain, left and up filters leaves the least.
export function encodePng({ width, height, data }) {
  const stride = width * 3;
  const raw = Buffer.alloc((stride + 1) * height);
  const tries = [Buffer.alloc(stride), Buffer.alloc(stride), Buffer.alloc(stride)];
  for (let y = 0; y < height; y += 1) {
    const sums = [0, 0, 0];
    for (let x = 0; x < stride; x += 1) {
      const value = data[y * stride + x];
      const left = x >= 3 ? data[y * stride + x - 3] : 0;
      const up = y > 0 ? data[(y - 1) * stride + x] : 0;
      const values = [value, (value - left) & 0xff, (value - up) & 0xff];
      for (let f = 0; f < 3; f += 1) {
        tries[f][x] = values[f];
        sums[f] += values[f] < 128 ? values[f] : 256 - values[f];
      }
    }
    const best = sums.indexOf(Math.min(...sums));
    raw[y * (stride + 1)] = best;
    tries[best].copy(raw, y * (stride + 1) + 1);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0)),
  ]);
}

// The piece of a picture inside a rectangle of pixels, clipped to the picture.
export function crop(image, x, y, width, height) {
  const left = Math.min(Math.max(Math.round(x), 0), image.width - 1);
  const top = Math.min(Math.max(Math.round(y), 0), image.height - 1);
  const w = Math.min(Math.max(Math.round(width), 1), image.width - left);
  const h = Math.min(Math.max(Math.round(height), 1), image.height - top);
  const data = Buffer.alloc(w * h * 3);
  for (let row = 0; row < h; row += 1) {
    image.data.copy(data, row * w * 3, ((top + row) * image.width + left) * 3, ((top + row) * image.width + left + w) * 3);
  }
  return { width: w, height: h, data };
}

// A picture made smaller by averaging blocks of pixels (never larger).
export function shrink(image, width) {
  if (width >= image.width) return image;
  const height = Math.max(Math.round(image.height * width / image.width), 1);
  const data = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y += 1) {
    const top = Math.floor(y * image.height / height);
    const bottom = Math.max(Math.floor((y + 1) * image.height / height), top + 1);
    for (let x = 0; x < width; x += 1) {
      const left = Math.floor(x * image.width / width);
      const right = Math.max(Math.floor((x + 1) * image.width / width), left + 1);
      let r = 0, g = 0, b = 0;
      for (let sy = top; sy < bottom; sy += 1) {
        for (let sx = left; sx < right; sx += 1) {
          const at = (sy * image.width + sx) * 3;
          r += image.data[at];
          g += image.data[at + 1];
          b += image.data[at + 2];
        }
      }
      const count = (bottom - top) * (right - left);
      const to = (y * width + x) * 3;
      data[to] = r / count;
      data[to + 1] = g / count;
      data[to + 2] = b / count;
    }
  }
  return { width, height, data };
}

// How much of a picture differs from another: `fraction` of the pixels (a channel apart by more than `threshold`)
// and the `box` [x, y, width, height] around them, in the picture's own pixels. `null` when the sizes differ.
export function difference(a, b, threshold = 12) {
  if (!a || !b || a.width !== b.width || a.height !== b.height) return null;
  let count = 0, left = a.width, top = a.height, right = -1, bottom = -1;
  for (let y = 0; y < a.height; y += 1) {
    for (let x = 0; x < a.width; x += 1) {
      const at = (y * a.width + x) * 3;
      if (Math.abs(a.data[at] - b.data[at]) <= threshold && Math.abs(a.data[at + 1] - b.data[at + 1]) <= threshold &&
          Math.abs(a.data[at + 2] - b.data[at + 2]) <= threshold) continue;
      count += 1;
      if (x < left) left = x;
      if (x > right) right = x;
      if (y < top) top = y;
      if (y > bottom) bottom = y;
    }
  }
  return { fraction: count / (a.width * a.height), box: count ? [left, top, right - left + 1, bottom - top + 1] : null };
}
