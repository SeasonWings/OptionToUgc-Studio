// Exact JavaScript port of Hitomiri.Core's @UTF parser, OptionAcbPreview, OptionAfs2, and AcbDocument.

const strictUtf8 = new TextDecoder('utf-8', { fatal: true });
const strictSjis = new TextDecoder('shift_jis', { fatal: true });
const strictUtf16Le = new TextDecoder('utf-16le', { fatal: true });
const looseUtf8 = new TextDecoder('utf-8', { fatal: false });

export function decodeCriString(bytes) {
  try { return strictUtf8.decode(bytes); } catch {}
  try { return strictSjis.decode(bytes); } catch {}
  try { return strictUtf16Le.decode(bytes); } catch {}
  return looseUtf8.decode(bytes);
}

const FLAG_MASK = 0xf0;
const TYPE_MASK = 0x0f;
const NAME_FLAG = 0x10;
const DEFAULT_FLAG = 0x20;
const ROW_FLAG = 0x40;
const UNDEFINED_FLAG = 0x80;

class UtfCursor {
  constructor(bytes) {
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.pos = 0;
  }
  require(offset, count) {
    if (offset < 0 || count < 0 || offset > this.bytes.length || count > this.bytes.length - offset) {
      throw new Error('Unexpected end of @UTF input');
    }
  }
  u8() {
    this.require(this.pos, 1);
    return this.bytes[this.pos++];
  }
  i8() {
    const v = this.u8();
    return v > 127 ? v - 256 : v;
  }
  u16() {
    this.require(this.pos, 2);
    const v = this.view.getUint16(this.pos, false);
    this.pos += 2;
    return v;
  }
  i16() {
    this.require(this.pos, 2);
    const v = this.view.getInt16(this.pos, false);
    this.pos += 2;
    return v;
  }
  u32() {
    this.require(this.pos, 4);
    const v = this.view.getUint32(this.pos, false);
    this.pos += 4;
    return v;
  }
  i32() {
    this.require(this.pos, 4);
    const v = this.view.getInt32(this.pos, false);
    this.pos += 4;
    return v;
  }
  u64() {
    this.require(this.pos, 8);
    const v = this.view.getBigUint64(this.pos, false);
    this.pos += 8;
    return v;
  }
  f32() {
    this.require(this.pos, 4);
    const v = this.view.getFloat32(this.pos, false);
    this.pos += 4;
    return v;
  }
  bytesAt(offset, count) {
    if (count === 0) return new Uint8Array(0);
    this.require(offset, count);
    return this.bytes.subarray(offset, offset + count);
  }
  stringAt(offset) {
    let p = offset;
    while (true) {
      this.require(p, 1);
      if (this.bytes[p] === 0) break;
      p++;
    }
    return decodeCriString(this.bytes.subarray(offset, p));
  }
}

function valueSize(type) {
  switch (type) {
    case 0: case 1: return 1;
    case 2: case 3: return 2;
    case 4: case 5: case 8: case 10: return 4;
    case 6: case 11: return 8;
    default: throw new Error(`Unknown @UTF column type 0x${type.toString(16)}`);
  }
}

function readUtfValue(cursor, type, strings, blobs) {
  switch (type) {
    case 0: return { kind: 'u8', value: cursor.u8() };
    case 1: return { kind: 'i8', value: cursor.i8() };
    case 2: return { kind: 'u16', value: cursor.u16() };
    case 3: return { kind: 'i16', value: cursor.i16() };
    case 4: return { kind: 'u32', value: cursor.u32() };
    case 5: return { kind: 'i32', value: cursor.i32() };
    case 6: return { kind: 'u64', value: cursor.u64() };
    case 8: return { kind: 'f32', value: cursor.f32() };
    case 10: {
      const textOffset = cursor.u32();
      return { kind: 'string', value: cursor.stringAt(strings + textOffset) };
    }
    case 11: {
      const off = cursor.u32();
      const size = cursor.u32();
      return { kind: 'data', value: cursor.bytesAt(blobs + off, size) };
    }
    default:
      throw new Error(`Unknown @UTF column type 0x${type.toString(16)}`);
  }
}

export function parseUtfTable(data) {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  const r = new UtfCursor(bytes);
  const magic = r.u32();
  if (magic !== 0x40555446) {
    throw new Error(`Invalid @UTF magic 0x${magic.toString(16)}`);
  }
  const tableSize = r.u32();
  const version = r.u16();
  const rowOffset = r.u16();
  const stringTableOffset = r.u32();
  const dataOffset = r.u32();
  const tableNameOffset = r.u32();
  const numberOfFields = r.u16();
  const rowSize = r.u16();
  const numberOfRows = r.u32();

  const rowBase = rowOffset + 8;
  const strings = stringTableOffset + 8;
  const blobs = dataOffset + 8;
  if (version !== 0 && version !== 1) throw new Error(`Unsupported @UTF version ${version}`);
  if (numberOfFields === 0) throw new Error('@UTF table has no columns');
  const end = tableSize + 8;
  if (rowBase > end || strings > end || blobs > end) throw new Error('@UTF offset out of bounds');

  const name = r.stringAt(strings + tableNameOffset);
  r.pos = 0x20;
  const constants = new Map();
  const columns = [];
  let rowColumnOffset = 0;

  for (let i = 0; i < numberOfFields; i++) {
    const info = r.u8();
    const nameOffset = r.u32();
    const flag = info & FLAG_MASK;
    const type = info & TYPE_MASK;
    if (flag === 0 || (flag & NAME_FLAG) === 0 || (flag & UNDEFINED_FLAG) !== 0) {
      throw new Error(`Unknown @UTF column flag 0x${flag.toString(16)}`);
    }
    const colName = r.stringAt(strings + nameOffset);
    const size = valueSize(type);
    const col = { flag, type, name: colName, offset: 0 };
    if ((flag & DEFAULT_FLAG) !== 0) {
      constants.set(colName, readUtfValue(r, type, strings, blobs));
    } else if ((flag & ROW_FLAG) !== 0) {
      col.offset = rowColumnOffset;
      rowColumnOffset += size;
    }
    columns.push(col);
  }

  const rows = [];
  for (let i = 0; i < numberOfRows; i++) {
    const row = Object.create(null);
    for (const [k, v] of constants) row[k] = v;
    for (const col of columns) {
      if ((col.flag & ROW_FLAG) === 0 || (col.flag & DEFAULT_FLAG) !== 0) continue;
      r.pos = rowBase + i * rowSize + col.offset;
      row[col.name] = readUtfValue(r, col.type, strings, blobs);
    }
    rows.push(row);
  }
  return { name, rows };
}

function getBytesField(row, key) {
  const entry = row[key];
  return entry && entry.kind === 'data' ? entry.value : null;
}

function getStringField(row, key) {
  const entry = row[key];
  return entry && entry.kind === 'string' ? entry.value : null;
}

function getIntField(row, key) {
  const entry = row[key];
  if (!entry) return 0;
  if (entry.kind === 'u64') return Number(BigInt.asIntN(64, entry.value));
  if (entry.kind === 'u8' || entry.kind === 'i8' || entry.kind === 'u16' || entry.kind === 'i16' || entry.kind === 'u32' || entry.kind === 'i32') {
    return entry.value;
  }
  return 0;
}

export function readAcbPreviewRange(acbBytes) {
  try {
    const outer = parseUtfTable(acbBytes);
    if (outer.rows.length === 0) return { start: 0, stop: 0 };
    const nested = getBytesField(outer.rows[0], 'TrackEventTable');
    if (!nested) return { start: 0, stop: 0 };
    const inner = parseUtfTable(nested);
    if (inner.rows.length < 2) return { start: 0, stop: 0 };
    const cmd = getBytesField(inner.rows[1], 'Command');
    if (!cmd || cmd.length < 21) return { start: 0, stop: 0 };
    const dv = new DataView(cmd.buffer, cmd.byteOffset, cmd.byteLength);
    const start = dv.getUint32(3, false);
    const stop = dv.getUint32(17, false);
    if (stop <= start) return { start: 0, stop: 0 };
    return { start: start / 1000.0, stop: stop / 1000.0 };
  } catch {
    return { start: 0, stop: 0 };
  }
}

function waveTypeExtension(encodeType) {
  switch (encodeType) {
    case 0: case 3: return '.adx';
    case 1: return '.ahx';
    case 2: case 6: return '.hca';
    case 4: return '.wiiadpcm';
    case 5: return '.dsadpcm';
    case 7: case 10: return '.vag';
    case 8: return '.at3';
    case 9: return '.bcwav';
    case 11: case 18: return '.at9';
    case 12: return '.xma';
    case 13: return '.dsp';
    case 19: return '.m4a';
    case 24: return '.lopus';
    default: return '';
  }
}

function trackExtension(encodeType) {
  const ext = waveTypeExtension(encodeType);
  return ext.length === 0 ? String(encodeType) : ext.slice(1);
}

// AFS2 / AWB archive reader (exact port of OptionAfs2.cs).
export function parseAfs2(bytes) {
  if (!bytes || bytes.length < 16) return null;
  if (bytes[0] !== 0x41 || bytes[1] !== 0x46 || bytes[2] !== 0x53 || bytes[3] !== 0x32) return null;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const offsetSize = bytes[5];
  const cueSize = bytes[6];
  const cueWidth = cueSize === 2 ? 2 : 4;
  const offsetWidth = offsetSize === 2 ? 2 : 4;
  const count = dv.getUint32(8, true);
  const alignment = dv.getUint16(12, true);
  const subkey = dv.getUint16(14, true);
  const mask = offsetSize >= 4 ? 0xffffffff : ((1 << (offsetSize * 8)) - 1) >>> 0;

  const offsetsStart = 16 + count * cueWidth;
  const tableEnd = offsetsStart + (count + 1) * offsetWidth;
  if (tableEnd > bytes.length) return null;

  const readOff = (index) => {
    const pos = offsetsStart + index * offsetWidth;
    const raw = offsetWidth === 2 ? dv.getUint16(pos, true) : dv.getUint32(pos, true);
    return (raw & mask) >>> 0;
  };
  const alignOff = (off) => (alignment === 0 ? off : Math.ceil(off / alignment) * alignment);

  const files = [];
  let cuePos = 16;
  for (let i = 0; i < count; i++) {
    const cueId = cueWidth === 2 ? dv.getUint16(cuePos, true) : dv.getInt32(cuePos, true);
    cuePos += cueWidth;
    const start = alignOff(readOff(i));
    const end = i + 1 < count ? alignOff(readOff(i + 1)) : readOff(i + 1);
    if (end < start || end > bytes.length) {
      return { failClosed: true, subkey, files: [] };
    }
    files.push({ cueId, offset: start, size: end - start });
  }
  return { failClosed: false, alignment, subkey, bytes, files };
}

function locateAfs2Entry(awb, wavId) {
  if (awb.failClosed) throw new Error('AWB payload range invalid');
  let found = -1;
  for (let i = 0; i < awb.files.length; i++) {
    if (awb.files[i].cueId === wavId) found = i;
  }
  if (found >= 0) return awb.files[found];
  if (awb.files.length > 0 && awb.files[0].cueId === 0) return awb.files[0];
  throw new Error(`Cue ID ${wavId} not found in AWB archive`);
}

function readAcbTracks(acbUtf) {
  if (acbUtf.rows.length === 0) throw new Error('No rows in ACB @UTF table');
  const row = acbUtf.rows[0];
  const cueBytes = getBytesField(row, 'CueTable');
  const namBytes = getBytesField(row, 'CueNameTable');
  const traBytes = getBytesField(row, 'TrackTable');
  const wavBytes = getBytesField(row, 'WaveformTable');
  const synBytes = getBytesField(row, 'SynthTable');
  const tevBytes = getBytesField(row, 'TrackEventTable') ?? getBytesField(row, 'CommandTable');
  const seqBytes = getBytesField(row, 'SequenceTable');
  if (!cueBytes || !namBytes || !traBytes || !tevBytes) {
    throw new Error('ACB missing required Cue/Track/TrackEvent table');
  }

  const cues = parseUtfTable(cueBytes);
  const nams = parseUtfTable(namBytes);
  const wavs = wavBytes && wavBytes.length > 0 ? parseUtfTable(wavBytes) : null;
  const syns = synBytes && synBytes.length > 0 ? parseUtfTable(synBytes) : null;
  const tras = parseUtfTable(traBytes);
  const tevs = parseUtfTable(tevBytes);
  const seqs = seqBytes && seqBytes.length > 0 ? parseUtfTable(seqBytes) : null;

  const names = new Map();
  for (const n of nams.rows) {
    names.set(getIntField(n, 'CueIndex') | 0, getStringField(n, 'CueName') ?? '');
  }

  const tracks = [];
  const seen = new Set();

  const fromCommand = (p, start, length, cueIndex) => {
    if (length < 4) return null;
    if (((p[start] << 8) | p[start + 1]) !== 2) return null;
    const synth = (p[start + 2] << 8) | p[start + 3];
    if (!syns || synth >= syns.rows.length) return null;
    const items = getBytesField(syns.rows[synth], 'ReferenceItems');
    if (!items || items.length < 4) return null;
    const kind = (items[0] << 8) | items[1];
    const wave = (items[2] << 8) | items[3];
    if (kind !== 1 || !wavs || wave >= wavs.rows.length) return null;
    const w = wavs.rows[wave];
    const isStream = getIntField(w, 'Streaming') !== 0;
    const wavId = getIntField(w, isStream ? 'StreamAwbId' : 'MemoryAwbId') | 0;
    const baseName = names.get(cueIndex) ?? '';
    let name = baseName.length === 0 ? `UNKNOWN-${cueIndex}` : baseName;
    if (seen.has(name)) name = `${name}-${wavId}`;
    seen.add(name);
    return {
      cueId: cueIndex,
      name,
      wavId,
      encodeType: getIntField(w, 'EncodeType') | 0,
      isStream,
      streamAwbId: isStream ? getIntField(w, 'StreamAwbPortNo') | 0 : -1,
    };
  };

  const trackRow = (trackIdx, cueIndex) => {
    const eventIndex = getIntField(tras.rows[trackIdx], 'EventIndex') >>> 0;
    if (eventIndex === 0xffff || eventIndex >= tevs.rows.length) return;
    const command = getBytesField(tevs.rows[eventIndex], 'Command');
    if (!command) return;
    let k = 0;
    while (k < command.length) {
      if (k + 3 > command.length) break;
      const code = (command[k] << 8) | command[k + 1];
      const len = command[k + 2];
      k += 3;
      if (k + len > command.length) break;
      const start = k;
      k += len;
      if (code === 0) break;
      if (code === 0x07d0) {
        const found = fromCommand(command, start, len, cueIndex);
        if (found) tracks.push(found);
      }
    }
  };

  for (let cueIndex = 0; cueIndex < cues.rows.length; cueIndex++) {
    const cue = cues.rows[cueIndex];
    const refType = getIntField(cue, 'ReferenceType') | 0;
    if (refType !== 3 && refType !== 8) continue;
    const refIndex = getIntField(cue, 'ReferenceIndex') >>> 0;
    if (seqs && refIndex < seqs.rows.length) {
      const seq = seqs.rows[refIndex];
      const count = getIntField(seq, 'NumTracks') >>> 0;
      const idxBytes = getBytesField(seq, 'TrackIndex');
      if (idxBytes) {
        for (let i = 0; i < count; i++) {
          if (i * 2 + 1 >= idxBytes.length) break;
          const tr = (idxBytes[i * 2] << 8) | idxBytes[i * 2 + 1];
          if (tr < tras.rows.length) trackRow(tr, cueIndex);
        }
      }
    } else {
      for (let tr = 0; tr < tras.rows.length; tr++) trackRow(tr, cueIndex);
    }
  }

  return tracks;
}

export function parseAcbDocument(acbBytes) {
  const utf = parseUtfTable(acbBytes);
  const tracks = readAcbTracks(utf);
  const externalAwbNames = [];
  const hashBytes = getBytesField(utf.rows[0], 'StreamAwbHash');
  if (hashBytes && hashBytes.length > 0) {
    try {
      const table = parseUtfTable(hashBytes);
      for (const row of table.rows) {
        const name = getStringField(row, 'Name');
        if (name !== null) externalAwbNames.push(name);
      }
    } catch {}
  }

  return {
    utf,
    tracks,
    externalAwbNames,
    selectPrimary(externalAwbs) {
      const awbFile = getBytesField(utf.rows[0], 'AwbFile');
      const embedded = awbFile && awbFile.length > 0 ? parseAfs2(awbFile) : null;
      const external = [];
      for (let i = 0; i < externalAwbNames.length; i++) {
        const raw = externalAwbs && i < externalAwbs.length ? externalAwbs[i] : null;
        if (!raw) continue;
        const parsed = parseAfs2(raw);
        if (parsed) external.push(parsed);
      }

      for (const track of tracks) {
        const awb = track.isStream
          ? (track.streamAwbId >= 0 && track.streamAwbId < external.length ? external[track.streamAwbId] : null)
          : embedded;
        if (!awb) continue;
        const entry = locateAfs2Entry(awb, track.wavId);
        const ext = trackExtension(track.encodeType);
        if (track.name.length === 0) continue;
        if (ext === 'hca' || ext.toLowerCase() === 'wav') {
          const data = awb.bytes.slice(entry.offset, entry.offset + entry.size);
          return {
            kind: ext === 'hca' ? 'hca' : 'wav',
            name: track.name,
            subkey: awb.subkey,
            data,
          };
        }
      }
      return { kind: 'none', name: '', subkey: 0, data: null };
    },
  };
}
