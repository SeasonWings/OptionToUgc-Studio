import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanOptionCatalog } from '../lib/option-catalog.mjs';
import { convertSongs, generateSongCharts } from '../lib/converter.mjs';
import { scanUgcMusicRoot, readUgcHeader, groupHeaders, chartVersionGroup } from '../lib/ugc-scan.mjs';
import {
  CRIWARE_KEYS,
  buildDecryptionTableType56,
  effectiveHcaKey,
  hcaCrc16,
} from '../lib/hca-decoder.mjs';
import { createServer } from '../server.mjs';
import { parseC2s } from '../lib/c2s.mjs';
import { emitUgc } from '../lib/ugc.mjs';

function be16(arr, v) { arr.push((v >> 8) & 0xff, v & 0xff); }
function be32(arr, v) { arr.push((v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff); }
function le16(arr, v) { arr.push(v & 0xff, (v >> 8) & 0xff); }
function le32(arr, v) { arr.push(v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >>> 24) & 0xff); }

function buildUtf(tableName, columns, rows) {
  const strings = [];
  const offsets = new Map();
  const intern = (s) => {
    if (offsets.has(s)) return offsets.get(s);
    const at = strings.length;
    for (const b of Buffer.from(s, 'utf8')) strings.push(b);
    strings.push(0);
    offsets.set(s, at);
    return at;
  };
  const nameOff = intern(tableName);
  const schema = [];
  let rowSize = 0;
  for (const col of columns) {
    const kind = col[0];
    schema.push(0x50 | (kind === 'I' ? 0x05 : kind === 'S' ? 0x0a : 0x0b));
    be32(schema, intern(col.slice(2)));
    rowSize += kind === 'D' ? 8 : 4;
  }
  const rowBytes = [];
  const data = [];
  for (const row of rows) {
    for (let i = 0; i < columns.length; i++) {
      const kind = columns[i][0];
      if (kind === 'I') be32(rowBytes, row[i] >>> 0);
      else if (kind === 'S') be32(rowBytes, intern(row[i]));
      else {
        const blob = row[i];
        be32(rowBytes, data.length);
        be32(rowBytes, blob.length);
        for (const b of blob) data.push(b);
      }
    }
  }
  const r = 0x20 + schema.length;
  const s = r + rowBytes.length;
  const d = s + strings.length;
  const total = d + data.length;
  const out = [...Buffer.from('@UTF', 'ascii')];
  be32(out, total - 8);
  be16(out, 1);
  be16(out, r - 8);
  be32(out, s - 8);
  be32(out, d - 8);
  be32(out, nameOff);
  be16(out, columns.length);
  be16(out, rowSize);
  be32(out, rows.length);
  out.push(...schema, ...rowBytes, ...strings, ...data);
  return Buffer.from(out);
}

function buildSyntheticHca(key, subkey) {
  const h = [...Buffer.from('HCA\0', 'ascii')];
  be16(h, 0x0200);
  be16(h, 0);
  h.push(...Buffer.from('fmt\0', 'ascii'), 2, 0x00, 0xbb, 0x80);
  be32(h, 2);
  be16(h, 100);
  be16(h, 50);
  h.push(...Buffer.from('comp', 'ascii'));
  be16(h, 0x0010);
  h.push(0x01, 0x0f, 0x01, 0x00, 0x80, 0x80, 0x00, 0x00, 0x00, 0x00);
  h.push(...Buffer.from('ciph', 'ascii'));
  be16(h, 56);
  const size = h.length + 2;
  h[6] = (size >> 8) & 0xff;
  h[7] = size & 0xff;
  const hcrc = hcaCrc16(h, 0, h.length);
  h.push((hcrc >> 8) & 0xff, hcrc & 0xff);

  const eff = effectiveHcaKey(key, subkey);
  const dec = buildDecryptionTableType56(eff);
  const enc = new Uint8Array(256);
  for (let i = 0; i < 256; i++) enc[dec[i]] = i;

  for (let f = 0; f < 2; f++) {
    const blk = new Uint8Array(16);
    blk[0] = 0xff;
    blk[1] = 0xff;
    for (let b = 2; b < 14; b++) blk[b] = enc[0];
    const crc = hcaCrc16(blk, 0, 14);
    blk[14] = (crc >> 8) & 0xff;
    blk[15] = crc & 0xff;
    h.push(...blk);
  }
  return Buffer.from(h);
}

function buildAfs2(subkey, cueId, payload) {
  const out = [...Buffer.from('AFS2', 'ascii'), 0x01, 0x04, 0x02, 0x00];
  le32(out, 1);
  le16(out, 32);
  le16(out, subkey);
  le16(out, cueId);
  const start = (16 + 2 + 8 + 31) & ~31;
  const end = start + payload.length;
  le32(out, start);
  le32(out, end);
  while (out.length < start) out.push(0);
  out.push(...payload);
  return Buffer.from(out);
}

function buildAcb(streamName, startMs, stopMs) {
  const playCmd = Buffer.from([0x07, 0xd0, 0x04, 0x00, 0x02, 0x00, 0x00]);
  const prevCmd = Buffer.alloc(21);
  prevCmd.writeUInt32BE(startMs, 3);
  prevCmd.writeUInt32BE(stopMs, 17);
  return buildUtf(
    'Header',
    ['D:CueTable', 'D:CueNameTable', 'D:TrackTable', 'D:WaveformTable', 'D:SynthTable', 'D:TrackEventTable', 'D:StreamAwbHash'],
    [[
      buildUtf('Cue', ['I:ReferenceType', 'I:ReferenceIndex'], [[3, 0]]),
      buildUtf('CueName', ['I:CueIndex', 'S:CueName'], [[0, 'main']]),
      buildUtf('Track', ['I:EventIndex'], [[0]]),
      buildUtf('Waveform', ['I:Streaming', 'I:StreamAwbId', 'I:MemoryAwbId', 'I:EncodeType', 'I:StreamAwbPortNo'], [[1, 0, 0, 2, 0]]),
      buildUtf('Synth', ['D:ReferenceItems'], [[Buffer.from([0x00, 0x01, 0x00, 0x00])]]),
      buildUtf('TrackEvent', ['D:Command'], [[playCmd], [prevCmd]]),
      buildUtf('StreamAwbHash', ['S:Name'], [[streamName]]),
    ]]
  );
}

test('Synthetic Option pack converts to music/<分类>/music<id> and music/<版本>/music<id> with exact musicID parity', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'opt-ugc-web-syn-'));
  try {
    const optRoot = path.join(tmp, 'option');
    const songDir = path.join(optRoot, 'A001', 'music', 'music0042');
    const cueDir = path.join(optRoot, 'A000', 'cueFile', 'cueFile000111');
    const tagDir = path.join(optRoot, 'A000', 'releaseTag', 'releaseTag000005');
    fs.mkdirSync(songDir, { recursive: true });
    fs.mkdirSync(cueDir, { recursive: true });
    fs.mkdirSync(tagDir, { recursive: true });

    fs.writeFileSync(
      path.join(songDir, 'Music.xml'),
      `<MusicData><dataName>music0042</dataName><name><id>0042</id><str>Test &amp; Parity</str></name>` +
        `<sortName>TESTPARITY</sortName><artistName><str>Artist</str></artistName>` +
        `<genreNames><list><StringID><str>POPS &amp; ANIME</str></StringID></list></genreNames>` +
        `<jaketFile><path>j.dds</path></jaketFile><releaseDate>20261201</releaseDate>` +
        `<releaseTagName><id>5</id><str>v1 1.25.00</str></releaseTagName>` +
        `<cueFileName><id>111</id><str>song</str></cueFileName>` +
        `<fumens>` +
        `<MusicFumenData><enable>true</enable><type><id>0</id></type><file><path>basic.c2s</path></file><level>4</level><levelDecimal>0</levelDecimal><notesDesigner>D1</notesDesigner><defaultBpm>140</defaultBpm></MusicFumenData>` +
        `<MusicFumenData><enable>true</enable><type><id>4</id></type><file><path>ultima.c2s</path></file><level>14</level><levelDecimal>50</levelDecimal><notesDesigner>D2</notesDesigner><defaultBpm>140</defaultBpm></MusicFumenData>` +
        `</fumens></MusicData>`,
      'utf8'
    );
    fs.writeFileSync(path.join(songDir, 'basic.c2s'), 'VERSION\t2.50.00\nBPM\t0\t0\t140\nTAP\t0\t96\t0\t4\n', 'utf8');
    fs.writeFileSync(path.join(songDir, 'ultima.c2s'), 'VERSION\t2.50.00\nBPM\t0\t0\t140\nTAP\t0\t96\t-1\t4\n', 'utf8');
    fs.writeFileSync(
      path.join(songDir, 'j.dds'),
      Buffer.from(
        'RERTIHwAAAAPEAAAAgAAAAIAAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACAAAABBAAAAAAAAACAAAAD/AAAAAP8AAAAA/wAAAAD/ABAAAAAAAAAAAAAAAAAAAAAAAADwECD/EPAg/xAg8P/w8PD/',
        'base64'
      )
    );
    fs.writeFileSync(
      path.join(tagDir, 'ReleaseTag.xml'),
      '<ReleaseTagData><name><id>5</id></name><titleName>CHUNITHM STAR PLUS</titleName></ReleaseTagData>',
      'utf8'
    );
    fs.writeFileSync(path.join(cueDir, 'song.acb'), buildAcb('song', 2500, 4750));
    fs.writeFileSync(path.join(cueDir, 'song.awb'), buildAfs2(0x1234, 0, buildSyntheticHca(CRIWARE_KEYS.SDHD, 0x1234)));

    const catalog = scanOptionCatalog([optRoot]);
    assert.equal(catalog.songs.length, 1);
    assert.equal(catalog.songs[0].musicId, '42');
    assert.equal(catalog.songs[0].title, 'Test & Parity');
    assert.equal(catalog.songs[0].genre, 'POPS & ANIME');
    assert.equal(catalog.songs[0].releaseTag, 'CHUNITHM STAR PLUS');
    assert.equal(catalog.songs[0].previewStart, 2.5);
    assert.equal(catalog.songs[0].previewStop, 4.75);

    // 1. By Genre -> music/POPS & ANIME/music42/
    const outGenre = path.join(tmp, 'out_genre');
    const repGenre = await convertSongs(catalog.songs, {
      outputRoot: outGenre,
      groupBy: 'genre',
      songDirStyle: 'musicId',
      criwareMode: 'SDHD',
      verify: true,
    });
    assert.equal(repGenre.errors.length, 0);
    assert.equal(repGenre.verified, 1);
    const expectedGenreDir = path.join(outGenre, 'music', 'POPS & ANIME', 'music42');
    assert.ok(fs.existsSync(path.join(expectedGenreDir, 'basic.ugc')));
    assert.ok(fs.existsSync(path.join(expectedGenreDir, 'ultima.ugc')));
    assert.ok(fs.existsSync(path.join(expectedGenreDir, 'audio.wav')));
    assert.ok(fs.existsSync(path.join(expectedGenreDir, 'j.dds')));

    const wavHead = fs.readFileSync(path.join(expectedGenreDir, 'audio.wav'));
    assert.equal(wavHead.toString('ascii', 0, 4), 'RIFF');
    assert.equal(wavHead.toString('ascii', 8, 12), 'WAVE');

    const scannedGenre = scanUgcMusicRoot(path.join(outGenre, 'music'));
    assert.equal(scannedGenre.length, 1);
    assert.equal(scannedGenre[0].id, '42');
    assert.equal(scannedGenre[0].genre, 'POPS & ANIME');
    assert.equal(scannedGenre[0].chartVersion, 'CHUNITHM STAR PLUS');

    const original = generateSongCharts(catalog.songs[0], { groupBy: 'version' });
    assert.equal(original.category, 'POPS & ANIME');
    assert.equal(original.versionGroup, 'CHUNITHM STAR PLUS');
    const folder = generateSongCharts(catalog.songs[0], { groupBy: 'version', genrePolicy: 'folder', syncGenreHeader: true });
    assert.equal(folder.category, 'CHUNITHM STAR PLUS');
    assert.equal(folder.hasAuthoredGenre, false);
    assert.ok(folder.charts.every((chart) => !chart.text.includes('@GENRE\t')));
    fs.rmSync(path.join(tagDir, 'ReleaseTag.xml'));
    const fallback = scanOptionCatalog([optRoot]);
    assert.equal(generateSongCharts(fallback.songs[0]).chartVersion, 'v1 1.25.00');

    // 2. By Version -> music/CHUNITHM STAR PLUS/music42/ + PNG jacket + ZIP
    const outVersion = path.join(tmp, 'out_version');
    const repVer = await convertSongs(catalog.songs, {
      outputRoot: outVersion,
      groupBy: 'version',
      songDirStyle: 'musicId',
      syncGenreHeader: true,
      jacketPng: true,
      exportZip: true,
      criwareMode: 'SDHD',
      verify: true,
    });
    assert.equal(repVer.errors.length, 0);
    assert.equal(repVer.verified, 1);
    assert.equal(repVer.items[0].category, 'CHUNITHM STAR PLUS');
    assert.equal(repVer.items[0].chartVersion, 'CHUNITHM STAR PLUS');
    const expectedVerDir = path.join(outVersion, 'music', 'CHUNITHM STAR PLUS', 'music42');
    assert.ok(fs.existsSync(path.join(expectedVerDir, 'basic.ugc')));
    assert.ok(fs.existsSync(path.join(expectedVerDir, 'j.png')));
    assert.ok(fs.existsSync(repVer.items[0].zipPath));

    const pngBytes = fs.readFileSync(path.join(expectedVerDir, 'j.png'));
    assert.deepEqual([...pngBytes.subarray(0, 4)], [137, 80, 78, 71]);

    const verHeader = readUgcHeader(fs.readFileSync(path.join(expectedVerDir, 'basic.ugc'), 'utf8'));
    assert.equal(verHeader.id, '42');
    assert.equal(verHeader.genre, 'CHUNITHM STAR PLUS');
    assert.equal(verHeader.jacket, 'j.png');
    assert.deepEqual(verHeader.preview, [2.5, 4.75]);

    const scannedVer = scanUgcMusicRoot(path.join(outVersion, 'music'));
    assert.equal(scannedVer.length, 1);
    assert.equal(scannedVer[0].id, '42');
    assert.equal(scannedVer[0].genre, 'CHUNITHM STAR PLUS');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Real Option song conversion and HTTP API (when local option root is present)', async (t) => {
  const realOption =
    process.env.OPTION_UGC_TEST_OPTION_ROOT ||
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'option');
  if (!fs.existsSync(realOption)) {
    t.skip('Real Option folder not present');
    return;
  }

  const catalog = scanOptionCatalog([realOption]);
  assert.ok(catalog.songs.length > 0, 'Should discover real Option songs');
  assert.ok(catalog.versions.length > 0, 'Should resolve real ReleaseTag versions');

  // Pick a real song that has BOTH audio cue and DDS jacket.
  const sample = catalog.songs.find((s) => s.audio && s.jacketPath && !s.shadowedBy);
  assert.ok(sample, 'Expected at least one real Option song with audio & jacket');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'opt-ugc-web-real-'));
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Test HTTP endpoints: /api/scan, /api/jacket, /api/ugc-preview, /api/audio
    const scanRes = await fetch(`${baseUrl}/api/scan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ inputs: [realOption] }),
    });
    assert.equal(scanRes.status, 200);
    const scanData = await scanRes.json();
    assert.equal(scanData.totalSongs, catalog.songs.length);

    const jacketRes = await fetch(`${baseUrl}/api/jacket?key=${encodeURIComponent(sample.key)}`);
    assert.equal(jacketRes.status, 200);
    const jacketBuf = Buffer.from(await jacketRes.arrayBuffer());
    assert.deepEqual([...jacketBuf.subarray(0, 4)], [137, 80, 78, 71]);

    const prevRes = await fetch(
      `${baseUrl}/api/ugc-preview?key=${encodeURIComponent(sample.key)}&groupBy=version&syncGenreHeader=true`
    );
    assert.equal(prevRes.status, 200);
    const prevData = await prevRes.json();
    assert.equal(prevData.musicId, sample.musicId);
    assert.equal(prevData.charts[0].category, sample.releaseTag.replace(/[<>:"/\\|?*]/g, '_'));
    assert.equal(prevData.charts[0].chartVersion, sample.releaseTag);
    assert.equal(prevData.charts[0].versionGroup, sample.releaseTag);
    assert.ok(prevData.relativeDir.startsWith('music/'));
    assert.ok(prevData.relativeDir.endsWith(`/music${sample.id}`));

    const audioRes = await fetch(
      `${baseUrl}/api/audio?key=${encodeURIComponent(sample.key)}&criwareMode=SDHD`
    );
    assert.equal(audioRes.status, 200);
    const audioBuf = Buffer.from(await audioRes.arrayBuffer());
    assert.equal(audioBuf.toString('ascii', 0, 4), 'RIFF');
    assert.equal(audioBuf.toString('ascii', 8, 12), 'WAVE');
    assert.ok(audioBuf.length > 44100, 'Decoded real song WAV should have substantial PCM audio');

    // 2. Convert via /api/convert (by version) and check disk output + musicID parity!
    const outVer = path.join(tmp, 'web_out_version');
    const convRes = await fetch(`${baseUrl}/api/convert`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        songKeys: [sample.key],
        outputRoot: outVer,
        groupBy: 'version',
        songDirStyle: 'musicId',
        syncGenreHeader: true,
        criwareMode: 'SDHD',
        verify: true,
      }),
    });
    assert.equal(convRes.status, 200);
    const { jobId } = await convRes.json();

    let job;
    for (let i = 0; i < 200; i++) {
      const st = await fetch(`${baseUrl}/api/jobs/${jobId}`).then((r) => r.json());
      if (st.status !== 'running') {
        job = st;
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(job.status, 'done');
    assert.equal(job.report.errors.length, 0);
    assert.equal(job.report.verified, 1);
    assert.equal(job.report.items[0].musicId, sample.musicId);
    assert.equal(job.report.items[0].scannedMusicId, sample.musicId);

  } finally {
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});


test('UGC scan gates authored genre on version and stops at ENDHEAD', () => {
  for (const [genre, version, category, versionGroup] of [
    ['', '', 'Folder', 'HITOMIRI'],
    [' Authored ', '', 'Folder', 'HITOMIRI'],
    ['', ' AIR ', 'Folder', 'AIR'],
    [' Authored ', ' AIR ', 'Authored', 'AIR'],
  ]) {
    const chart = readUgcHeader(['@SONGID\t42', '@GENRE\t' + genre, '@CHARTVER\t' + version,
      '@ENDHEAD', '@CHARTVER\tIgnored', '@GENRE\tIgnored'].join('\n'));
    const group = groupHeaders(new Map([[3, chart]]), 'Folder');
    assert.equal(group.hasAuthoredGenre, Boolean(genre));
    assert.equal(group.category, category);
    assert.equal(group.versionGroup, versionGroup);
  }
  assert.equal(chartVersionGroup('  \uFEFF '), 'HITOMIRI');
  const group = groupHeaders(new Map([[3, { genre: '', chartVersion: 'SUN' }],
    [2, { genre: 'Authored', chartVersion: 'AIR' }]]), 'Folder');
  assert.equal(group.category, 'Authored');
  assert.equal(group.versionGroup, 'SUN');
});

test('v8 emits PrivateDigits, native air attachments and timing, and removes degenerate continuations', () => {
  const source = [
    'MET\t0\t0\t4\t4',
    'MET\t0\t96\t4\t3',
    'BPM\t0\t0\t120',
    'BPM\t0\t96\t180',
    'DCM\t0\t97\t10\t0.5',
    'STP\t0\t100\t10',
    'DCM\t0\t112\t8\t0.015625',
    'HXD\t0\t0\t0\t4\t96\tDW',
    'AHD\t0\t96\t0\t4\tHLD\t48',
    'SXD\t0\t0\t-1\t4\t0\t-257\t4\tNCL\tCE',
    'SLC\t0\t0\t-257\t4\t24\t292\t4\tNCL',
    'SLD\t0\t24\t292\t4\t24\t36\t4\tNCL',
    'AIR\t0\t48\t36\t4\tSLD',
    'TAP\t0\t50\t1\t4',
    'ASD\t0\t50\t1\t4\tTAP\t10\t10\t2\t4\t0',
    'ALD\t0\t96\t1\t3\t10\t10\t24\t2\t4\t0\tRED\tAxisY',
    'ALD\t0\t120\t1\t3\t0\t2\t24\t2\t4\t3\tRED\tAxisZ',
    'ALD\t0\t144\t1\t3\t0\t2\t24\t2\t4\t3\tRED\tTrace',
    'HXD\t0\t150\t3\t4\t0\tCE',
  ].join('\n');
  const text = emitUgc(parseC2s(source), { id: 42, genre: 'Arcade', chartVersion: ' AIR ' }, {
    officialDifficulty: 3,
  });
  const [head, body] = text.split('@ENDHEAD\n');
  assert.match(head, /@VER\t8\n/);
  assert.match(head, /@CHARTVER\tAIR\n/);
  assert.match(head, /@BEAT\t0\t480\t1920\n@BEAT\t1\t3\t4\n/);
  assert.match(head, /@BPM\t1'0\t180\.00000/);
  assert.match(head, /@SPDMOD\t1'5\t0\.50000/);
  assert.match(head, /@TIL\t0\t1'20\t0\.00000/);
  assert.match(head, /@SPDMOD\t1'80\t0\.01562/);
  assert.match(body, /#0'0:h04\n#480>s\n#1'0:H04N\n#240>s/);
  assert.match(body, /#0'0:s\uE0004\n#120>N\uE9004\n#240>n\uE1004\n#0'240:a\uE1004UCN/);
  assert.match(body, /#0'250:t14\n#0'250:S1450N\n#50>s24\uE000G/);
  assert.match(body, /C13501Y,50/);
  assert.match(body, /C130K1Z,0/);
  assert.match(body, /T130K1/);
  assert.match(body, /:x34C/);
  assert.match(body, /#0'0:x04D\n#0'0:x\uE0004C/);
  assert.doesNotMatch(text, /^@C2S|^#0>|\[\d+\]/m);
});


test('v8 preserves an Air parent at coincident slide ends and emits one native EX marker per position', () => {
  const source = [
    'BPM\t0\t0\t120',
    'SLD\t0\t0\t0\t2\t8\t2\t2',
    'SLD\t0\t4\t8\t2\t20\t7\t2',
    'SLC\t0\t8\t2\t2\t16\t7\t2',
    'SLD\t0\t24\t7\t2\t24\t3\t2',
    'AIR\t0\t24\t7\t2\tSLD',
    'CHR\t0\t100\t1\t4\tUP',
    'AHD\t0\t100\t1\t4\tCHR\t24',
    'HXD\t0\t100\t1\t4\t48\tUP',
    'HXD\t0\t100\t1\t4\t60\tUP',
  ].join('\n');
  const text = emitUgc(parseC2s(source), { id: 42 }, { officialDifficulty: 3 });
  const body = text.split('@ENDHEAD\n')[1];
  assert.match(body, /#0'0:s02\n#40>s22\n#120>c72\n#0'120:a72UCN/);
  assert.match(body, /#0'20:s82\n#100>s72\n#220>s32/);
  assert.equal(body.match(/#0'500:x14U\n/g)?.length, 2);
  assert.ok(body.startsWith("#0'500:x14U\n"));
  assert.match(body, /#0'500:x14U\n#0'500:H14N\n#120>s/);
});

test('v8 preserves exact measure starts when a short C2S bar would round downward', () => {
  const text = emitUgc(parseC2s('MET\t0\t0\t384\t1\nBPM\t0\t0\t120\nTAP\t0\t5\t1\t4\n'),
    { id: 42 }, { officialDifficulty: 3 });
  const beat = text.split('\n').find(line => line.startsWith('@BEAT')).split('\t');
  const beats = Number(beat[2]) * 4 / Number(beat[3]);
  assert.equal(Math.floor(5 * beats * 480), 25);
  assert.match(text, /#5'0:t14/);
});
