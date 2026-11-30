import test from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import { crop, decodePng, difference, encodePng, imageSize, shrink } from '../server/image.mjs';

const gradient = (width, height) => {
  const data = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) data.set([(x * 7) & 255, (y * 5) & 255, (x * y) & 255], (y * width + x) * 3);
  }
  return { width, height, data };
};

// A PNG written by hand with a given filter on every line, bit depth and colour type, to read back.
const handPng = ({ width, height, depth, type, filter, samples }) => {
  const channels = { 0: 1, 2: 3, 4: 2, 6: 4 }[type];
  const step = channels * depth / 8;
  const stride = width * step;
  const plain = Buffer.alloc(stride * height);
  for (let i = 0; i < width * height; i += 1) {
    for (let c = 0; c < channels; c += 1) {
      const value = samples(i, c);
      if (depth === 16) plain.writeUInt16BE(value * 257, (i * channels + c) * 2); else plain[i * channels + c] = value;
    }
  }
  const raw = Buffer.alloc((stride + 1) * height);
  const paeth = (a, b, c) => {
    const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = filter;
    for (let x = 0; x < stride; x += 1) {
      const left = x >= step ? plain[y * stride + x - step] : 0;
      const up = y ? plain[(y - 1) * stride + x] : 0;
      const corner = y && x >= step ? plain[(y - 1) * stride + x - step] : 0;
      const predicted = [0, left, up, (left + up) >> 1, paeth(left, up, corner)][filter];
      raw[y * (stride + 1) + 1 + x] = (plain[y * stride + x] - predicted) & 0xff;
    }
  }
  const chunk = (name, body) => {
    const out = Buffer.alloc(12 + body.length);
    out.writeUInt32BE(body.length, 0);
    out.write(name, 4, 'latin1');
    body.copy(out, 8);
    return out;   // the reader does not check the CRC
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = depth;
  header[9] = type;
  const packed = deflateSync(raw);
  const half = packed.length >> 1;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', header), chunk('sRGB', Buffer.from([0])),
    chunk('IDAT', packed.subarray(0, half)), chunk('IDAT', packed.subarray(half)), chunk('IEND', Buffer.alloc(0))]);
};

test('a picture written as PNG reads back the same', () => {
  const image = gradient(37, 23);
  const file = encodePng(image);
  assert.deepEqual(imageSize(file), { width: 37, height: 23 });
  const back = decodePng(file);
  assert.equal(back.width, 37);
  assert.ok(back.data.equals(image.data));
});

test('every filter, 8 and 16 bits, with and without alpha and in grey are read', () => {
  const image = gradient(9, 7);
  for (const filter of [0, 1, 2, 3, 4]) {
    for (const depth of [8, 16]) {
      for (const type of [2, 6]) {
        const file = handPng({ width: 9, height: 7, depth, type, filter, samples: (i, c) => (c < 3 ? image.data[i * 3 + c] : 255) });
        assert.ok(decodePng(file).data.equals(image.data), `filter ${filter}, ${depth} bits, type ${type}`);
      }
    }
  }
  const grey = decodePng(handPng({ width: 9, height: 7, depth: 8, type: 4, filter: 4, samples: (i, c) => (c ? 255 : i) }));
  assert.deepEqual([...grey.data.subarray(15, 18)], [5, 5, 5]);
  assert.throws(() => decodePng(Buffer.from('not a picture at all, just some words to fill it')), /not a PNG/);
});

test('cropping, shrinking and comparing', () => {
  const image = gradient(40, 30);
  const piece = crop(image, 10, 5, 8, 4);
  assert.deepEqual([piece.width, piece.height], [8, 4]);
  assert.deepEqual([...piece.data.subarray(0, 3)], [70, 25, 50]);
  assert.deepEqual([crop(image, 35, 28, 20, 20).width, crop(image, 35, 28, 20, 20).height], [5, 2]);
  const small = shrink(image, 10);
  assert.deepEqual([small.width, small.height], [10, 8]);
  assert.equal(shrink(image, 80), image);

  assert.deepEqual(difference(image, gradient(40, 30)), { fraction: 0, box: null });
  const other = gradient(40, 30);
  other.data.set([255, 255, 255], (12 * 40 + 20) * 3);
  other.data.set([255, 255, 255], (14 * 40 + 23) * 3);
  other.data[0] += 5;   // too little to count
  assert.deepEqual(difference(image, other), { fraction: 2 / 1200, box: [20, 12, 4, 3] });
  assert.equal(difference(image, small), null);
});
