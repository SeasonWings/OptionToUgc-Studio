// Convert C2S to HITOMIRI-compatible UGC v8.

import {
  Kind,
  EventKind,
  effectCode,
  airColor,
  crashColor,
} from './c2s.mjs';

const INT32_MAX = 2147483647;
const f64View = new Float64Array(1);
const u64View = new BigUint64Array(f64View.buffer);

function floatBits(x) {
  f64View[0] = x;
  return u64View[0].toString();
}

function fmt5(x) {
  const text = Number(x).toFixed(5);
  // Exact binary midpoints for five decimals are odd multiples of 1/64.
  // Use the same nearest-even tie rule as Rust's fixed-point formatter.
  if (Math.abs(x * 64) % 2 !== 1) return text;
  const last = Number(text.at(-1));
  return last % 2 === 0 ? text : text.slice(0, -1) + (last - 1);
}

function b36(value) {
  let v = Math.max(0, Math.trunc(value));
  let s = '';
  do {
    const digit = v % 36;
    s = String.fromCharCode(digit < 10 ? 48 + digit : 55 + digit) + s;
    v = Math.floor(v / 36);
  } while (v > 0);
  return s;
}

function digit(value) {
  if (value >= 0 && value < 36) return b36(value);
  if (value >= -256 && value < 0) return String.fromCharCode(0xE000 - value - 1);
  if (value >= 36 && value <= 291) return String.fromCharCode(0xE100 + value - 36);
  if (value >= -2048 && value < -256) return String.fromCharCode(0xE200 - value - 257);
  if (value >= 292 && value <= 4387) return String.fromCharCode(0xE900 + value - 292);
  throw new Error('Coordinate outside UGC v8 PrivateDigit range: ' + value);
}

function fmtHeight(value) {
  const raw = Math.sign(value) * Math.round(Math.abs(value));
  const leading = Math.floor(raw / 36);
  return digit(leading) + b36(raw - leading * 36);
}

// C2S positions are absolute ticks on a fixed grid. MET resets the guide
// sequence at its own tick. A partial guide span becomes a short UGC bar.
class Bars {
  constructor(chart, lines) {
    const meters = new Map([[0, { numerator: chart.meterNumerator, denominator: chart.meterDenominator }]]);
    for (const event of chart.events) {
      if (event.kind === EventKind.Meter) meters.set(event.tick, event);
    }
    const entries = [...meters].sort(([a], [b]) => a - b);
    this.sections = [];
    this.clicks = new Set(chart.clicks);
    let measure = 0;
    const add = (tick, size, count, numerator, denominator) => {
      this.sections.push({ tick, measure, size });
      // Non-binary bar lengths can round just below an integer before
      // HITOMIRI floors the measure start. Bias only those ratios upward.
      const value = size % 15 === 0 ? numerator : numerator + '.' + String(numerator).padStart(13, '0');
      lines.push(['@BEAT', measure, value, denominator].join('\t'));
      measure += count;
    };
    for (let i = 0; i < entries.length; i++) {
      const [tick, { numerator, denominator }] = entries[i];
      const end = entries[i + 1]?.[0] ?? Infinity;
      if (tick + 2.5 < chart.clickCutoff) this.clicks.add(tick);
      const size = denominator > 0 ? Math.floor(384 * numerator / denominator) * 5 : 0;
      if (size <= 0) {
        add(tick, 0, 0, 0, 4);
        break;
      }
      const beat = Math.floor(384 / denominator) * 5;
      if (beat > 0) {
        for (let click = tick + beat; click < end && click + 2.5 < chart.clickCutoff; click += beat) {
          this.clicks.add(click);
        }
      }
      const count = Math.floor((end - tick) / size);
      if (count > 0) {
        const exact = numerator * 1920 === size * denominator;
        add(tick, size, count, exact ? numerator : size, exact ? denominator : 1920);
      }
      const remainder = (end - tick) % size;
      if (remainder > 0) add(end - remainder, remainder, 1, remainder, 1920);
    }
  }

  position(tick) {
    const section = this.sections.findLast((bar) => bar.tick <= tick);
    const offset = tick - section.tick;
    const advance = section.size === 0 ? 0 : Math.floor(offset / section.size);
    return (section.measure + advance) + "'" + (offset - advance * section.size);
  }
}

export function mapDifficulty(original) {
  return original === 4 ? 5 : original === 5 ? 4 : original;
}

export function starLevel(raw) {
  switch (raw) {
    case 1: return '1';
    case 3: return '2';
    case 5: return '3';
    case 7: return '4';
    case 9: return '5';
    default: return '';
  }
}

class Timelines {
  constructor(chart) {
    const ids = new Set(
      chart.events.filter((e) => e.kind === EventKind.Scroll && e.timeline > 0).map((e) => e.timeline)
    );
    this.regions = chart.notes.filter(
      (n) => n.kind === Kind.Region && ids.has(n.timeline) && n.timeline > 0
    );
    this.current = 0;
  }

  select(lines, tick, lane, width) {
    let next = 0;
    for (const r of this.regions) {
      if (
        r.timeline > next &&
        tick * 2 + 5 >= r.tick * 2 &&
        tick * 2 + 5 < (r.tick + r.length) * 2 &&
        lane >= r.lane &&
        lane + width <= r.lane + r.width
      ) {
        next = r.timeline;
      }
    }
    if (next !== this.current) {
      lines.push(`@USETIL\t${next}`);
      this.current = next;
    }
  }

  selectNote(lines, n) {
    this.select(lines, n.tick, n.lane, n.width);
  }
}

function emitDuration(lines, values, format) {
  const sorted = [...values].sort((a, b) => a.tick - b.tick || a.length - b.length);
  const transitions = [];
  for (let i = 0; i < sorted.length; i++) {
    const e = sorted[i];
    const end = e.tick + e.length;
    transitions.push({ tick: e.tick, speed: e.value });
    let restored = 1;
    let bestTick = -Infinity;
    let bestIdx = -1;
    for (let j = 0; j < sorted.length; j++) {
      if (j === i) continue;
      const item = sorted[j];
      if (item.tick <= end && item.tick + item.length > end) {
        if (item.tick > bestTick || (item.tick === bestTick && j > bestIdx)) {
          bestTick = item.tick;
          bestIdx = j;
          restored = item.value;
        }
      }
    }
    transitions.push({ tick: end, speed: restored });
  }
  transitions.sort((a, b) => a.tick - b.tick);
  for (const pt of transitions) {
    lines.push(format(pt.tick, pt.speed));
  }
}

function buildChains(notes) {
  const result = [];
  const active = new Map();
  // A source AIR can claim one of two coincident slide ends. Leave that
  // branch terminal so UGC can attach the AIR without a carrier note.
  const airParents = new Set(notes.filter(n => n.parent !== null && notes[n.parent].kind === Kind.Slide)
    .map(n => n.parent));
  for (let index = 0; index < notes.length; index++) {
    const n = notes[index];
    if (n.kind !== Kind.Slide) continue;
    const startKey = `${n.tick}|${n.lane}|${n.width}|${n.noLine ? 1 : 0}`;
    const endKey = `${n.endTick}|${n.endLane}|${n.endWidth}|${n.noLine ? 1 : 0}`;
    let chain = null;
    const pending = active.get(startKey);
    if (pending && pending.length > 0) {
      let best = 0;
      for (let k = 1; k < pending.length; k++) {
        if (pending[k].root < pending[best].root) best = k;
      }
      chain = pending[best];
      pending.splice(best, 1);
      if (pending.length === 0) active.delete(startKey);
    }
    if (chain === null) {
      chain = { root: index, kind: n.kind, segments: [] };
      result.push(chain);
    }
    chain.segments.push(index);
    if (airParents.has(index)) continue;
    let endList = active.get(endKey);
    if (!endList) {
      endList = [];
      active.set(endKey, endList);
    }
    endList.push(chain);
  }

  for (const kind of [Kind.AirSlide, Kind.AirHold]) {
    const children = new Map();
    for (let i = 0; i < notes.length; i++) {
      const n = notes[i];
      if (n.kind === kind && n.parent !== null && notes[n.parent].kind === kind) {
        let list = children.get(n.parent);
        if (!list) {
          list = [];
          children.set(n.parent, list);
        }
        list.push(i);
      }
    }
    const visited = new Set();
    const addChain = (start) => {
      const chain = { root: start, kind, segments: [] };
      let current = start;
      while (!visited.has(current)) {
        visited.add(current);
        chain.segments.push(current);
        const list = children.get(current);
        if (!list) break;
        const next = list.find((idx) => !visited.has(idx));
        if (next === undefined) break;
        current = next;
      }
      result.push(chain);
    };
    for (let i = 0; i < notes.length; i++) {
      const n = notes[i];
      if (n.kind === kind && !visited.has(i) && (n.parent === null || notes[n.parent].kind !== kind)) {
        addChain(i);
      }
    }
    for (let i = 0; i < notes.length; i++) {
      if (notes[i].kind === kind && !visited.has(i)) addChain(i);
    }
  }

  const crash = new Map();
  for (let index = 0; index < notes.length; index++) {
    const n = notes[index];
    if (n.kind !== Kind.AirCrash) continue;
    const cc = crashColor(n.color) + n.axis;
    const startKey = `${n.tick}|${n.lane}|${n.width}|${floatBits(n.height)}|${cc}|${n.density}`;
    const endKey = `${n.endTick}|${n.endLane}|${n.endWidth}|${floatBits(n.endHeight)}|${cc}|${n.density}`;
    let chain = null;
    const queue = crash.get(startKey);
    if (queue && queue.length > 0) {
      chain = queue.shift();
      if (queue.length === 0) crash.delete(startKey);
    }
    if (chain === null) {
      chain = { root: index, kind: n.kind, segments: [] };
      result.push(chain);
    }
    chain.segments.push(index);
    let pending = crash.get(endKey);
    if (!pending) {
      pending = [];
      crash.set(endKey, pending);
    }
    pending.push(chain);
  }
  return result;
}

function emitChain(lines, chart, chain, bars, timelines, segments) {
  const root = chart.notes[chain.root];
  timelines.selectNote(lines, root);
  const head = '#' + bars.position(root.tick) + ':';
  const lane = digit(root.lane) + digit(root.width);
  const movingHold = chain.kind === Kind.AirHold &&
    segments.some(({ endLane, endWidth }) => endLane !== root.lane || endWidth !== root.width);
  switch (chain.kind) {
    case Kind.Slide:
      lines.push(head + 's' + lane);
      break;
    case Kind.AirSlide:
      lines.push(head + 'S' + lane + fmtHeight(root.height) + airColor(root.color));
      break;
    case Kind.AirHold:
      lines.push(head + (movingHold ? 'S' + lane + fmtHeight(80) : 'H' + lane) + airColor(root.color));
      break;
    case Kind.AirCrash: {
      const axis = root.axis === 'AxisY' ? 'Y' : root.axis === 'AxisZ' ? 'Z' : 'N';
      const interval = root.density >= INT32_MAX ? '$' : Math.max(0, root.density);
      const shape = head + (root.axis === 'Trace' ? 'T' : 'C') + lane + fmtHeight(root.height) + crashColor(root.color);
      lines.push(root.axis === 'Trace' ? shape : shape + axis + ',' + interval);
      break;
    }
  }

  for (const [i, { note, endLane, endWidth }] of segments.entries()) {
    timelines.select(lines, note.endTick, endLane, endWidth);
    const joint = chain.kind === Kind.AirCrash ? 'c' :
      chain.kind === Kind.Slide && note.noLine ? (note.control ? 'N' : 'n') :
      movingHold && i + 1 < segments.length ? 's' : (note.control ? 'c' : 's');
    const suffix = chain.kind === Kind.AirSlide || chain.kind === Kind.AirCrash ? fmtHeight(note.endHeight) :
      movingHold ? fmtHeight(80) : '';
    const geometry = chain.kind === Kind.AirHold && !movingHold ? '' : digit(endLane) + digit(endWidth) + suffix;
    lines.push('#' + (note.endTick - root.tick) + '>' + joint + geometry);
  }
}

function emitSingle(lines, note, bars, timelines) {
  timelines.selectNote(lines, note);
  const prefix = '#' + bars.position(note.tick) + ':';
  const lane = digit(note.lane) + digit(note.width);
  switch (note.kind) {
    case Kind.Tap:
    case Kind.Slide: // A zero-length slide retains its ground judgment.
      lines.push(prefix + (note.ex === null ? 't' + lane : 'x' + lane + effectCode(note.ex)));
      break;
    case Kind.Damage:
      lines.push(prefix + 'd' + lane);
      break;
    case Kind.Flick:
      lines.push(prefix + 'f' + lane + 'L');
      break;
    case Kind.ExTap:
      lines.push(prefix + 'x' + lane + effectCode(note.ex));
      break;
    case Kind.Hold:
      if (note.endTick > note.tick) {
        lines.push(prefix + 'h' + lane);
        timelines.select(lines, note.endTick, note.lane, note.width);
        lines.push('#' + (note.endTick - note.tick) + '>s');
      } else {
        lines.push(prefix + (note.ex === null ? 't' + lane : 'x' + lane + effectCode(note.ex)));
      }
      break;
    case Kind.Air:
    case Kind.AirHold:
    case Kind.AirSlide:
      lines.push(prefix + 'a' + lane + note.direction + airColor(note.color));
      break;
  }
}

export function emitUgc(chart, song, info) {
  const lines = [];
  const difficulty = mapDifficulty(info.officialDifficulty);
  const level = info.officialDifficulty === 5 ? starLevel(song.starDifficulty) : info.level;
  const designer = info.designer && info.designer.length > 0 ? info.designer : chart.designer;
  const bpm = chart.mainBpm > 0 ? chart.mainBpm : info.defaultBpm > 0 ? info.defaultBpm : 120;

  lines.push('@VER\t8');
  lines.push('@EXVER\t2');
  lines.push("'PenguinTools dialect: original", "'PenguinTools editor: extended", "'MGR_ORIGIN=ZERO_V1");
  lines.push(`@TITLE\t${song.title ?? ''}`);
  lines.push(`@SORT\t${song.sort ?? ''}`);
  lines.push(`@ARTIST\t${song.artist ?? ''}`);
  if (song.genre?.trim()) lines.push('@GENRE\t' + song.genre.trim());
  lines.push('@CHARTVER\t' + (song.chartVersion ?? song.releaseTag ?? '').trim());
  lines.push(`@DESIGN\t${designer ?? ''}`);
  lines.push(`@DIFF\t${difficulty}`);
  if (difficulty === 4 && song.worldEndAttribute) {
    lines.push(`@WEATTR\t${song.worldEndAttribute}`);
  }
  lines.push(`@LEVEL\t${level ?? ''}`);
  if (info.constant > 0) {
    lines.push(`@CONST\t${info.constant}`);
  }
  // Exact decimal integer SONGID matching Hitomiri.Core.OptionUgc.Emit.
  lines.push(`@SONGID\t${song.id}`);
  lines.push(`@RLDATE\t${song.releaseDate ?? ''}`);
  if (song.releaseTag) {
    lines.push(`@RELTAG\t${song.releaseTagId}\t${song.releaseTag}`);
  }
  lines.push('@BGM\taudio.wav');
  lines.push('@BGMOFS\t0.00000');
  lines.push(`@BGMPRV\t${fmt5(song.previewStart ?? 0)}\t${fmt5(song.previewStop ?? 0)}`);
  lines.push(`@JACKET\t${song.jacket ?? ''}`);

  for (const directive of [
    '@BGIMG\t',
    '@BGMODE\tPASSIVE\tFALSE',
    '@FLDCOL\t-1',
    '@FLDIMG\t',
    '@FLAG\tDIFFTTL\tFALSE',
    '@FLAG\tSOFFSET\tFALSE',
    '@FLAG\tCLICK\tFALSE',
    '@FLAG\tEXLONG\tTRUE',
    '@FLAG\tBGMWCMP\tFALSE',
    '@FLAG\tHIPRECISION\tTRUE',
    '@TICKS\t480',
  ]) {
    lines.push(directive);
  }
  lines.push(`@MAINBPM\t${fmt5(bpm)}`);

  const bars = new Bars(chart, lines);
  for (const e of chart.events) {
    if (e.kind === EventKind.Bpm) lines.push('@BPM\t' + bars.position(e.tick) + '\t' + fmt5(e.value));
  }

  emitDuration(
    lines,
    chart.events.filter((e) => e.kind === EventKind.Speed),
    (tick, speed) => `@SPDMOD\t${bars.position(tick)}\t${fmt5(speed)}`
  );

  const scrollTimelines = Array.from(
    new Set(chart.events.filter((e) => e.kind === EventKind.Scroll).map((e) => Math.max(0, e.timeline)))
  ).sort((a, b) => a - b);
  for (const id of scrollTimelines) {
    emitDuration(
      lines,
      chart.events.filter((e) => e.kind === EventKind.Scroll && Math.max(0, e.timeline) === id),
      (tick, speed) => `@TIL\t${id}\t${bars.position(tick)}\t${fmt5(speed)}`
    );
  }

  lines.push('@MAINTIL\t0', '@ENDHEAD');
  const timelines = new Timelines(chart);
  const chains = buildChains(chart.notes);
  const owners = new Map();
  const segments = new Map();
  for (const chain of chains) {
    let previous = chart.notes[chain.root].tick;
    const points = [];
    for (const [i, index] of chain.segments.entries()) {
      owners.set(index, chain);
      const note = chart.notes[index];
      const next = chart.notes[chain.segments[i + 1]] ?? note;
      const hold = chain.kind === Kind.AirHold;
      const point = { note, endLane: hold ? next.lane : note.endLane, endWidth: hold ? next.width : note.endWidth };
      if (note.endTick > previous) {
        points.push(point);
        previous = note.endTick;
      } else if (note.endTick === previous && points.length > 0) {
        points[points.length - 1] = point;
      }
    }
    segments.set(chain, points);
  }

  // The parser derives AttachKind from the previous row and only attaches to
  // ground singles or to the final endpoint of a ground long note.
  const attached = new Map();
  for (const [i, note] of chart.notes.entries()) {
    if (note.kind !== Kind.Air && note.kind !== Kind.AirHold && note.kind !== Kind.AirSlide) continue;
    const parent = chart.notes[note.parent];
    if (!parent || parent.kind >= Kind.Air) continue;
    const chain = owners.get(i);
    if (chain && chain.root !== i) continue;
    const ground = owners.get(note.parent);
    const points = ground ? segments.get(ground) : [];
    const end = points.at(-1);
    const root = ground ? chart.notes[ground.root] : parent;
    const tick = end?.note.endTick ?? (parent.kind === Kind.Hold ? Math.max(parent.tick, parent.endTick) : root.tick);
    const lane = end?.endLane ?? root.lane;
    const width = end?.endWidth ?? root.width;
    const parentIndex = ground?.root ?? note.parent;
    if (note.tick === tick && note.lane === lane && note.width === width && !attached.has(parentIndex)) {
      attached.set(parentIndex, i);
    }
  }

  const order = chart.notes.map((_, i) => i).sort((a, b) => chart.notes[a].tick - chart.notes[b].tick || a - b);
  // One exact ExTap supplies every coincident long head in the native
  // parser. Its reverse-order Air lookup must see authored ExTaps first.
  const keyOf = (n) => [n.tick, n.lane, n.width].join('|');
  const airExKeys = new Set([...attached.keys()].map(i => chart.notes[i])
    .filter(n => n.kind === Kind.ExTap).map(keyOf));
  const exHeads = new Map();
  for (const i of order) {
    const n = chart.notes[i];
    const chain = owners.get(i);
    const isLongHead = n.kind === Kind.Hold && n.endTick > n.tick ||
      chain?.kind === Kind.Slide && chain.root === i && segments.get(chain).length > 0;
    const key = keyOf(n);
    if (isLongHead && n.ex !== null && !exHeads.has(key)) exHeads.set(key, n);
  }
  const emitExHeads = (early) => {
    for (const [key, n] of exHeads) {
      if (airExKeys.has(key) !== early) continue;
      timelines.selectNote(lines, n);
      lines.push('#' + bars.position(n.tick) + ':x' + digit(n.lane) + digit(n.width) + effectCode(n.ex));
    }
  };
  emitExHeads(true);

  const emit = (i) => {
    const note = chart.notes[i];
    const chain = owners.get(i);
    const points = chain ? segments.get(chain) : [];
    if (points.length) emitChain(lines, chart, chain, bars, timelines, points);
    else if (note.kind !== Kind.AirCrash) emitSingle(lines, note, bars, timelines);
  };
  for (const i of order) {
    const note = chart.notes[i];
    if (note.kind === Kind.Region || note.kind === Kind.Air || note.kind === Kind.AirHold || note.kind === Kind.AirSlide) continue;
    if (owners.has(i) && owners.get(i).root !== i) continue;
    emit(i);
    if (attached.has(i)) emit(attached.get(i));
  }
  emitExHeads(false);
  for (const tick of [...bars.clicks].sort((a, b) => a - b)) lines.push('#' + bars.position(tick) + ':c');

  return lines.join('\n') + '\n';
}

export function replaceUgcHeader(ugcText, directive, newValue) {
  const prefix = '@' + directive + '\t';
  const parts = ugcText.split('\n');
  const end = parts.findIndex((line) => line.trimEnd() === '@ENDHEAD');
  const firstRow = parts.findIndex((line) => line.startsWith('#'));
  const limit = end >= 0 ? end : firstRow >= 0 ? firstRow : parts.length;
  const isField = (line) => line.startsWith(prefix) || line.trimEnd() === '@' + directive;
  const head = parts.slice(0, limit);
  const index = head.findIndex(isField);
  const updated = head.filter((line) => !isField(line));
  if (newValue !== null) updated.splice(index >= 0 ? index : updated.length, 0, prefix + newValue);
  return updated.concat(parts.slice(limit)).join('\n');
}
