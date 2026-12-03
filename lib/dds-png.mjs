// Exact JavaScript port of Hitomiri.Core.OriginalDds (DXT1/DXT3/DXT5/RGB24/RGBA32)
// plus zero-dependency RGBA32 -> PNG encoder using Node's built-in zlib.

import { deflateSync } from 'node:zlib';

const MAGIC_DDS = 0x20534444;
const DXT1 = 0x31545844;
const DXT3 = 0x33545844;
const DXT5 = 0x35545844;

function lowestBitShift(mask) {
  for (let t = 0; t < 32; t++) {
    if ((mask & (1 << t)) !== 0) return t;
  }
  return 0;
}

export function decodeDds(bytes) {
  if (!bytes || bytes.length < 128) return null;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const D = (i) => dv.getInt32(4 * i, true);
  const t = D(0) !== MAGIC_DDS ? -1 : 0;
  let height = D(3 + t);
  let width = D(4 + t);
  const g = D(20 + t);
  const m = (g & 4) !== 0 ? D(21 + t) : 0;
  const p = D(22 + t);
  const k = D(23 + t);
  const b = D(24 + t);
  const y = D(25 + t);
  const s = D(26 + t);
  const alphaPixels = (g & 1) !== 0;
  const rgb = (g & 64) !== 0;

  let kind;
  if (!rgb && m === DXT1) kind = 1;
  else if (!rgb && m === DXT3) kind = 3;
  else if (!rgb && m === DXT5) kind = 5;
  else if (rgb && !alphaPixels && p === 24) kind = 24;
  else if (rgb && alphaPixels && p === 32) kind = 32;
  else return null;

  if (kind < 24) {
    height = (height >>> 2) << 2;
    width = (width >>> 2) << 2;
  }
  if (width <= 0 || height <= 0) return null;

  const c = 128 + 4 * t;
  const out = new Uint8Array(width * height * 4);

  if (kind >= 24) {
    const bpp = kind / 8;
    if (c + width * height * bpp > bytes.length) return null;
    const A = lowestBitShift(k);
    const X = lowestBitShift(b);
    const C = lowestBitShift(y);
    const T = lowestBitShift(s);
    for (let i = 0; i < width * height; i++) {
      const at = c + i * bpp;
      const n =
        bytes[at] |
        (bytes[at + 1] << 8) |
        (bytes[at + 2] << 16) |
        (bpp === 4 ? bytes[at + 3] << 24 : 0);
      out[4 * i] = ((n & k) >>> A) & 0xff;
      out[4 * i + 1] = ((n & b) >>> X) & 0xff;
      out[4 * i + 2] = ((n & y) >>> C) & 0xff;
      out[4 * i + 3] = bpp === 4 ? (((n & s) >>> T) & 0xff) : 255;
    }
    return { width, height, rgba: out };
  }

  const block = kind === 1 ? 8 : 16;
  const bw = width >> 2;
  const bh = height >> 2;
  if (c + bw * bh * block > bytes.length) return null;

  const colors = new Uint8Array(16);
  const alpha = new Uint8Array(16);
  const unpackRgb = (v, idx) => {
    colors[4 * idx] = Math.trunc((((v >> 11) & 31) * 255) / 31);
    colors[4 * idx + 1] = Math.trunc((((v >> 5) & 63) * 255) / 63);
    colors[4 * idx + 2] = Math.trunc(((v & 31) * 255) / 31);
  };

  for (let by = 0; by < bh; by++) {
    for (let bx = 0; bx < bw; bx++) {
      const at = c + (by * bw + bx) * block;
      const colorAt = kind === 1 ? at : at + 8;
      alpha.fill(255);

      if (kind === 3) {
        for (let i = 0; i < 16; i++) {
          const v = (bytes[at + (i >> 1)] >> (4 * (i & 1))) & 15;
          alpha[i] = v * 17;
        }
      } else if (kind === 5) {
        const a0 = bytes[at];
        const a1 = bytes[at + 1];
        let bits = 0n;
        for (let i = 0; i < 6; i++) bits |= BigInt(bytes[at + 2 + i]) << BigInt(8 * i);
        for (let i = 0; i < 16; i++) {
          const code = Number((bits >> BigInt(3 * i)) & 7n);
          if (code === 0) alpha[i] = a0;
          else if (code === 1) alpha[i] = a1;
          else if (a0 > a1) alpha[i] = Math.trunc(((8 - code) * a0 + (code - 1) * a1) / 7);
          else if (code === 6) alpha[i] = 0;
          else if (code === 7) alpha[i] = 255;
          else alpha[i] = Math.trunc(((6 - code) * a0 + (code - 1) * a1) / 5);
        }
      }

      const c0 = bytes[colorAt] | (bytes[colorAt + 1] << 8);
      const c1 = bytes[colorAt + 2] | (bytes[colorAt + 3] << 8);
      unpackRgb(c0, 0);
      unpackRgb(c1, 1);

      for (let ch = 0; ch < 3; ch++) {
        if (kind !== 1 || c0 > c1) {
          colors[8 + ch] = Math.trunc((2 * colors[ch] + colors[4 + ch]) / 3);
          colors[12 + ch] = Math.trunc((colors[ch] + 2 * colors[4 + ch]) / 3);
        } else {
          colors[8 + ch] = Math.trunc((colors[ch] + colors[4 + ch]) / 2);
          colors[12 + ch] = 0;
        }
      }

      const indices =
        (bytes[colorAt + 4] |
          (bytes[colorAt + 5] << 8) |
          (bytes[colorAt + 6] << 16) |
          (bytes[colorAt + 7] << 24)) >>>
        0;
      for (let i = 0; i < 16; i++) {
        const idx = (indices >>> (2 * i)) & 3;
        const x = (bx << 2) + (i & 3);
        const yy = (by << 2) + (i >> 2);
        const to = (yy * width + x) << 2;
        out[to] = colors[4 * idx];
        out[to + 1] = colors[4 * idx + 1];
        out[to + 2] = colors[4 * idx + 2];
        out[to + 3] = alpha[i];
      }
    }
  }
  return { width, height, rgba: out };
}

const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const CRC32_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) >>> 0 : c >>> 1;
  CRC32_TABLE[n] = c;
}

export function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = (CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)) >>> 0;
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.allocUnsafe(4);
  lenBuf.writeUInt32BE(data.length >>> 0, 0);
  const body = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.allocUnsafe(4);
  crcBuf.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([lenBuf, body, crcBuf]);
}

export function encodeRgbaToPng(width, height, rgba) {
  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.allocUnsafe(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const dst = y * (stride + 1);
    raw[dst] = 0;
    raw.set(rgba.subarray(y * stride, (y + 1) * stride), dst + 1);
  }
  const idat = deflateSync(raw, { level: 6 });
  return Buffer.concat([
    PNG_SIG,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

export function ddsToPng(ddsBytes) {
  const img = decodeDds(ddsBytes);
  if (!img) return null;
  return encodeRgbaToPng(img.width, img.height, img.rgba);
}
