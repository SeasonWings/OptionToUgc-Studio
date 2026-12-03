import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { scanOptionCatalog } from '../lib/option-catalog.mjs';
import { generateSongCharts } from '../lib/converter.mjs';
import { parseC2s, EventKind, Kind } from '../lib/c2s.mjs';

const [optionRoot, output] = process.argv.slice(2);
const { songs } = scanOptionCatalog([optionRoot]);
const covered = new Set();

function expected(source) {
  const meters = new Map([[0, { numerator: source.meterNumerator, denominator: source.meterDenominator }]]);
  for (const event of source.events) {
    if (event.kind === EventKind.Meter) meters.set(event.tick, event);
  }
  const changes = [...meters].sort(([x], [y]) => x - y);
  const lastNote = Math.max(0, source.clickCutoff - 3, ...source.clicks, ...source.notes.filter(n => n.kind !== Kind.Region)
    .map(n => Math.max(n.tick, n.endTick)));
  const boundaries = [];
  for (const [i, [tick, meter]] of changes.entries()) {
    if (tick > lastNote) break;
    if (tick > 0) boundaries.push(tick);
    const bar = Math.floor(384 * meter.numerator / meter.denominator) * 5;
    if (bar <= 0 || !Number.isFinite(bar)) break;
    const next = changes[i + 1]?.[0] ?? Infinity;
    for (let t = tick + bar; t <= lastNote && t < next; t += bar) boundaries.push(t);
  }
  return {
    boundaries,
    tempos: source.events.filter(e => e.kind === EventKind.Bpm).map(e => [e.tick, e.value]),
    airHeads: source.notes.filter(n => n.parent !== null && source.notes[n.parent].kind < Kind.Air)
      .map(n => [n.tick, n.lane, n.width]),
    exSingles: source.notes.filter(n => n.kind === Kind.ExTap).map(n => [n.tick, n.lane, n.width]),
    taps: source.notes.filter(n => n.kind === Kind.Tap).map(n => [n.tick, n.lane, n.width]),
  };
}

const manifest = [];
for (const song of songs) {
  const generated = generateSongCharts(song, { groupBy: 'version' });
  assert.equal(generated.charts.length, song.charts.length, song.musicId);
  assert.ok(song.releaseTag, 'Expected a release title for ' + song.musicId);
  const entry = { id: song.musicId, version: song.releaseTag, category: song.genre.trim(), charts: [] };
  assert.ok(entry.category, 'Expected an Option genre for ' + song.musicId);
  const dir = path.join(output, 'music', generated.groupFolder, 'music' + song.id);
  fs.mkdirSync(dir, { recursive: true });
  for (const chart of generated.charts) {
    const c2s = song.charts.find(c => c.ugcFileName === chart.fileName).path;
    covered.add(path.resolve(c2s));
    const file = path.join(dir, chart.fileName);
    fs.writeFileSync(file, chart.text, 'utf8');
    entry.charts.push({ file: path.relative(output, file), difficulty: chart.difficulty,
      ...expected(parseC2s(fs.readFileSync(c2s))) });
  }
  manifest.push(entry);
}

const disk = fs.readdirSync(optionRoot, { recursive: true }).filter(file => file.toLowerCase().endsWith('.c2s'))
  .map(file => path.resolve(optionRoot, file));
assert.ok(disk.length > 0, 'Expected a nonempty C2S corpus');
assert.deepEqual([...covered].sort(), disk.sort());
fs.writeFileSync(path.join(output, 'manifest.json'), JSON.stringify(manifest));
console.log('Exported ' + covered.size + ' charts from ' + songs.length + ' songs');
