// Exact JavaScript port of Hitomiri.Core.OptionC2s (open-umiguri main f44ce98 src-tauri/src/option/c2s.rs).

const utf8Decoder = new TextDecoder('utf-8', { fatal: true });
const sjisDecoder = new TextDecoder('shift_jis', { fatal: true });

export const Effect = Object.freeze({
  Up: 0,
  Down: 1,
  Center: 2,
  Left: 3,
  Right: 4,
  RotateLeft: 5,
  RotateRight: 6,
  InOut: 7,
});

export const Color = Object.freeze({
  Default: 0,
  Pink: 1,
  Green: 2,
  Lime: 3,
  Red: 4,
  Black: 5,
  Violet: 6,
  Blue: 7,
  DodgerBlue: 8,
  Aqua: 9,
  Cyan: 10,
  Yellow: 11,
  Orange: 12,
  Gray: 13,
  Purple: 14,
  None: 15,
});

export const Kind = Object.freeze({
  Tap: 0,
  Damage: 1,
  Flick: 2,
  ExTap: 3,
  Hold: 4,
  Slide: 5,
  Air: 6,
  AirHold: 7,
  AirSlide: 8,
  AirCrash: 9,
  Region: 10,
});

export const EventKind = Object.freeze({
  Bpm: 0,
  Meter: 1,
  Scroll: 2,
  Speed: 3,
});

const EFFECT_CODES = 'UDCWARLI';
const AIR_COLORS = 'NIGMRKVBDACYOHPZ';
const CRASH_COLORS = '0B541DA986732CYZ';
const VALID_PARENTS = new Set([
  'TAP', 'HLD', 'SLD', 'AIR', 'AHD', 'FLK', 'CHR', 'MNE', 'ASC', 'ASD', 'AHX', 'ALD', 'ASO', 'HHD', 'HHX',
]);

export function effectCode(effect) {
  return EFFECT_CODES[effect] ?? 'U';
}

export function airColor(color) {
  return AIR_COLORS[color] ?? 'N';
}

export function crashColor(color) {
  return CRASH_COLORS[color] ?? '0';
}

export function hasParent(note) {
  return note.kind === Kind.Air || note.kind === Kind.AirHold || note.kind === Kind.AirSlide;
}

export function hasEnd(note) {
  return (
    note.kind === Kind.Hold ||
    note.kind === Kind.Slide ||
    note.kind === Kind.AirHold ||
    note.kind === Kind.AirSlide ||
    note.kind === Kind.AirCrash
  );
}

export function hasHeight(note) {
  return note.kind === Kind.AirSlide || note.kind === Kind.AirCrash;
}

export function noteId(note) {
  switch (note.kind) {
    case Kind.Tap: return 'TAP';
    case Kind.Damage: return 'MNE';
    case Kind.Flick: return 'FLK';
    case Kind.ExTap: return 'CHR';
    case Kind.Hold: return 'HLD';
    case Kind.Slide: return 'SLD';
    case Kind.Air: return 'AIR';
    case Kind.AirHold: return note.control ? 'AHX' : 'AHD';
    case Kind.AirSlide: return note.control ? 'ASC' : 'ASD';
    case Kind.AirCrash: return 'ALD';
    default: return 'SLA';
  }
}

export function decodeC2sBytes(bytes) {
  let text;
  try {
    text = utf8Decoder.decode(bytes);
  } catch {
    // Reject CP932 bytes outside WHATWG Shift-JIS envelope (A0/FD/FE/FF), matching OptionC2s.Decode.
    for (let i = 0; i < bytes.length; i++) {
      const b = bytes[i];
      if (b <= 0x80 || (b >= 0xa1 && b <= 0xdf)) continue;
      if ((b >= 0x81 && b <= 0x9f) || (b >= 0xe0 && b <= 0xfc)) {
        if (++i < bytes.length) {
          const trail = bytes[i];
          if ((trail >= 0x40 && trail <= 0x7e) || (trail >= 0x80 && trail <= 0xfc)) continue;
        }
      }
      throw new Error('chart is neither UTF-8 nor Shift-JIS');
    }
    text = sjisDecoder.decode(bytes);
  }
  return text.startsWith('\uFEFF') ? text.slice(1) : text;
}

function token(t, i) {
  return i < t.length && t[i].length > 0 ? t[i] : null;
}

function parseLeadingInt(t, i) {
  const s = (token(t, i) ?? '').trimStart();
  let end = 0;
  while (
    end < s.length &&
    ((s[end] >= '0' && s[end] <= '9') || (end === 0 && (s[end] === '+' || s[end] === '-')))
  ) {
    end++;
  }
  if (end === 0) return 0;
  const n = Number.parseInt(s.slice(0, end), 10);
  return Number.isFinite(n) ? n : 0;
}

function parseLeadingFloat(t, i) {
  const s = (token(t, i) ?? '').trimStart();
  for (let end = s.length; end > 0; end--) {
    const sub = s.slice(0, end);
    if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(sub)) continue;
    const n = Number(sub);
    if (Number.isFinite(n)) return n;
  }
  return 0;
}

function roundAwayFromZero(x) {
  return x >= 0 ? Math.floor(x + 0.5) : -Math.floor(-x + 0.5);
}

function nodeTick(t) {
  return (parseLeadingInt(t, 1) * 384 + parseLeadingInt(t, 2)) * 5;
}

function scaleTick(value, resolution) {
  return roundAwayFromZero((value * 1920.0) / resolution);
}

function clampWidth(n) {
  return Math.max(1, Math.min(16, n));
}

function convertHeight(n) {
  return (Math.trunc(n * 10 + 0.5) / 10.0 - 1) * 20;
}

function readEffect(t, i) {
  switch (token(t, i)) {
    case 'UP': return Effect.Up;
    case 'DW': return Effect.Down;
    case 'CE': return Effect.Center;
    case 'LC': return Effect.Left;
    case 'RC': return Effect.Right;
    case 'LS': return Effect.RotateLeft;
    case 'RS': return Effect.RotateRight;
    case 'BS': return Effect.InOut;
    default: return null;
  }
}

function readColor(t, i) {
  switch (token(t, i)) {
    case 'NON': return Color.None;
    case 'PNK': return Color.Pink;
    case 'GRN': return Color.Green;
    case 'LIM': return Color.Lime;
    case 'RED': return Color.Red;
    case 'BLK': return Color.Black;
    case 'VLT': return Color.Violet;
    case 'BLU': return Color.Blue;
    case 'DGR': return Color.DodgerBlue;
    case 'AQA': return Color.Aqua;
    case 'CYN': return Color.Cyan;
    case 'YEL': return Color.Yellow;
    case 'ORN': return Color.Orange;
    case 'GRY': return Color.Gray;
    case 'PPL': return Color.Purple;
    default: return Color.Default;
  }
}

function readAirColor(t, i) {
  const v = token(t, i);
  return v === 'GRN' ? Color.Green : v === 'PNK' ? Color.Pink : Color.Default;
}

function readParent(t) {
  const v = token(t, 5);
  return v !== null && VALID_PARENTS.has(v) ? v : 'TAP';
}

function readNote(id, t, chart) {
  const n = {
    kind: Kind.Tap,
    tick: nodeTick(t),
    endTick: 0,
    density: 0,
    length: 0,
    lane: parseLeadingInt(t, 3),
    width: clampWidth(parseLeadingInt(t, 4)),
    endLane: 0,
    endWidth: 0,
    timeline: 0,
    height: 0,
    endHeight: 0,
    control: false,
    noLine: false,
    ex: null,
    color: Color.Default,
    direction: 'UC',
    parentId: 'TAP',
    axis: 'DEF',
    parent: null,
  };

  switch (id) {
    case 'TAP':
      n.kind = Kind.Tap;
      break;
    case 'MNE':
      n.kind = Kind.Damage;
      break;
    case 'FLK':
      n.kind = Kind.Flick;
      break;
    case 'CHR':
      n.kind = Kind.ExTap;
      n.ex = readEffect(t, 5) ?? Effect.Up;
      break;
    case 'HLD':
    case 'HXD':
      n.kind = Kind.Hold;
      n.endTick = n.tick + scaleTick(parseLeadingInt(t, 5), chart.resolution);
      if (id === 'HXD') n.ex = readEffect(t, 6) ?? Effect.Up;
      break;
    case 'SLA':
      n.kind = Kind.Region;
      n.length = scaleTick(parseLeadingInt(t, 5), chart.resolution);
      n.timeline = parseLeadingInt(t, 6);
      break;
    case 'SLC':
    case 'SLD':
    case 'SXC':
    case 'SXD':
      n.kind = Kind.Slide;
      n.endTick = n.tick + scaleTick(parseLeadingInt(t, 5), chart.resolution);
      n.endLane = parseLeadingInt(t, 6);
      n.endWidth = clampWidth(parseLeadingInt(t, 7));
      n.noLine = token(t, 8) === 'NCL';
      n.control = id.endsWith('C');
      if (id.startsWith('SX')) n.ex = readEffect(t, 9) ?? Effect.Up;
      break;
    case 'AIR':
    case 'AUL':
    case 'AUR':
    case 'ADW':
    case 'ADL':
    case 'ADR':
      n.kind = Kind.Air;
      n.parentId = readParent(t);
      n.color = readAirColor(t, 6);
      n.direction =
        id === 'AUL' ? 'UL' :
        id === 'AUR' ? 'UR' :
        id === 'ADW' ? 'DC' :
        id === 'ADL' ? 'DL' :
        id === 'ADR' ? 'DR' : 'UC';
      break;
    case 'AHD':
    case 'AHX':
      n.kind = Kind.AirHold;
      n.parentId = readParent(t);
      n.endTick = n.tick + scaleTick(parseLeadingInt(t, 6), chart.resolution);
      n.control = id === 'AHX';
      n.color = readAirColor(t, 7);
      break;
    case 'ASC':
    case 'ASD':
      n.kind = Kind.AirSlide;
      n.parentId = readParent(t);
      n.endTick = n.tick + scaleTick(parseLeadingInt(t, 7), chart.resolution);
      n.endLane = parseLeadingInt(t, 8);
      n.endWidth = clampWidth(parseLeadingInt(t, 9));
      n.height = convertHeight(parseLeadingFloat(t, 6));
      n.endHeight = convertHeight(parseLeadingFloat(t, 10));
      n.control = id === 'ASC';
      n.color = readAirColor(t, 11);
      break;
    case 'ALD': {
      n.kind = Kind.AirCrash;
      n.density = scaleTick(parseLeadingInt(t, 5), chart.resolution);
      n.height = convertHeight(parseLeadingFloat(t, 6));
      n.endTick = n.tick + scaleTick(parseLeadingInt(t, 7), chart.resolution);
      n.endLane = parseLeadingInt(t, 8);
      n.endWidth = clampWidth(parseLeadingInt(t, 9));
      n.endHeight = convertHeight(parseLeadingFloat(t, 10));
      n.color = readColor(t, 11);
      const axis = token(t, 12);
      n.axis = axis === 'AxisY' || axis === 'AxisZ' || axis === 'Trace' ? axis : 'DEF';
      break;
    }
    default:
      return null;
  }
  return n;
}

function passOf(id) {
  switch (id) {
    case 'VERSION':
    case 'MUSIC':
    case 'DIFFICULT':
    case 'LEVEL':
    case 'CREATOR':
    case 'BPM_DEF':
    case 'MET_DEF':
    case 'RESOLUTION':
    case 'CLK_DEF':
    case 'PROGJUDGE_BPM':
    case 'PROGJUDGE_AER':
      return 0;
    case 'BPM':
    case 'MET':
    case 'CLK':
    case 'SLP':
    case 'SFL':
    case 'DCM':
    case 'STP':
      return 1;
    default:
      return 2;
  }
}

function parentMatches(n, id) {
  if (id === 'SLD') return n.kind === Kind.Slide;
  if (id === 'HLD') return n.kind === Kind.Hold;
  if (id === 'AHD') return n.kind === Kind.AirHold;
  return noteId(n) === id;
}

function noteEnd(n) {
  const sameLane = n.kind === Kind.Hold || n.kind === Kind.AirHold;
  return {
    tick: n.endTick,
    lane: sameLane ? n.lane : n.endLane,
    width: sameLane ? n.width : n.endWidth,
  };
}

function attachPoint(n, target) {
  if (n.kind === Kind.AirHold && n.endTick === target.tick && n.width === target.width) return true;
  const end = noteEnd(n);
  if (hasHeight(n) && hasHeight(target)) {
    return (
      end.tick === target.tick &&
      end.lane === target.lane &&
      end.width === target.width &&
      Math.abs(n.endHeight - target.height) < 1e-6
    );
  }
  if (hasEnd(n) && end.tick === target.tick && end.lane === target.lane && end.width === target.width) {
    return true;
  }
  return n.tick === target.tick && n.lane === target.lane && n.width === target.width;
}

function resolvePairs(notes) {
  const used = new Set();
  const slideExtended = new Set();
  const activeSlides = new Map();

  for (let i = 0; i < notes.length; i++) {
    const target = notes[i];
    if (target.kind === Kind.Slide) {
      const startKey = `${target.tick}|${target.lane}|${target.width}|${target.noLine ? 1 : 0}`;
      const q = activeSlides.get(startKey);
      if (q && q.length > 0) {
        const prev = q.shift();
        if (q.length === 0) activeSlides.delete(startKey);
        slideExtended.add(prev);
      }
      const endKey = `${target.endTick}|${target.endLane}|${target.endWidth}|${target.noLine ? 1 : 0}`;
      let endQueue = activeSlides.get(endKey);
      if (!endQueue) {
        endQueue = [];
        activeSlides.set(endKey, endQueue);
      }
      endQueue.push(i);
      continue;
    }
    if (!hasParent(target)) continue;

    let best = null;
    let bestUsed = 2;
    let bestDist = Infinity;
    for (let j = 0; j < i; j++) {
      const cand = notes[j];
      if (!parentMatches(cand, target.parentId)) continue;
      if (cand.kind === Kind.Slide && slideExtended.has(j)) continue;
      if (!attachPoint(cand, target)) continue;
      const isUsed = used.has(j) ? 1 : 0;
      const dist = Math.abs((hasEnd(cand) ? cand.endTick : cand.tick) - target.tick);
      if (isUsed < bestUsed || (isUsed === bestUsed && dist < bestDist)) {
        best = j;
        bestUsed = isUsed;
        bestDist = dist;
      }
    }
    if (best !== null) {
      used.add(best);
      target.parent = best;
    }
  }
}

function recomputeBpm(c) {
  const bpms = c.events
    .filter((e) => e.kind === EventKind.Bpm && e.value > 0)
    .sort((a, b) => a.tick - b.tick);
  let end = 0;
  for (const n of c.notes) {
    if (n.kind === Kind.Region) continue;
    const t = hasEnd(n) ? n.endTick : n.tick;
    if (t > end) end = t;
  }
  const durations = new Map();
  for (let i = 0; i < bpms.length; i++) {
    const bpm = bpms[i];
    const key = Math.trunc(bpm.value * 1000 + 0.5);
    const nextTick = i + 1 < bpms.length ? bpms[i + 1].tick : end;
    const prev = durations.get(key) ?? 0;
    durations.set(key, prev + ((nextTick - bpm.tick) * 60.0) / (480 * bpm.value));
  }
  const sortedKeys = Array.from(durations.keys()).sort((a, b) => a - b);
  let longest = -Infinity;
  for (const key of sortedKeys) {
    const duration = durations.get(key);
    if (duration > longest) {
      c.mainBpm = key / 1000.0;
      longest = duration;
    }
  }
}

export function parseC2s(input) {
  const text = typeof input === 'string' ? (input.startsWith('\uFEFF') ? input.slice(1) : input) : decodeC2sBytes(input);
  const c = {
    version: '',
    musicId: '',
    designer: '',
    difficulty: 0,
    meterDenominator: 4,
    meterNumerator: 4,
    resolution: 384,
    level: 0,
    mainBpm: 0,
    progJudgeBpm: 240,
    progJudgeAer: 0.999,
    clickCutoff: 0,
    clicks: [],
    events: [],
    notes: [],
  };

  const lines = text.replace(/\r\n/g, '\n').split('\n');
  for (let pass = 0; pass < 3; pass++) {
    for (const raw of lines) {
      if (raw.length === 0 || raw.startsWith('//')) continue;
      const t = raw.split('\t');
      const id = t[0];
      if (passOf(id) !== pass) continue;
      switch (id) {
        case 'VERSION': c.version = token(t, 1) ?? ''; break;
        case 'MUSIC': c.musicId = token(t, 1) ?? ''; break;
        case 'DIFFICULT': c.difficulty = parseLeadingInt(t, 1); break;
        case 'LEVEL': c.level = parseLeadingFloat(t, 1); break;
        case 'CREATOR': c.designer = token(t, 1) ?? ''; break;
        case 'BPM_DEF': c.mainBpm = parseLeadingFloat(t, 2); break;
        case 'MET_DEF':
          c.meterDenominator = parseLeadingInt(t, 1);
          c.meterNumerator = parseLeadingInt(t, 2);
          break;
        case 'RESOLUTION':
          break;
        case 'CLK_DEF':
          c.clickCutoff = scaleTick(parseLeadingInt(t, 1), 384);
          break;
        case 'CLK':
          c.clicks.push(nodeTick(t));
          break;
        case 'PROGJUDGE_BPM': {
          const pbpm = parseLeadingFloat(t, 1);
          if (pbpm > 0) c.progJudgeBpm = pbpm;
          break;
        }
        case 'PROGJUDGE_AER':
          c.progJudgeAer = parseLeadingFloat(t, 1);
          break;
        case 'BPM':
          c.events.push({ kind: EventKind.Bpm, tick: nodeTick(t), length: 0, value: parseLeadingFloat(t, 3), numerator: 0, denominator: 0, timeline: 0 });
          break;
        case 'MET':
          c.events.push({ kind: EventKind.Meter, tick: nodeTick(t), length: 0, value: 0, denominator: parseLeadingInt(t, 3), numerator: parseLeadingInt(t, 4), timeline: 0 });
          break;
        case 'SLP':
        case 'SFL':
        case 'DCM':
          c.events.push({
            kind: id === 'DCM' ? EventKind.Speed : EventKind.Scroll,
            tick: nodeTick(t),
            length: scaleTick(parseLeadingInt(t, 3), c.resolution),
            value: parseLeadingFloat(t, 4),
            numerator: 0,
            denominator: 0,
            timeline: id === 'SLP' ? parseLeadingInt(t, 5) : 0,
          });
          break;
        case 'STP':
          c.events.push({
            kind: EventKind.Scroll,
            tick: nodeTick(t),
            length: scaleTick(parseLeadingInt(t, 3), c.resolution),
            value: 0,
            numerator: 0,
            denominator: 0,
            timeline: 0,
          });
          break;
        case 'ASO':
        case 'HHD':
        case 'HHX':
          throw new Error(`${id} is recognized by C2S 2.50 but is not implemented by the player`);
        default: {
          const note = readNote(id, t, c);
          if (note !== null) c.notes.push(note);
          break;
        }
      }
    }
  }

  resolvePairs(c.notes);
  const remap = new Array(c.notes.length).fill(null);
  const accepted = [];
  for (let i = 0; i < c.notes.length; i++) {
    const note = c.notes[i];
    if (hasParent(note)) {
      note.parent = note.parent !== null ? remap[note.parent] : null;
      if (note.parent === null) continue;
    }
    remap[i] = accepted.length;
    accepted.push(note);
  }
  c.notes = accepted;
  c.events.sort((a, b) => a.tick - b.tick);
  recomputeBpm(c);
  return c;
}
