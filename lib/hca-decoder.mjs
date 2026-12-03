// Exact JavaScript port of Hitomiri.Core.CriwareModes, OptionHcaStream, OptionHcaWav,
// and VGAudio's MIT-licensed CriHcaDecoder (MDCT + ATH + HFR + Intensity Stereo + Type1/56 cipher).

import { inflateRawSync } from 'node:zlib';
import fs from 'node:fs';
import path from 'node:path';
import { parseAcbDocument } from './utf-acb.mjs';

// ---------------------------------------------------------------------------
// CRIWARE key presets (exact match with Hitomiri.Core.CriwareModePresets)
// ---------------------------------------------------------------------------
export const CRIWARE_KEYS = Object.freeze({
  SDHD: (0x0074ff1fn << 32n) | 0xce264700n,
  SDGS: (0x0076c19bn << 32n) | 0xde43685cn,
  SDHJ: (0x006b4619n << 32n) | 0x14d5756bn,
});

export function parseHcaKeyText(raw) {
  if (raw === null || raw === undefined) return null;
  let s = String(raw).trim();
  if (!s) return null;
  const hex = s.startsWith('0x') || s.startsWith('0X');
  let digits = hex ? s.slice(2) : s;
  if (digits.startsWith('+')) digits = digits.slice(1);
  if (!digits) return null;
  if (hex && !/^[0-9a-fA-F]+$/.test(digits)) return null;
  if (!hex && !/^[0-9]+$/.test(digits)) return null;
  const value = BigInt(hex ? `0x${digits}` : digits);
  if (value < 0n || value > 0xffffffffffffffffn) return null;
  return value;
}

export function resolveCriwareKey(mode, explicitKeyText) {
  const explicit = parseHcaKeyText(explicitKeyText);
  if (explicit !== null) return { key: explicit, label: 'CUSTOM_KEY' };
  const normalized = String(mode ?? '').trim().toUpperCase();
  if (Object.prototype.hasOwnProperty.call(CRIWARE_KEYS, normalized)) {
    return { key: CRIWARE_KEYS[normalized], label: normalized };
  }
  const envKey = parseHcaKeyText(process.env.HITOMIRI_HCA_KEY);
  if (envKey !== null) return { key: envKey, label: 'HITOMIRI_HCA_KEY' };
  return { key: CRIWARE_KEYS.SDHD, label: 'SDHD' };
}

export function effectiveHcaKey(keycode, subkey) {
  const s = BigInt(subkey & 0xffff);
  if (s === 0n) return keycode & 0xffffffffffffffffn;
  const inv = (~s) & 0xffffn;
  const mul = (s << 16n) | ((inv + 2n) & 0xffffffffffffffffn);
  return (keycode * mul) & 0xffffffffffffffffn;
}

// ---------------------------------------------------------------------------
// CRC16 (exact table from OptionHcaStream.cs)
// ---------------------------------------------------------------------------
const CRC16_TABLE = new Uint16Array([
  0x0000, 0x8005, 0x800f, 0x000a, 0x801b, 0x001e, 0x0014, 0x8011, 0x8033, 0x0036, 0x003c, 0x8039,
  0x0028, 0x802d, 0x8027, 0x0022, 0x8063, 0x0066, 0x006c, 0x8069, 0x0078, 0x807d, 0x8077, 0x0072,
  0x0050, 0x8055, 0x805f, 0x005a, 0x804b, 0x004e, 0x0044, 0x8041, 0x80c3, 0x00c6, 0x00cc, 0x80c9,
  0x00d8, 0x80dd, 0x80d7, 0x00d2, 0x00f0, 0x80f5, 0x80ff, 0x00fa, 0x80eb, 0x00ee, 0x00e4, 0x80e1,
  0x00a0, 0x80a5, 0x80af, 0x00aa, 0x80bb, 0x00be, 0x00b4, 0x80b1, 0x8093, 0x0096, 0x009c, 0x8099,
  0x0088, 0x808d, 0x8087, 0x0082, 0x8183, 0x0186, 0x018c, 0x8189, 0x0198, 0x819d, 0x8197, 0x0192,
  0x01b0, 0x81b5, 0x81bf, 0x01ba, 0x81ab, 0x01ae, 0x01a4, 0x81a1, 0x01e0, 0x81e5, 0x81ef, 0x01ea,
  0x81fb, 0x01fe, 0x01f4, 0x81f1, 0x81d3, 0x01d6, 0x01dc, 0x81d9, 0x01c8, 0x81cd, 0x81c7, 0x01c2,
  0x0140, 0x8145, 0x814f, 0x014a, 0x815b, 0x015e, 0x0154, 0x8151, 0x8173, 0x0176, 0x017c, 0x8179,
  0x0168, 0x816d, 0x8167, 0x0162, 0x8123, 0x0126, 0x012c, 0x8129, 0x0138, 0x813d, 0x8137, 0x0132,
  0x0110, 0x8115, 0x811f, 0x011a, 0x810b, 0x010e, 0x0104, 0x8101, 0x8303, 0x0306, 0x030c, 0x8309,
  0x0318, 0x831d, 0x8317, 0x0312, 0x0330, 0x8335, 0x833f, 0x033a, 0x832b, 0x032e, 0x0324, 0x8321,
  0x0360, 0x8365, 0x836f, 0x036a, 0x837b, 0x037e, 0x0374, 0x8371, 0x8353, 0x0356, 0x035c, 0x8359,
  0x0348, 0x834d, 0x8347, 0x0342, 0x03c0, 0x83c5, 0x83cf, 0x03ca, 0x83db, 0x03de, 0x03d4, 0x83d1,
  0x83f3, 0x03f6, 0x03fc, 0x83f9, 0x03e8, 0x83ed, 0x83e7, 0x03e2, 0x83a3, 0x03a6, 0x03ac, 0x83a9,
  0x03b8, 0x83bd, 0x83b7, 0x03b2, 0x0390, 0x8395, 0x839f, 0x039a, 0x838b, 0x038e, 0x0384, 0x8381,
  0x0280, 0x8285, 0x828f, 0x028a, 0x829b, 0x029e, 0x0294, 0x8291, 0x82b3, 0x02b6, 0x02bc, 0x82b9,
  0x02a8, 0x82ad, 0x82a7, 0x02a2, 0x82e3, 0x02e6, 0x02ec, 0x82e9, 0x02f8, 0x82fd, 0x82f7, 0x02f2,
  0x02d0, 0x82d5, 0x82df, 0x02da, 0x82cb, 0x02ce, 0x02c4, 0x82c1, 0x8243, 0x0246, 0x024c, 0x8249,
  0x0258, 0x825d, 0x8257, 0x0252, 0x0270, 0x8275, 0x827f, 0x027a, 0x826b, 0x026e, 0x0264, 0x8261,
  0x0220, 0x8225, 0x822f, 0x022a, 0x823b, 0x023e, 0x0234, 0x8231, 0x8213, 0x0216, 0x021c, 0x8219,
  0x0208, 0x820d, 0x8207, 0x0202,
]);

export function hcaCrc16(data, offset, count) {
  let sum = 0;
  const end = offset + count;
  for (let i = offset; i < end; i++) {
    sum = (((sum << 8) & 0xffff) ^ CRC16_TABLE[((sum >> 8) ^ data[i]) & 0xff]) & 0xffff;
  }
  return sum;
}

// ---------------------------------------------------------------------------
// HCA Cipher Tables (exact port of VGAudio CriHcaKey.cs)
// ---------------------------------------------------------------------------
function createRandomRow(seed) {
  const row = new Uint8Array(16);
  let xor = (seed >> 4) & 0xf;
  const mult = ((seed & 1) << 3) | 5;
  const inc = (seed & 0xe) | 1;
  for (let i = 0; i < 16; i++) {
    xor = (xor * mult + inc) & 0xf;
    row[i] = xor;
  }
  return row;
}

const KEY_ROWS = Array.from({ length: 256 }, (_, i) => createRandomRow(i));

function shuffleKeyTable(tableIn) {
  const table = new Uint8Array(256);
  let x = 0;
  let outPos = 1;
  for (let i = 0; i < 256; i++) {
    x = (x + 17) & 0xff;
    if (tableIn[x] !== 0 && tableIn[x] !== 0xff) {
      table[outPos++] = tableIn[x];
    }
  }
  table[0xff] = 0xff;
  return table;
}

export function buildDecryptionTableType1() {
  const table = new Uint8Array(256);
  let xor = 0;
  let outPos = 1;
  for (let i = 0; i < 256; i++) {
    xor = (xor * 13 + 11) & 0xff;
    if (xor !== 0 && xor !== 0xff) table[outPos++] = xor;
  }
  table[0xff] = 0xff;
  return table;
}

export function buildDecryptionTableType56(keyCode) {
  const k = (keyCode - 1n) & 0xffffffffffffffffn;
  const kc = new Uint8Array(8);
  for (let i = 0; i < 8; i++) kc[i] = Number((k >> BigInt(i * 8)) & 0xffn);
  const seed = new Uint8Array([
    kc[1], kc[6] ^ kc[1], kc[2] ^ kc[3], kc[2],
    kc[1] ^ kc[2], kc[3] ^ kc[4], kc[3], kc[2] ^ kc[3],
    kc[4] ^ kc[5], kc[4], kc[3] ^ kc[4], kc[5] ^ kc[6],
    kc[5], kc[4] ^ kc[5], kc[6] ^ kc[1], kc[6],
  ]);
  const table = new Uint8Array(256);
  const row = KEY_ROWS[kc[0]];
  for (let r = 0; r < 16; r++) {
    const col = KEY_ROWS[seed[r]];
    for (let c = 0; c < 16; c++) {
      table[16 * r + c] = ((row[r] << 4) | col[c]) & 0xff;
    }
  }
  return shuffleKeyTable(table);
}

// ---------------------------------------------------------------------------
// Unpack VGAudio CriHcaTables (exact binary payload from CriHcaTables.cs)
// ---------------------------------------------------------------------------
const PACKED_TABLES_B64 =
  'AWIHAAB80IVxA0EMhWHBstntpMfUazzQO1LwH9J3qFmiRiznQmf6IyXxzEKcHKOShLTwlIIQazzOPOzgtj/OrHi/4AKI93FBfl+DWcRbkOpmRYvVpyG4GbkZ+RlmW0KmyzHlUttuT/8ekbB4qu3nqCpuv7BsMzOEZSHQMlpGZETXy+9rcP/N3PfSOY/S97f70nWq73d4OY+Kz9mz0mO0U75XO41CxIR4+yrxZAxm0D3iXZiqjYFYs0amDzod0QHt0Q61qYoKyinF6bBkjBPTpwyEwYMBQgEUAMDB+rZtj9H4PWXdnfeuzJI4DALf81zXdYBNLGHeGFf6E42oTBGnPxShCo3pnxifmD9ZH9mvnCfuA+/GvwlEKCIRs4SkJCM5KVCJKlSDBrWgAz0ahmEEE5jBsiwr2LZt3/fjOC4MwYMBwDAAALBXa9u+fUvgDyGEMSaEUMoY45wLIaRUSmmtjbHWOud9CCHGlHLOpdTaWu9jjDnX2vuce9/7CIIHA4BhAABgn6+27V+XAAAhQpgQShnjXEiplNbGWud8CDGmnEutrfUx5lr7nPveD9UAKv+en6CgoaKio6Slpaanp6ipqqqrrK2urq+wsbGys7S1tra3uLm6uru8vb6/wMHBwsPExcbHyMnJysvMzc7P0NHS09TV1tfY2drb3N3e3+Dh4uPk5ebn6Onq6+3u7/Dx8vP09ff4+fr7/P0HoQmAAPAENTq4gwE7OMVwO2iSuzsJqAQ8AIIwPEwoYTwXP4s8kjmoPL1/xzwQEek8zXcGPcSPGT1c0y09Q0ZDPcHsWT2oy3E9HnSFPROkkj20eKA9IvWuPZ4cvj178s09HXrePe227z0r1gANgwO0EAEQALNt27bbybZt27y7zbZt23rK1rdt2x6Ia4si0iSorDzNVUNijUYydmpbqX1dZO3wQcLscdLRa5bYfFounUqbcm32Tnm96oDMfHlcopqcl+W21+T+vXtS59kzKRD0Tjr2/yTd//+SfmovjUZ6yJRegZI1LEqcViXLXftc/FyXn67VizDgSwnqLylLbIlKfLxXjWvdanPzQ32COjThzNkW5A9qw6VqHcns2JXYDrClYm8CnfpxY90gjNihLB80ki/mGPIeGE/kmkns7jSVgk7TcR0xi7O35lDIZR4lQhbw1GkRpW8tYdbYZQQFLidq8kpsXq4iMGE1e6uvpWyLdTg1Wk+tkhto57uBIdc3cnr0JjrHb2LArs38LWLwfZtBgyiDXyNMDt0x6Zhksqu7RRPD4vdzi4IBFktKKds7KD/HK6/W5HxQaXFd2fxSSfysRNgoD92VjQHKkXClRayyJ1H5n6K0SVdcM5SITOVwluKVc3rO2Q==';

const TYPE_SIZES = [1, 1, 2, 2, 2, 4, 4, 8, 8, 4, 8];

function readTypedArray(dv, state, storedTypeId, outTypeId, length) {
  if (length === 0xffff) return null;
  const elemSize = TYPE_SIZES[storedTypeId];
  const raw = new Array(length);
  for (let i = 0; i < length; i++) {
    let v;
    switch (storedTypeId) {
      case 0: v = dv.getUint8(state.pos); break;
      case 1: v = dv.getInt8(state.pos); break;
      case 2: v = dv.getUint16(state.pos, true); break;
      case 3: v = dv.getInt16(state.pos, true); break;
      case 4: v = dv.getUint16(state.pos, true); break;
      case 5: v = dv.getInt32(state.pos, true); break;
      case 6: v = dv.getUint32(state.pos, true); break;
      case 7: v = Number(dv.getBigInt64(state.pos, true)); break;
      case 8: v = Number(dv.getBigUint64(state.pos, true)); break;
      case 9: v = dv.getFloat32(state.pos, true); break;
      case 10: v = dv.getFloat64(state.pos, true); break;
      default: throw new Error(`Unsupported packed type ${storedTypeId}`);
    }
    state.pos += elemSize;
    raw[i] = v;
  }
  if (outTypeId === 0) return Uint8Array.from(raw);
  if (outTypeId === 1) return Int8Array.from(raw);
  if (outTypeId === 10) return Float64Array.from(raw);
  return raw;
}

function unpackInternal(dv, state, outTypeId, storedTypeId, depth, dims) {
  if (depth === dims.length - 1) return readTypedArray(dv, state, storedTypeId, outTypeId, dims[depth]);
  const arr = new Array(dims[depth]);
  for (let i = 0; i < dims[depth]; i++) {
    arr[i] = unpackInternal(dv, state, outTypeId, storedTypeId, depth + 1, dims);
  }
  return arr;
}

function unpackArray(dv, state, outTypeId, rank) {
  const modeType = dv.getUint8(state.pos++);
  if (modeType === 0xff) return null;
  const mode = (modeType >> 4) & 0xf;
  const storedTypeId = modeType & 0xf;
  if (mode === 0) {
    const length = dv.getUint16(state.pos, true);
    state.pos += 2;
    if (rank === 1) return readTypedArray(dv, state, storedTypeId, outTypeId, length);
    const arr = new Array(length);
    for (let i = 0; i < length; i++) arr[i] = unpackArray(dv, state, outTypeId, rank - 1);
    return arr;
  }
  if (mode === 1) {
    const dims = new Array(rank);
    for (let d = 0; d < rank; d++) {
      dims[d] = dv.getUint16(state.pos, true);
      state.pos += 2;
    }
    return unpackInternal(dv, state, outTypeId, storedTypeId, 0, dims);
  }
  if (mode === 2) {
    const length = dv.getUint16(state.pos, true);
    state.pos += 2;
    const lengths = new Array(length);
    for (let i = 0; i < length; i++) {
      lengths[i] = dv.getUint16(state.pos, true);
      state.pos += 2;
    }
    const arr = new Array(length);
    for (let i = 0; i < length; i++) {
      arr[i] = readTypedArray(dv, state, storedTypeId, outTypeId, lengths[i]);
    }
    return arr;
  }
  throw new Error(`Unsupported ArrayUnpacker mode ${mode}`);
}

function unpackCriHcaTables() {
  const packed = Buffer.from(PACKED_TABLES_B64, 'base64');
  const data = packed[0] === 1 ? inflateRawSync(packed.subarray(5)) : packed;
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const state = { pos: 0 };
  const compressed = dv.getUint8(state.pos++);
  const version = dv.getUint8(state.pos++);
  if (compressed !== 0 || version !== 0) throw new Error('Invalid CriHca packed tables');
  const count = dv.getUint16(state.pos, true);
  state.pos += 2;
  const arrays = new Array(count);
  for (let i = 0; i < count; i++) {
    const id = dv.getUint8(state.pos++);
    const type = dv.getUint8(state.pos++);
    const outTypeId = (type >> 4) & 0xf;
    const rank = type & 0xf;
    arrays[id] = unpackArray(dv, state, outTypeId, rank);
  }
  return {
    quantizedSpectrumBits: arrays[2],
    quantizedSpectrumMaxBits: arrays[3],
    quantizedSpectrumValue: arrays[4],
    scaleToResolutionCurve: arrays[5],
    athCurve: arrays[6],
    mdctWindow: arrays[7],
  };
}

const TABLES = unpackCriHcaTables();

function resMaxValue(x) {
  return x < 8 ? x : (1 << (x - 4)) - 1;
}

const DEQUANT_SCALING = Float64Array.from({ length: 64 }, (_, x) =>
  Math.sqrt(128) * Math.pow(Math.pow(2, 53.0 / 128), x - 63)
);
const QUANT_STEP_SIZE = Float64Array.from({ length: 16 }, (_, x) =>
  x === 0 ? 0 : 1 / (resMaxValue(x) + 0.5)
);
const INTENSITY_RATIO = Float64Array.from({ length: 15 }, (_, x) => (28 - x * 2) / 14.0);
const SCALE_CONVERSION = Float64Array.from({ length: 128 }, (_, x) =>
  x > 1 && x < 127 ? Math.pow(Math.pow(2, 53.0 / 128), x - 64) : 0
);

// ---------------------------------------------------------------------------
// MDCT / IMDCT (exact port of VGAudio Utilities/Mdct.cs for 7-bit = 128 size)
// ---------------------------------------------------------------------------
const SUBFRAMES_PER_FRAME = 8;
const SUBFRAME_BITS = 7;
const SAMPLES_PER_SUBFRAME = 128;
const SAMPLES_PER_FRAME = 1024;

function bitReverse32(value, bits) {
  let v = value >>> 0;
  let r = 0;
  for (let i = 0; i < bits; i++) {
    r = (r << 1) | (v & 1);
    v >>>= 1;
  }
  return r;
}

const MDCT_SIN = [];
const MDCT_COS = [];
const MDCT_SHUFFLE = [];
for (let bits = 0; bits <= SUBFRAME_BITS; bits++) {
  const size = 1 << bits;
  const sin = new Float64Array(size);
  const cos = new Float64Array(size);
  const shuf = new Int32Array(size);
  for (let i = 0; i < size; i++) {
    const angle = (Math.PI * (4 * i + 1)) / (4 * size);
    sin[i] = Math.sin(angle);
    cos[i] = Math.cos(angle);
    shuf[i] = bitReverse32(i ^ (i >> 1), bits);
  }
  MDCT_SIN.push(sin);
  MDCT_COS.push(cos);
  MDCT_SHUFFLE.push(shuf);
}

class Imdct128 {
  constructor() {
    this.scale = Math.sqrt(2.0 / SAMPLES_PER_SUBFRAME);
    this.window = TABLES.mdctWindow;
    this.prev = new Float64Array(SAMPLES_PER_SUBFRAME);
    this.scratchMdct = new Float64Array(SAMPLES_PER_SUBFRAME);
    this.scratchDct = new Float64Array(SAMPLES_PER_SUBFRAME);
  }

  run(input, output) {
    const size = SAMPLES_PER_SUBFRAME;
    const half = size >> 1;
    const dctOut = this.scratchMdct;
    this.dct4(input, dctOut);
    const w = this.window;
    const prev = this.prev;
    for (let i = 0; i < half; i++) {
      output[i] = w[i] * dctOut[i + half] + prev[i];
      output[i + half] = w[i + half] * -dctOut[size - 1 - i] - prev[i + half];
      prev[i] = w[size - 1 - i] * -dctOut[half - i - 1];
      prev[i + half] = w[half - i - 1] * dctOut[i];
    }
  }

  dct4(input, output) {
    const shuffleTable = MDCT_SHUFFLE[SUBFRAME_BITS];
    let sinTable = MDCT_SIN[SUBFRAME_BITS];
    let cosTable = MDCT_COS[SUBFRAME_BITS];
    const dctTemp = this.scratchDct;
    const size = SAMPLES_PER_SUBFRAME;
    const lastIndex = size - 1;
    const halfSize = size >> 1;

    for (let i = 0; i < halfSize; i++) {
      const i2 = i << 1;
      const a = input[i2];
      const b = input[lastIndex - i2];
      const s = sinTable[i];
      const c = cosTable[i];
      dctTemp[i2] = a * c + b * s;
      dctTemp[i2 + 1] = a * s - b * c;
    }

    const stageCount = SUBFRAME_BITS - 1;
    for (let stage = 0; stage < stageCount; stage++) {
      const blockCount = 1 << stage;
      const blockSizeBits = stageCount - stage;
      const blockHalfSizeBits = blockSizeBits - 1;
      const blockSize = 1 << blockSizeBits;
      const blockHalfSize = 1 << blockHalfSizeBits;
      sinTable = MDCT_SIN[blockHalfSizeBits];
      cosTable = MDCT_COS[blockHalfSizeBits];

      for (let block = 0; block < blockCount; block++) {
        for (let i = 0; i < blockHalfSize; i++) {
          const frontPos = (block * blockSize + i) << 1;
          const backPos = frontPos + blockSize;
          const a = dctTemp[frontPos] - dctTemp[backPos];
          const b = dctTemp[frontPos + 1] - dctTemp[backPos + 1];
          const s = sinTable[i];
          const c = cosTable[i];
          dctTemp[frontPos] += dctTemp[backPos];
          dctTemp[frontPos + 1] += dctTemp[backPos + 1];
          dctTemp[backPos] = a * c + b * s;
          dctTemp[backPos + 1] = a * s - b * c;
        }
      }
    }

    const scale = this.scale;
    for (let i = 0; i < size; i++) {
      output[i] = dctTemp[shuffleTable[i]] * scale;
    }
  }
}

// ---------------------------------------------------------------------------
// BitReader (exact port of VGAudio Utilities/BitReader.cs)
// ---------------------------------------------------------------------------
class BitReader {
  constructor(buffer) {
    this.buffer = buffer;
    this.lengthBits = buffer.length * 8;
    this.pos = 0;
  }
  get remaining() {
    return this.lengthBits - this.pos;
  }
  peekInt(bitCount) {
    if (bitCount === 0) return 0;
    const rem = this.lengthBits - this.pos;
    if (bitCount > rem) {
      if (this.pos >= this.lengthBits) return 0;
      const extra = bitCount - rem;
      return this.peekFallback(rem) << extra;
    }
    const byteIndex = this.pos >> 3;
    const bitIndex = this.pos & 7;
    const buf = this.buffer;
    if (bitCount <= 9 && rem >= 16) {
      let v = (buf[byteIndex] << 8) | buf[byteIndex + 1];
      v &= 0xffff >>> bitIndex;
      return v >>> (16 - bitCount - bitIndex);
    }
    if (bitCount <= 17 && rem >= 24) {
      let v = (buf[byteIndex] << 16) | (buf[byteIndex + 1] << 8) | buf[byteIndex + 2];
      v &= 0xffffff >>> bitIndex;
      return v >>> (24 - bitCount - bitIndex);
    }
    if (bitCount <= 25 && rem >= 32) {
      let v =
        ((buf[byteIndex] << 24) |
          (buf[byteIndex + 1] << 16) |
          (buf[byteIndex + 2] << 8) |
          buf[byteIndex + 3]) >>>
        0;
      v = (v & (0xffffffff >>> bitIndex)) >>> 0;
      return v >>> (32 - bitCount - bitIndex);
    }
    return this.peekFallback(bitCount);
  }
  peekFallback(bitCount) {
    let value = 0;
    let byteIndex = this.pos >> 3;
    let bitIndex = this.pos & 7;
    let left = bitCount;
    const buf = this.buffer;
    while (left > 0) {
      if (bitIndex >= 8) {
        bitIndex = 0;
        byteIndex++;
      }
      const take = Math.min(left, 8 - bitIndex);
      const mask = 0xff >>> bitIndex;
      const cur = (mask & buf[byteIndex]) >>> (8 - bitIndex - take);
      value = (value << take) | cur;
      bitIndex += take;
      left -= take;
    }
    return value;
  }
  readInt(bitCount) {
    const v = this.peekInt(bitCount);
    this.pos += bitCount;
    return v;
  }
  readOffsetBinaryPositive(bitCount) {
    const offset = (1 << (bitCount - 1)) - 1;
    const v = this.peekInt(bitCount) - offset;
    this.pos += bitCount;
    return v;
  }
}

// ---------------------------------------------------------------------------
// HCA Header & Stream Inspector (exact port of OptionHcaStream.cs)
// ---------------------------------------------------------------------------
const MASK_7F = 0x7f7f7f7f;

export function inspectHca(data, checkFraming = true) {
  if (!data || data.length < 8) throw new Error('HCA header too short');
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (((dv.getUint32(0, false) & MASK_7F) >>> 0) !== 0x48434100) throw new Error('Invalid HCA magic');
  const version = dv.getUint16(4, false);
  const headerSize = dv.getUint16(6, false);
  if (headerSize < 8 || headerSize > 0x1000 || data.length < headerSize) throw new Error('Invalid HCA header size');
  if (![0x0101, 0x0102, 0x0103, 0x0200, 0x0300].includes(version)) {
    throw new Error(`Unsupported HCA version 0x${version.toString(16)}`);
  }
  if (hcaCrc16(data, 0, headerSize) !== 0) throw new Error('HCA header CRC16 failed');

  const h = data.subarray(0, headerSize);
  const br = new BitReader(h);
  br.pos = 64;
  if (((br.peekInt(32) & MASK_7F) >>> 0) !== 0x666d7400) throw new Error('Missing HCA fmt chunk');
  br.pos += 32;
  const channels = br.readInt(8);
  const sampleRate = br.readInt(24);
  const frameCount = br.readInt(32) >>> 0;
  const encoderDelay = br.readInt(16);
  const encoderPadding = br.readInt(16);
  if (channels < 1 || channels > 16 || frameCount === 0 || sampleRate < 1 || sampleRate > 0x7fffff) {
    throw new Error('Invalid HCA fmt parameters');
  }

  const info = {
    version,
    headerSize,
    channels,
    sampleRate,
    frameCount,
    encoderDelay,
    encoderPadding,
    frameSize: 0,
    minResolution: 0,
    maxResolution: 0,
    trackCount: 1,
    channelConfig: 0,
    totalBands: 0,
    baseBands: 0,
    stereoBands: 0,
    bandsPerHfrGroup: 0,
    msStereo: 0,
    reserved: 0,
    decStereoType: 0,
    athType: 0,
    loop: false,
    loopStartFrame: 0,
    loopEndFrame: 0,
    loopStartDelay: 0,
    loopEndPadding: 0,
    cipherType: 0,
    validSamples: 0,
  };

  const chunk = (br.peekInt(32) & MASK_7F) >>> 0;
  if (chunk === 0x636f6d70) {
    br.pos += 32;
    info.frameSize = br.readInt(16);
    info.minResolution = br.readInt(8);
    info.maxResolution = br.readInt(8);
    info.trackCount = br.readInt(8);
    info.channelConfig = br.readInt(8);
    info.totalBands = br.readInt(8);
    info.baseBands = br.readInt(8);
    info.stereoBands = br.readInt(8);
    info.bandsPerHfrGroup = br.readInt(8);
    info.msStereo = br.readInt(8);
    info.reserved = br.readInt(8);
  } else if (chunk === 0x64656300) {
    br.pos += 32;
    info.frameSize = br.readInt(16);
    info.minResolution = br.readInt(8);
    info.maxResolution = br.readInt(8);
    info.totalBands = br.readInt(8) + 1;
    info.baseBands = br.readInt(8) + 1;
    info.trackCount = br.readInt(4);
    info.channelConfig = br.readInt(4);
    info.decStereoType = br.readInt(8);
    if (info.decStereoType === 0) info.baseBands = info.totalBands;
    info.stereoBands = (info.totalBands - info.baseBands) >>> 0;
    info.bandsPerHfrGroup = 0;
  } else {
    throw new Error('Missing HCA comp/dec chunk');
  }

  if (((br.peekInt(32) & MASK_7F) >>> 0) === 0x76627200) {
    br.pos += 32;
    const vbrMax = br.readInt(16);
    br.readInt(16);
    if (info.frameSize !== 0 || vbrMax <= 8 || vbrMax > 0x1ff) throw new Error('Invalid HCA vbr chunk');
  }
  if (((br.peekInt(32) & MASK_7F) >>> 0) === 0x61746800) {
    br.pos += 32;
    info.athType = br.readInt(16);
  } else {
    info.athType = version < 0x0200 ? 1 : 0;
  }
  if (((br.peekInt(32) & MASK_7F) >>> 0) === 0x6c6f6f70) {
    br.pos += 32;
    info.loopStartFrame = br.readInt(32) >>> 0;
    info.loopEndFrame = br.readInt(32) >>> 0;
    info.loopStartDelay = br.readInt(16);
    info.loopEndPadding = br.readInt(16);
    info.loop = true;
    if (!(info.loopStartFrame <= info.loopEndFrame && info.loopEndFrame < frameCount)) {
      throw new Error('Invalid HCA loop chunk');
    }
  }
  if (((br.peekInt(32) & MASK_7F) >>> 0) === 0x63697068) {
    br.pos += 32;
    info.cipherType = br.readInt(16);
    if (![0, 1, 56].includes(info.cipherType)) throw new Error(`Unsupported HCA cipher ${info.cipherType}`);
  }

  if (info.frameSize < 8 || info.frameSize > 0xffff) throw new Error('Invalid HCA frameSize');
  if (info.trackCount === 0) info.trackCount = 1;
  if (info.trackCount > channels) throw new Error('Invalid HCA trackCount');
  if (info.totalBands > 128 || info.baseBands > 128 || info.stereoBands > 128 || info.baseBands + info.stereoBands > 128) {
    throw new Error('Invalid HCA band counts');
  }

  if (checkFraming) {
    const needed = frameCount * info.frameSize;
    if (data.length - headerSize < needed) throw new Error('Truncated HCA frame data');
    for (let i = 0; i < frameCount; i++) {
      const at = headerSize + i * info.frameSize;
      if (((data[at] << 8) | data[at + 1]) !== 0xffff) {
        throw new Error(`HCA sync word missing at block ${i}`);
      }
      if (hcaCrc16(data, at, info.frameSize) !== 0) {
        throw new Error(`HCA block CRC16 failed at block ${i}`);
      }
    }
  }

  let valid = frameCount * 1024;
  valid = valid > encoderDelay ? valid - encoderDelay : 0;
  valid = valid > encoderPadding ? valid - encoderPadding : 0;
  info.validSamples = valid;
  return info;
}

// ---------------------------------------------------------------------------
// HCA Frame Decoder (exact port of VGAudio CriHcaDecoder + CriHcaPacking)
// ---------------------------------------------------------------------------
const CH_DISCRETE = 0;
const CH_STEREO_PRIMARY = 1;
const CH_STEREO_SECONDARY = 2;

function getChannelTypes(info) {
  const perTrack = Math.trunc(info.channels / info.trackCount);
  if (info.stereoBands === 0 || perTrack === 1) return new Int32Array(8);
  switch (perTrack) {
    case 2: return new Int32Array([CH_STEREO_PRIMARY, CH_STEREO_SECONDARY]);
    case 3: return new Int32Array([CH_STEREO_PRIMARY, CH_STEREO_SECONDARY, CH_DISCRETE]);
    case 4:
      return info.channelConfig !== 0
        ? new Int32Array([CH_STEREO_PRIMARY, CH_STEREO_SECONDARY, CH_DISCRETE, CH_DISCRETE])
        : new Int32Array([CH_STEREO_PRIMARY, CH_STEREO_SECONDARY, CH_STEREO_PRIMARY, CH_STEREO_SECONDARY]);
    case 5:
      return info.channelConfig > 2
        ? new Int32Array([CH_STEREO_PRIMARY, CH_STEREO_SECONDARY, CH_DISCRETE, CH_DISCRETE, CH_DISCRETE])
        : new Int32Array([CH_STEREO_PRIMARY, CH_STEREO_SECONDARY, CH_DISCRETE, CH_STEREO_PRIMARY, CH_STEREO_SECONDARY]);
    case 6: return new Int32Array([CH_STEREO_PRIMARY, CH_STEREO_SECONDARY, CH_DISCRETE, CH_DISCRETE, CH_STEREO_PRIMARY, CH_STEREO_SECONDARY]);
    case 7: return new Int32Array([CH_STEREO_PRIMARY, CH_STEREO_SECONDARY, CH_DISCRETE, CH_DISCRETE, CH_STEREO_PRIMARY, CH_STEREO_SECONDARY, CH_DISCRETE]);
    case 8: return new Int32Array([CH_STEREO_PRIMARY, CH_STEREO_SECONDARY, CH_DISCRETE, CH_DISCRETE, CH_STEREO_PRIMARY, CH_STEREO_SECONDARY, CH_STEREO_PRIMARY, CH_STEREO_SECONDARY]);
    default: return new Int32Array(perTrack);
  }
}

function scaleAthCurve(frequency) {
  const ath = new Uint8Array(SAMPLES_PER_SUBFRAME);
  let acc = 0;
  let i = 0;
  for (; i < ath.length; i++) {
    acc += frequency;
    const index = acc >> 13;
    if (index >= TABLES.athCurve.length) break;
    ath[i] = TABLES.athCurve[index];
  }
  for (; i < ath.length; i++) ath[i] = 0xff;
  return ath;
}

function calculateResolution(scaleFactor, noiseLevel) {
  if (scaleFactor === 0) return 0;
  let pos = noiseLevel - Math.trunc((5 * scaleFactor) / 2) + 2;
  if (pos < 0) pos = 0;
  else if (pos > 58) pos = 58;
  return TABLES.scaleToResolutionCurve[pos];
}

function deltaDecode(reader, deltaBits, dataBits, count, output) {
  output[0] = reader.readInt(dataBits);
  const maxDelta = 1 << (deltaBits - 1);
  const maxValue = (1 << dataBits) - 1;
  for (let i = 1; i < count; i++) {
    const delta = reader.readOffsetBinaryPositive(deltaBits);
    if (delta < maxDelta) {
      const value = output[i - 1] + delta;
      if (value < 0 || value > maxValue) return false;
      output[i] = value;
    } else {
      output[i] = reader.readInt(dataBits);
    }
  }
  return true;
}

export function decodeHcaToWav(hcaBytes, key, subkey) {
  const info = inspectHca(hcaBytes, true);
  if (![0x0101, 0x0102, 0x0103, 0x0200].includes(info.version)) {
    throw new Error(`HCA version 0x${info.version.toString(16)} is outside 1.x/2.0 decoder`);
  }
  if (info.trackCount !== 1 || info.channels > 8 || info.msStereo !== 0) {
    throw new Error('Unsupported HCA channel/track/MS-stereo layout');
  }

  const hfrBandCount = info.bandsPerHfrGroup > 0 ? info.totalBands - info.baseBands - info.stereoBands : 0;
  const hfrGroupCount = info.bandsPerHfrGroup > 0 ? Math.ceil(hfrBandCount / info.bandsPerHfrGroup) : 0;
  if (hfrGroupCount > 8) throw new Error('HCA with more than 8 HFR groups is unsupported');

  let cipherTable = null;
  if (info.cipherType === 1) {
    cipherTable = buildDecryptionTableType1();
  } else if (info.cipherType === 56) {
    if (key === null || key === undefined) throw new Error('HCA type 56 requires a decryption key');
    const eff = effectiveHcaKey(key, subkey);
    cipherTable = eff === 0n ? null : buildDecryptionTableType56(eff);
  }

  const channelTypes = getChannelTypes(info);
  const athCurve = info.athType === 1 ? scaleAthCurve(info.sampleRate) : new Uint8Array(SAMPLES_PER_SUBFRAME);
  const channels = Array.from({ length: info.channels }, (_, i) => ({
    type: channelTypes[i],
    codedScaleFactorCount:
      channelTypes[i] === CH_STEREO_SECONDARY ? info.baseBands : info.baseBands + info.stereoBands,
    pcmFloat: Array.from({ length: SUBFRAMES_PER_FRAME }, () => new Float64Array(SAMPLES_PER_SUBFRAME)),
    spectra: Array.from({ length: SUBFRAMES_PER_FRAME }, () => new Float64Array(SAMPLES_PER_SUBFRAME)),
    quantizedSpectra: Array.from({ length: SUBFRAMES_PER_FRAME }, () => new Int32Array(SAMPLES_PER_SUBFRAME)),
    gain: new Float64Array(SAMPLES_PER_SUBFRAME),
    intensity: new Int32Array(SUBFRAMES_PER_FRAME),
    hfrScales: new Int32Array(8),
    scaleFactors: new Int32Array(SAMPLES_PER_SUBFRAME),
    resolution: new Int32Array(SAMPLES_PER_SUBFRAME),
    mdct: new Imdct128(),
  }));

  const pcmOut = Array.from({ length: info.channels }, () => new Int16Array(info.validSamples));
  const pcmBuf = Array.from({ length: info.channels }, () => new Int16Array(SAMPLES_PER_FRAME));
  const frameScratch = new Uint8Array(info.frameSize);

  const qMaxBits = TABLES.quantizedSpectrumMaxBits;
  const qBits = TABLES.quantizedSpectrumBits;
  const qVal = TABLES.quantizedSpectrumValue;
  const totalBandCap = Math.min(info.totalBands, 127);
  const hfrStartBand = info.baseBands + info.stereoBands;
  const hfrCountClamped = Math.min(hfrBandCount, totalBandCap - hfrBandCount);

  for (let f = 0; f < info.frameCount; f++) {
    const srcOff = info.headerSize + f * info.frameSize;
    if (cipherTable) {
      for (let b = 0; b < info.frameSize; b++) frameScratch[b] = cipherTable[hcaBytes[srcOff + b]];
    } else {
      frameScratch.set(hcaBytes.subarray(srcOff, srcOff + info.frameSize));
    }

    const reader = new BitReader(frameScratch);
    const syncWord = reader.readInt(16);
    if (syncWord !== 0xffff) throw new Error(`Invalid decrypted HCA frame header at block ${f} (wrong CRIWARE key?)`);
    const acceptableNoiseLevel = reader.readInt(9);
    const evaluationBoundary = reader.readInt(7);

    // 1. Unpack frame header
    for (let c = 0; c < channels.length; c++) {
      const ch = channels[c];
      const deltaBits = reader.readInt(3);
      if (deltaBits === 0) {
        ch.scaleFactors.fill(0);
      } else if (deltaBits >= 6) {
        for (let i = 0; i < ch.codedScaleFactorCount; i++) ch.scaleFactors[i] = reader.readInt(6);
      } else {
        if (!deltaDecode(reader, deltaBits, 6, ch.codedScaleFactorCount, ch.scaleFactors)) {
          throw new Error(`Invalid HCA scale factors at block ${f} (wrong CRIWARE key?)`);
        }
      }

      for (let i = 0; i < evaluationBoundary; i++) {
        ch.resolution[i] = calculateResolution(ch.scaleFactors[i], athCurve[i] + acceptableNoiseLevel - 1);
      }
      for (let i = evaluationBoundary; i < ch.codedScaleFactorCount; i++) {
        ch.resolution[i] = calculateResolution(ch.scaleFactors[i], athCurve[i] + acceptableNoiseLevel);
      }

      if (ch.type === CH_STEREO_SECONDARY) {
        ch.intensity[0] = reader.peekInt(4);
        if (ch.intensity[0] !== 15) {
          reader.pos += 4;
          for (let sf = 1; sf < SUBFRAMES_PER_FRAME; sf++) ch.intensity[sf] = reader.readInt(4);
        }
      } else if (hfrGroupCount > 0) {
        for (let g = 0; g < hfrGroupCount; g++) ch.hfrScales[g] = reader.readInt(6);
      }
    }

    // 2. Read spectral coefficients
    for (let sf = 0; sf < SUBFRAMES_PER_FRAME; sf++) {
      for (let c = 0; c < channels.length; c++) {
        const ch = channels[c];
        const qSpec = ch.quantizedSpectra[sf];
        const count = ch.codedScaleFactorCount;
        for (let s = 0; s < count; s++) {
          const res = ch.resolution[s];
          let bits = qMaxBits[res];
          const code = reader.peekInt(bits);
          if (res < 8) {
            bits = qBits[res][code];
            qSpec[s] = qVal[res][code];
          } else {
            const coeff = Math.trunc(code / 2) * (1 - (code % 2) * 2);
            if (coeff === 0) bits--;
            qSpec[s] = coeff;
          }
          reader.pos += bits;
        }
        ch.spectra[sf].fill(0, count, 128);
      }
    }

    // 3. Dequantize
    for (let c = 0; c < channels.length; c++) {
      const ch = channels[c];
      for (let i = 0; i < ch.codedScaleFactorCount; i++) {
        ch.gain[i] = DEQUANT_SCALING[ch.scaleFactors[i]] * QUANT_STEP_SIZE[ch.resolution[i]];
      }
    }
    for (let sf = 0; sf < SUBFRAMES_PER_FRAME; sf++) {
      for (let c = 0; c < channels.length; c++) {
        const ch = channels[c];
        const spec = ch.spectra[sf];
        const qSpec = ch.quantizedSpectra[sf];
        const gain = ch.gain;
        for (let s = 0; s < ch.codedScaleFactorCount; s++) {
          spec[s] = qSpec[s] * gain[s];
        }
      }
    }

    // 4. HFR reconstruction
    if (hfrGroupCount > 0) {
      for (let c = 0; c < channels.length; c++) {
        const ch = channels[c];
        if (ch.type === CH_STEREO_SECONDARY) continue;
        for (let group = 0, band = 0; group < hfrGroupCount; group++) {
          for (let i = 0; i < info.bandsPerHfrGroup && band < hfrCountClamped; band++, i++) {
            const highBand = hfrStartBand + band;
            const lowBand = hfrStartBand - band - 1;
            const index = ch.hfrScales[group] - ch.scaleFactors[lowBand] + 64;
            const scale = SCALE_CONVERSION[index];
            for (let sf = 0; sf < SUBFRAMES_PER_FRAME; sf++) {
              ch.spectra[sf][highBand] = scale * ch.spectra[sf][lowBand];
            }
          }
        }
      }
    }

    // 5. Intensity stereo
    if (info.stereoBands > 0) {
      for (let c = 0; c < channels.length; c++) {
        if (channels[c].type !== CH_STEREO_PRIMARY) continue;
        for (let sf = 0; sf < SUBFRAMES_PER_FRAME; sf++) {
          const l = channels[c].spectra[sf];
          const r = channels[c + 1].spectra[sf];
          const ratioL = INTENSITY_RATIO[channels[c + 1].intensity[sf]];
          const ratioR = 2.0 - ratioL;
          for (let b = info.baseBands; b < info.totalBands; b++) {
            r[b] = l[b] * ratioR;
            l[b] *= ratioL;
          }
        }
      }
    }

    // 6. IMDCT + float->int16
    for (let sf = 0; sf < SUBFRAMES_PER_FRAME; sf++) {
      const base = sf * SAMPLES_PER_SUBFRAME;
      for (let c = 0; c < channels.length; c++) {
        const ch = channels[c];
        ch.mdct.run(ch.spectra[sf], ch.pcmFloat[sf]);
        const fl = ch.pcmFloat[sf];
        const out = pcmBuf[c];
        for (let s = 0; s < SAMPLES_PER_SUBFRAME; s++) {
          let sample = Math.trunc(fl[s] * 32768);
          if (sample > 32767) sample = 32767;
          else if (sample < -32768) sample = -32768;
          out[base + s] = sample;
        }
      }
    }

    // 7. Copy trimmed frame to output
    const currentSample = f * SAMPLES_PER_FRAME - info.encoderDelay;
    const remainingSamples = Math.min(info.validSamples - currentSample, info.validSamples);
    let srcStart = -currentSample;
    if (srcStart < 0) srcStart = 0;
    else if (srcStart > SAMPLES_PER_FRAME) srcStart = SAMPLES_PER_FRAME;
    const destStart = Math.max(currentSample, 0);
    const len = Math.min(SAMPLES_PER_FRAME - srcStart, remainingSamples);
    if (len > 0) {
      for (let c = 0; c < channels.length; c++) {
        pcmOut[c].set(pcmBuf[c].subarray(srcStart, srcStart + len), destStart);
      }
    }
  }

  // 8. Build RIFF WAVE + optional smpl chunk (exact match with OptionHcaWav.cs)
  const pcmBytes = info.validSamples * info.channels * 2;
  const smplLen = info.loop ? 68 : 0;
  const wav = Buffer.allocUnsafe(44 + pcmBytes + smplLen);
  wav.write('RIFF', 0, 'ascii');
  wav.writeUInt32LE((36 + pcmBytes + smplLen) >>> 0, 4);
  wav.write('WAVEfmt ', 8, 'ascii');
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(info.channels, 22);
  wav.writeUInt32LE(info.sampleRate, 24);
  wav.writeUInt32LE((info.sampleRate * info.channels * 2) >>> 0, 28);
  wav.writeUInt16LE(info.channels * 2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36, 'ascii');
  wav.writeUInt32LE(pcmBytes >>> 0, 40);

  let at = 44;
  const chCount = info.channels;
  const sampleCount = info.validSamples;
  for (let s = 0; s < sampleCount; s++) {
    for (let c = 0; c < chCount; c++) {
      const v = pcmOut[c][s];
      wav[at++] = v & 0xff;
      wav[at++] = (v >> 8) & 0xff;
    }
  }

  if (info.loop) {
    const spb = 1024;
    const satAdd = (a, b) => Math.min(0xffffffff, a + b);
    const satSub = (a, b) => (a > b ? a - b : 0);
    const loopStart = satSub(satAdd((info.loopStartFrame * spb) >>> 0, info.loopStartDelay), info.encoderDelay);
    const loopEnd = satSub(satAdd((info.loopEndFrame * spb) >>> 0, satSub(spb, info.loopEndPadding)), info.encoderDelay);
    const period = info.sampleRate === 0 ? 0 : Math.floor(1000000000 / info.sampleRate);
    wav.write('smpl', at, 'ascii');
    wav.writeUInt32LE(60, at + 4);
    const vals = [0, 0, period, 60, 0, 0, 0, 1, 0, 0, 0, loopStart, loopEnd, 0, 0];
    for (let i = 0; i < vals.length; i++) wav.writeUInt32LE(vals[i] >>> 0, at + 8 + i * 4);
  }

  return wav;
}

export function decodeAcbToWav(acbPath, key) {
  const acbBytes = fs.readFileSync(acbPath);
  const doc = parseAcbDocument(acbBytes);
  const dir = path.dirname(acbPath);
  const externalAwbs = doc.externalAwbNames.map((name) => {
    const candidate = path.join(dir, `${name}.awb`);
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return fs.readFileSync(candidate);
    }
    return null;
  });
  const primary = doc.selectPrimary(externalAwbs);
  if (primary.kind === 'none') {
    throw new Error(`No primary HCA/WAV track found in ${path.basename(acbPath)}`);
  }
  if (primary.kind === 'wav') return Buffer.from(primary.data);
  return decodeHcaToWav(primary.data, key, primary.subkey);
}
