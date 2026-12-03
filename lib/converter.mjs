// Option -> UGC conversion engine producing the exact directory structure:
//   music/<版本或分类>/music<id>/
// with guaranteed Option <-> UGC musicID parity verified via OriginalMusicScan.

import fs from 'node:fs';
import path from 'node:path';
import { parseC2s } from './c2s.mjs';
import { emitUgc, replaceUgcHeader } from './ugc.mjs';
import { decodeAcbToWav, resolveCriwareKey } from './hca-decoder.mjs';
import { ddsToPng } from './dds-png.mjs';
import { groupHeaders, normalizeMusicId, readUgcHeader, scanUgcMusicRoot } from './ugc-scan.mjs';
import { buildZipBuffer } from './zip-writer.mjs';

const RESERVED_WIN = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

export function sanitizeFolderName(name, fallback = 'UNKNOWN') {
  const raw = String(name ?? '').trim();
  if (!raw) return fallback;
  let cleaned = '';
  for (const ch of raw) {
    const code = ch.charCodeAt(0);
    if (code < 32 || '<>:"/\\|?*'.includes(ch)) cleaned += '_';
    else cleaned += ch;
  }
  cleaned = cleaned.trim().replace(/[. ]+$/, '');
  if (!cleaned || cleaned === '.' || cleaned === '..' || RESERVED_WIN.test(cleaned.split('.')[0])) {
    return fallback;
  }
  return cleaned;
}

export function resolveMusicRoot(outputRoot) {
  const full = path.resolve(outputRoot);
  if (path.basename(full).toLowerCase() === 'music') return full;
  return path.join(full, 'music');
}

export function computeGroupFolder(song, groupBy) {
  if (groupBy === 'version') {
    const version = song.releaseTag || song.releaseFallback || 'UNKNOWN';
    return sanitizeFolderName(version, 'UNKNOWN');
  }
  const genre = song.genre || 'UNKNOWN';
  return sanitizeFolderName(genre, 'UNKNOWN');
}

export function computeSongFolder(song, songDirStyle = 'musicId') {
  if (songDirStyle === 'dataName') {
    return sanitizeFolderName(song.dataName, `music${song.id}`);
  }
  // Exact user-specified format: music + id (e.g. music242, music567)
  return `music${song.id}`;
}

export function previewSongOutput(song, options = {}) {
  const groupBy = options.groupBy === 'version' ? 'version' : 'genre';
  const groupFolder = computeGroupFolder(song, groupBy);
  const songFolder = computeSongFolder(song, options.songDirStyle);
  return {
    groupFolder,
    songFolder,
    relativeDir: `music/${groupFolder}/${songFolder}`,
  };
}

function genrePolicyOf(options) {
  if (['original', 'folder', 'group'].includes(options.genrePolicy)) return options.genrePolicy;
  return options.syncGenreHeader === true ? 'group' : 'original';
}

export function generateSongCharts(song, options = {}) {
  const groupBy = options.groupBy === 'version' ? 'version' : 'genre';
  const genrePolicy = genrePolicyOf(options);
  const jacketPng = Boolean(options.jacketPng);

  const groupFolder = computeGroupFolder(song, groupBy);
  let targetJacketName = song.jacketPath ? song.jacket : '';
  if (jacketPng && targetJacketName && targetJacketName.toLowerCase().endsWith('.dds')) {
    targetJacketName = targetJacketName.replace(/\.dds$/i, '.png');
  }

  const ugcSongInfo = {
    id: song.id,
    releaseTagId: song.releaseTagId,
    starDifficulty: song.starDifficulty,
    pack: song.pack,
    dataName: song.dataName,
    title: song.title,
    sort: song.sort,
    artist: song.artist,
    genre: genrePolicy === 'folder' ? '' : genrePolicy === 'group' ? groupFolder : song.genre,
    chartVersion: (song.releaseTag?.trim() || song.releaseFallback?.trim() || ''),
    jacket: targetJacketName,
    releaseDate: song.releaseDate,
    releaseTag: song.releaseTag,
    worldEndAttribute: song.worldEndAttribute,
    previewStart: song.previewStart,
    previewStop: song.previewStop,
  };

  const results = [];
  const usedDiffs = new Set();
  const warnings = [];

  for (const chart of song.charts) {
    let text;
    if (chart.isRawUgc) {
      text = fs.readFileSync(chart.path, 'utf8').replace(/^\uFEFF/, '');
      if (genrePolicy !== 'original') text = replaceUgcHeader(text, 'GENRE', ugcSongInfo.genre || null);
      if (ugcSongInfo.chartVersion) text = replaceUgcHeader(text, 'CHARTVER', ugcSongInfo.chartVersion);
      if (targetJacketName !== song.jacket) text = replaceUgcHeader(text, 'JACKET', targetJacketName);
    } else {
      const rawBytes = fs.readFileSync(chart.path);
      const doc = parseC2s(rawBytes);
      text = emitUgc(doc, ugcSongInfo, {
        officialDifficulty: chart.officialDifficulty,
        level: chart.level,
        constant: chart.constant,
        designer: chart.designer,
        defaultBpm: chart.defaultBpm,
      });
    }

    const header = readUgcHeader(text);
    if (!chart.isRawUgc && (header.genre !== (ugcSongInfo.genre?.trim() ?? '') || header.chartVersion !== ugcSongInfo.chartVersion)) {
      throw new Error("Generated GENRE or CHARTVER differs from export metadata for " + chart.ugcFileName);
    }
    if (header.id !== song.musicId) {
      throw new Error(
        `SONGID mismatch for ${song.key}/${chart.ugcFileName}: expected '${song.musicId}', got '${header.id}'`
      );
    }
    if (usedDiffs.has(header.difficulty)) {
      warnings.push(`Duplicate difficulty ${header.difficulty} skipped (${chart.ugcFileName})`);
      continue;
    }
    usedDiffs.add(header.difficulty);
    results.push({
      fileName: chart.ugcFileName,
      difficulty: header.difficulty,
      level: header.level,
      text,
      header,
    });
  }

  return {
    ...groupHeaders(new Map(results.map((chart) => [chart.difficulty, chart.header])), groupFolder),
    charts: results,
    targetJacketName,
    groupFolder,
    warnings,
  };
}

export async function convertSongs(songs, options, hooks = {}) {
  const {
    outputRoot,
    groupBy = 'genre',
    songDirStyle = 'musicId',
    criwareMode = 'SDHD',
    hcaKey = '',
    skipAudio = false,
    jacketPng = false,
    exportZip = false,
    overwrite = true,
    verify = true,
  } = options;

  if (!outputRoot || !String(outputRoot).trim()) {
    throw new Error('Output directory is required.');
  }

  const genrePolicy = genrePolicyOf(options);
  const musicRoot = resolveMusicRoot(outputRoot);
  const zipRoot = exportZip ? path.join(path.dirname(musicRoot), 'ugc-zips') : null;
  const { key: resolvedKey, label: keyLabel } = resolveCriwareKey(criwareMode, hcaKey);

  const onProgress = hooks.onProgress ?? (() => {});
  const onLog = hooks.onLog ?? (() => {});
  const isCancelled = hooks.isCancelled ?? (() => false);

  fs.mkdirSync(musicRoot, { recursive: true });
  if (zipRoot) fs.mkdirSync(zipRoot, { recursive: true });

  const report = {
    musicRoot,
    zipRoot,
    groupBy,
    songDirStyle,
    genrePolicy,
    keyLabel,
    total: songs.length,
    converted: 0,
    skipped: 0,
    failed: 0,
    verified: 0,
    cancelled: false,
    items: [],
    errors: [],
    warnings: [],
    startedAt: Date.now(),
    elapsedMs: 0,
  };

  const seenMusicIds = new Set();

  onLog('info', `Output music root: ${musicRoot} (groupBy=${groupBy}, key=${keyLabel})`);

  for (let idx = 0; idx < songs.length; idx++) {
    if (isCancelled()) {
      report.cancelled = true;
      onLog('warn', 'Conversion cancelled by user.');
      break;
    }

    const song = songs[idx];
    const { groupFolder, songFolder, relativeDir } = previewSongOutput(song, { groupBy, songDirStyle });
    onProgress({
      index: idx,
      total: songs.length,
      converted: report.converted,
      failed: report.failed,
      skipped: report.skipped,
      currentSong: {
        musicId: song.musicId,
        title: song.title,
        relativeDir,
      },
    });

    if (seenMusicIds.has(song.musicId)) {
      report.skipped++;
      const msg = `Skipped duplicate musicID ${song.musicId} (${song.key})`;
      report.warnings.push(msg);
      onLog('warn', msg);
      continue;
    }
    seenMusicIds.add(song.musicId);

    const targetDir = path.join(musicRoot, groupFolder, songFolder);
    try {
      if (fs.existsSync(targetDir) && !overwrite) {
        const existing = fs.readdirSync(targetDir);
        if (existing.length > 0) {
          throw new Error(`Target directory not empty (enable overwrite to replace): ${targetDir}`);
        }
      }

      const generated = generateSongCharts(song, {
        groupBy,
        genrePolicy,
        jacketPng,
      });
      if (generated.charts.length === 0) {
        throw new Error('No valid charts generated');
      }

      // Decode audio WAV (pure JS VGAudio HCA decoder)
      let audioBytes = null;
      const itemWarnings = [...generated.warnings];
      if (!skipAudio) {
        if (!song.audio) {
          itemWarnings.push(`Audio cue not found for musicID ${song.musicId} (cueId=${song.cueId})`);
        } else {
          try {
            audioBytes = decodeAcbToWav(song.audio.acb, resolvedKey);
          } catch (err) {
            itemWarnings.push(`Audio decode failed for musicID ${song.musicId}: ${err.message}`);
          }
        }
      }

      // Prepare jacket bytes
      let jacketBytes = null;
      let jacketFileName = generated.targetJacketName;
      if (song.jacketPath && jacketFileName) {
        const rawJacket = fs.readFileSync(song.jacketPath);
        if (jacketPng && song.jacket.toLowerCase().endsWith('.dds')) {
          const png = ddsToPng(rawJacket);
          if (png) {
            jacketBytes = png;
          } else {
            itemWarnings.push(`DDS decode failed for ${song.jacket}; keeping raw DDS`);
            jacketBytes = rawJacket;
            jacketFileName = song.jacket;
            for (const c of generated.charts) {
              c.text = replaceUgcHeader(c.text, 'JACKET', jacketFileName);
            }
          }
        } else {
          jacketBytes = rawJacket;
        }
      }

      // Write directory output: music/<版本或分类>/music<id>/
      fs.mkdirSync(targetDir, { recursive: true });
      const zipEntries = [];

      for (const c of generated.charts) {
        const buf = Buffer.from(c.text, 'utf8');
        fs.writeFileSync(path.join(targetDir, c.fileName), buf);
        if (exportZip) zipEntries.push({ name: `${songFolder}/${c.fileName}`, data: buf });
      }
      if (audioBytes) {
        fs.writeFileSync(path.join(targetDir, 'audio.wav'), audioBytes);
        if (exportZip) zipEntries.push({ name: `${songFolder}/audio.wav`, data: audioBytes });
      }
      if (jacketBytes && jacketFileName) {
        fs.writeFileSync(path.join(targetDir, jacketFileName), jacketBytes);
        if (exportZip) zipEntries.push({ name: `${songFolder}/${jacketFileName}`, data: jacketBytes });
      }

      let zipPath = null;
      if (exportZip && audioBytes) {
        const groupZipDir = path.join(zipRoot, groupFolder);
        fs.mkdirSync(groupZipDir, { recursive: true });
        zipPath = path.join(groupZipDir, `${songFolder}.zip`);
        fs.writeFileSync(zipPath, buildZipBuffer(zipEntries));
      } else if (exportZip && !audioBytes) {
        itemWarnings.push(`Skipped ZIP for musicID ${song.musicId} (importable ZIP requires audio.wav)`);
      }

      report.converted++;
      for (const w of itemWarnings) report.warnings.push(w);

      report.items.push({
        musicId: song.musicId,
        normalizedMusicId: normalizeMusicId(song.musicId),
        title: song.title,
        artist: song.artist,
        genre: song.genre,
        version: song.releaseTag || song.releaseFallback || '',
        category: generated.category,
        chartVersion: generated.chartVersion,
        versionGroup: generated.versionGroup,
        groupFolder,
        songFolder,
        relativeDir,
        outputDir: targetDir,
        zipPath,
        difficulties: generated.charts.map((c) => c.difficulty).sort((a, b) => a - b),
        chartCount: generated.charts.length,
        hasAudio: Boolean(audioBytes),
        hasJacket: Boolean(jacketBytes),
        verified: false,
        scannedMusicId: null,
        warnings: itemWarnings,
      });

      onLog(
        'ok',
        `[musicID=${song.musicId}] ${song.title} -> ${relativeDir} (${generated.charts.length} charts${audioBytes ? ', WAV' : ''}${jacketBytes ? ', jacket' : ''}) · Category=${generated.category} · ChartVersion=${generated.versionGroup}`
      );
    } catch (err) {
      report.failed++;
      const msg = `[musicID=${song.musicId}] ${song.title} failed: ${err.message}`;
      report.errors.push(msg);
      onLog('error', msg);
    }

    // Yield event loop so SSE progress streams smoothly to the browser.
    await new Promise((resolve) => setImmediate(resolve));
  }

  // Post-conversion verification via OriginalMusicScan over musicRoot!
  if (verify && report.items.length > 0) {
    onLog('info', `Verifying musicID, Category and ChartVersion via OriginalMusicScan on ${musicRoot}...`);
    const scanned = scanUgcMusicRoot(musicRoot);
    const scannedById = new Map(scanned.map((f) => [f.id, f]));

    for (const item of report.items) {
      const folder = scannedById.get(item.musicId);
      if (!folder) {
        const msg = `Verification failed: musicID '${item.musicId}' not found by OriginalMusicScan in ${musicRoot}`;
        report.errors.push(msg);
        onLog('error', msg);
        continue;
      }
      const scannedDiffs = Array.from(folder.charts.keys()).sort((a, b) => a - b);
      const diffMatch =
        scannedDiffs.length === item.difficulties.length &&
        scannedDiffs.every((d, i) => d === item.difficulties[i]);
      const idMatch =
        folder.id === item.musicId &&
        normalizeMusicId(folder.id) === item.normalizedMusicId;

      item.scannedMusicId = folder.id;
      if (idMatch && diffMatch && folder.dir === [item.groupFolder, item.songFolder].join('/') &&
          folder.category === item.category && folder.chartVersion === item.chartVersion &&
          folder.versionGroup === item.versionGroup) {
        item.verified = true;
        report.verified++;
      } else {
        const msg = `Verification mismatch for musicID '${item.musicId}': scannedId='${folder.id}', diffs=[${scannedDiffs}] vs [${item.difficulties}], folder='${folder.dir}', Category='${folder.category}' (expected '${item.category}'), ChartVersion='${folder.chartVersion}' (expected '${item.chartVersion}')`;
        report.errors.push(msg);
        onLog('error', msg);
      }
    }
    onLog(
      report.verified === report.items.length ? 'ok' : 'error',
      `musicID, Category and ChartVersion verification: ${report.verified}/${report.items.length} songs matched exactly.`
    );
  }

  report.elapsedMs = Date.now() - report.startedAt;
  onProgress({
    index: songs.length,
    total: songs.length,
    converted: report.converted,
    failed: report.failed,
    skipped: report.skipped,
    done: true,
    verified: report.verified,
  });

  return report;
}
