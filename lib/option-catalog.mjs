// Exact JavaScript port of Hitomiri.Core.OptionMusicBackend discovery & metadata resolution.
// Supports Option roots, single Pack folders, single Song folders, and extra cue/releaseTag roots.

import fs from 'node:fs';
import path from 'node:path';
import { readAcbPreviewRange } from './utf-acb.mjs';
import { mapDifficulty, starLevel } from './ugc.mjs';

function decodeXmlEntities(text) {
  return String(text ?? '')
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#([0-9]+);/g, (_, dec) => String.fromCodePoint(Number.parseInt(dec, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function getTagBlock(xml, tagName) {
  if (!xml) return null;
  const re = new RegExp(`<${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)</${tagName}>`);
  const m = xml.match(re);
  return m ? m[1] : null;
}

function getAllTagBlocks(xml, tagName) {
  if (!xml) return [];
  const re = new RegExp(`<${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)</${tagName}>`, 'g');
  const results = [];
  let m;
  while ((m = re.exec(xml)) !== null) results.push(m[1]);
  return results;
}

function getTagText(xml, tagName) {
  const block = getTagBlock(xml, tagName);
  if (block === null) return null;
  const decoded = decodeXmlEntities(block).trim();
  return decoded.length === 0 ? null : decoded;
}

function isSafeRelative(value) {
  if (!value || value.startsWith('/') || value.startsWith('\\') || value.includes(':')) return false;
  return !value.replace(/\\/g, '/').split('/').some((p) => p === '..');
}

function isFile(p) {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}

function isDir(p) {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

function listSubdirs(dir) {
  if (!isDir(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => path.join(dir, e.name))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function parseIntSafe(s, fallback = 0) {
  if (s === null || s === undefined) return fallback;
  const trimmed = String(s).trim();
  if (!/^[+-]?\d+$/.test(trimmed)) return fallback;
  const n = Number.parseInt(trimmed, 10);
  return Number.isFinite(n) ? n : fallback;
}

function parseFloatSafe(s) {
  const n = Number.parseFloat(String(s ?? ''));
  return Number.isFinite(n) ? n : 0;
}

function formatLevel(value, fraction) {
  return `${value}${fraction >= 50 ? '+' : ''}`;
}

export function parseMusicXml(packName, songDir) {
  const xmlPath = path.join(songDir, 'Music.xml');
  const rawXml = fs.readFileSync(xmlPath, 'utf8').replace(/^\uFEFF/, '');
  const root = getTagBlock(rawXml, 'MusicData') ?? rawXml;

  const nameBlock = getTagBlock(root, 'name');
  const rawId = getTagText(nameBlock, 'id');
  if (rawId === null || !/^[+-]?\d+$/.test(rawId)) {
    throw new Error(`Music.xml missing numeric name.id: ${xmlPath}`);
  }
  const id = Number.parseInt(rawId, 10);
  const title = getTagText(nameBlock, 'str') ?? '';
  const dataName = getTagText(root, 'dataName') ?? path.basename(songDir);
  const sort = getTagText(root, 'sortName') ?? title;
  const artist = getTagText(getTagBlock(root, 'artistName'), 'str') ?? '';
  const genreBlock = getTagBlock(root, 'genreNames');
  const genre = getTagText(genreBlock, 'str') ?? '';
  const jacket = getTagText(getTagBlock(root, 'jaketFile'), 'path') ?? '';
  const releaseDate = getTagText(root, 'releaseDate') ?? '';
  const releaseBlock = getTagBlock(root, 'releaseTagName');
  const releaseTagId = parseIntSafe(getTagText(releaseBlock, 'id'), -1);
  const releaseFallback = getTagText(releaseBlock, 'str') ?? '';
  const cueBlock = getTagBlock(root, 'cueFileName');
  const cueId = parseIntSafe(getTagText(cueBlock, 'id'), -1);
  const cueName = getTagText(cueBlock, 'str') ?? '';
  const starDifficulty = parseIntSafe(getTagText(root, 'starDifType'), 0);
  const worldEndAttribute = getTagText(getTagBlock(root, 'worldsEndTagName'), 'str') ?? '';

  const fumensBlock = getTagBlock(root, 'fumens');
  const fumenRows = getAllTagBlocks(fumensBlock, 'MusicFumenData');
  const charts = [];
  const seenGenerated = new Set();

  for (const row of fumenRows) {
    const enabled = getTagText(row, 'enable');
    if (!enabled || enabled.toLowerCase() !== 'true') continue;
    const file = getTagText(getTagBlock(row, 'file'), 'path');
    if (!isSafeRelative(file)) continue;
    const fullChartPath = path.join(songDir, file);
    if (!isFile(fullChartPath)) continue;

    const officialDifficulty = parseIntSafe(getTagText(getTagBlock(row, 'type'), 'id'), 3);
    const levelVal = parseIntSafe(getTagText(row, 'level'), 0);
    const levelDec = parseIntSafe(getTagText(row, 'levelDecimal'), 0);
    const ugcFileName = file.replace(/\.[^.\\/]+$/, '') + '.ugc';
    const isRawUgc = file.toLowerCase().endsWith('.ugc');

    // Matches OptionMusicBackend.cs precedence: raw exact file wins; equal generated names retain first row.
    if (!isRawUgc && seenGenerated.has(ugcFileName)) continue;
    if (!isRawUgc) seenGenerated.add(ugcFileName);

    const mappedDifficulty = mapDifficulty(officialDifficulty);
    const displayLevel =
      officialDifficulty === 5 ? starLevel(starDifficulty) : formatLevel(levelVal, levelDec);

    charts.push({
      fileName: file,
      ugcFileName,
      path: fullChartPath,
      isRawUgc,
      officialDifficulty,
      difficulty: mappedDifficulty,
      level: officialDifficulty === 5 ? String(levelVal) : formatLevel(levelVal, levelDec),
      displayLevel,
      constant: officialDifficulty === 5 ? 0 : levelVal + levelDec / 100.0,
      designer: getTagText(row, 'notesDesigner') ?? '',
      defaultBpm: parseFloatSafe(getTagText(row, 'defaultBpm')),
    });
  }

  const jacketPath = isSafeRelative(jacket) && isFile(path.join(songDir, jacket))
    ? path.join(songDir, jacket)
    : null;

  return {
    key: `${packName}/${dataName}`,
    pack: packName,
    directory: songDir,
    xmlPath,
    dataName,
    id,
    musicId: String(id),
    title,
    sort,
    artist,
    genre,
    jacket,
    jacketPath,
    releaseDate,
    releaseTagId,
    releaseFallback,
    releaseTag: '',
    starDifficulty,
    worldEndAttribute,
    cueId,
    cueName,
    audio: null,
    previewStart: 0,
    previewStop: 0,
    charts,
  };
}

function findAudioInPack(packName, packRoot, song) {
  if (song.cueId < 0) return null;
  const cueRoot = path.join(packRoot, 'cueFile');
  if (!isDir(cueRoot)) return null;
  const suffix = String(song.cueId).padStart(6, '0');
  const expected = path.join(cueRoot, `cueFile${suffix}`);
  let dir = isDir(expected) ? expected : null;
  if (!dir) {
    dir = listSubdirs(cueRoot).find((p) => path.basename(p).endsWith(suffix)) ?? null;
  }
  if (!dir) return null;

  let acb = song.cueName ? path.join(dir, `${song.cueName}.acb`) : null;
  if (!acb || !isFile(acb)) {
    const candidates = fs
      .readdirSync(dir)
      .filter((n) => n.toLowerCase().endsWith('.acb'))
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    acb = candidates.length > 0 ? path.join(dir, candidates[0]) : null;
  }
  if (!acb) return null;
  const awb = acb.replace(/\.[^.\\/]+$/, '.awb');
  return {
    pack: packName,
    song: song.dataName,
    acb,
    awb: isFile(awb) ? awb : null,
    cueName: song.cueName,
    cueId: song.cueId,
  };
}

function looksLikeOptionRoot(dir) {
  return listSubdirs(dir).some(
    (sub) =>
      isDir(path.join(sub, 'music')) ||
      isDir(path.join(sub, 'cueFile')) ||
      isDir(path.join(sub, 'releaseTag'))
  );
}

function normalizeInputRoots(inputPaths, extraCuePaths) {
  // Returns { rootGroups: Array<Array<{ name, root }>>, restrictedKeys: Set<string> | null }
  const rootGroups = [];
  const restricted = new Set();
  let hasRestriction = false;

  for (const raw of inputPaths) {
    const full = path.resolve(raw);
    if (!isDir(full)) throw new Error(`Option directory not found: ${full}`);

    if (isFile(path.join(full, 'Music.xml'))) {
      // Single song directory
      hasRestriction = true;
      const songName = path.basename(full);
      const musicParent = path.dirname(full);
      const packParent = path.dirname(musicParent);
      const optRootParent = path.dirname(packParent);
      if (path.basename(musicParent).toLowerCase() === 'music' && isDir(packParent)) {
        const packName = path.basename(packParent);
        restricted.add(`${packName}/${songName}`);
        if (looksLikeOptionRoot(optRootParent)) {
          rootGroups.push(listSubdirs(optRootParent).map((p) => ({ name: path.basename(p), root: p })));
        } else {
          rootGroups.push([{ name: packName, root: packParent }]);
        }
      } else {
        restricted.add(`OPTION/${songName}`);
        rootGroups.push([{ name: 'OPTION', root: null, directSongDir: full }]);
      }
    } else if (isDir(path.join(full, 'music'))) {
      // Single pack directory
      rootGroups.push([{ name: path.basename(full), root: full }]);
    } else {
      // Standard Option root directory containing A000, A001, ...
      rootGroups.push(listSubdirs(full).map((p) => ({ name: path.basename(p), root: p })));
    }
  }

  for (const raw of extraCuePaths ?? []) {
    if (!raw || !raw.trim()) continue;
    const full = path.resolve(raw);
    if (!isDir(full)) throw new Error(`Extra cue/releaseTag directory not found: ${full}`);
    if (isDir(path.join(full, 'cueFile')) || isDir(path.join(full, 'releaseTag'))) {
      rootGroups.push([{ name: path.basename(full), root: full, cueOnly: true }]);
    } else if (listSubdirs(full).some((d) => path.basename(d).startsWith('cueFile'))) {
      rootGroups.push([{ name: 'CUE', root: null, cueDirOverride: full, cueOnly: true }]);
    } else {
      rootGroups.push(
        listSubdirs(full).map((p) => ({ name: path.basename(p), root: p, cueOnly: true }))
      );
    }
  }

  return { rootGroups, restricted: hasRestriction ? restricted : null };
}

export function scanOptionCatalog(inputPaths, extraCuePaths = []) {
  const { rootGroups, restricted } = normalizeInputRoots(inputPaths, extraCuePaths);
  const allPacks = rootGroups.flat();
  const seenPackNames = new Set();
  const packs = [];

  for (const group of rootGroups) {
    const groupPacks = [];
    for (const packDesc of group) {
      if (packDesc.cueOnly) continue;
      const pack = { name: packDesc.name, root: packDesc.root, songs: [] };
      const songDirs = packDesc.directSongDir
        ? [packDesc.directSongDir]
        : listSubdirs(path.join(packDesc.root, 'music'));

      for (const dir of songDirs) {
        if (!isFile(path.join(dir, 'Music.xml'))) continue;
        if (restricted && !restricted.has(`${pack.name}/${path.basename(dir)}`)) continue;
        try {
          const song = parseMusicXml(pack.name, dir);
          if (song.charts.length === 0) continue;
          if (pack.root) song.audio = findAudioInPack(pack.name, pack.root, song);
          pack.songs.push(song);
        } catch {
          // Matches OptionMusicBackend.cs: malformed Music.xml rows are skipped cleanly.
        }
      }
      if (pack.songs.length > 0) groupPacks.push(pack);
    }

    // Same-root cue lookup first (matches OptionMusicBackend.cs:137-138).
    for (const pack of groupPacks) {
      for (const song of pack.songs) {
        if (song.audio || song.cueId < 0) continue;
        for (const candidate of group) {
          if (!candidate.root || candidate.root === pack.root) continue;
          song.audio = findAudioInPack(pack.name, candidate.root, song);
          if (song.audio) break;
        }
      }
    }

    for (const pack of groupPacks) {
      if (!seenPackNames.has(pack.name)) {
        seenPackNames.add(pack.name);
        packs.push(pack);
      }
    }
  }

  // Collect ReleaseTag.xml version titles across all roots (matches OptionMusicBackend.cs:141-161).
  const releaseTitles = new Map();
  for (const packDesc of allPacks) {
    if (!packDesc.root) continue;
    for (const tagDir of listSubdirs(path.join(packDesc.root, 'releaseTag'))) {
      const xmlPath = path.join(tagDir, 'ReleaseTag.xml');
      if (!isFile(xmlPath)) continue;
      try {
        const rawXml = fs.readFileSync(xmlPath, 'utf8').replace(/^\uFEFF/, '');
        const id = parseIntSafe(getTagText(getTagBlock(rawXml, 'name'), 'id'), Number.MIN_SAFE_INTEGER);
        const titleName = getTagText(rawXml, 'titleName');
        if (id !== Number.MIN_SAFE_INTEGER && titleName && !releaseTitles.has(id)) {
          releaseTitles.set(id, titleName);
        }
      } catch {}
    }
  }

  // Cross-root cue fallback + releaseTag + ACB preview range (matches OptionMusicBackend.cs:162-184).
  const previewCache = new Map();
  const seenMusicIds = new Map();
  const songs = [];

  for (const pack of packs) {
    for (const song of pack.songs) {
      song.releaseTag = releaseTitles.get(song.releaseTagId)?.trim() || song.releaseFallback.trim();

      if (!song.audio && song.cueId >= 0) {
        for (const candidate of allPacks) {
          if (candidate.cueDirOverride) {
            const fakePack = path.dirname(candidate.cueDirOverride);
            if (path.basename(candidate.cueDirOverride).toLowerCase() === 'cuefile') {
              song.audio = findAudioInPack(pack.name, fakePack, song);
            }
          } else if (candidate.root && candidate.root !== pack.root) {
            song.audio = findAudioInPack(pack.name, candidate.root, song);
          }
          if (song.audio) break;
        }
      }

      if (song.audio) {
        let range = previewCache.get(song.audio.acb);
        if (!range) {
          try {
            range = readAcbPreviewRange(fs.readFileSync(song.audio.acb));
          } catch {
            range = { start: 0, stop: 0 };
          }
          previewCache.set(song.audio.acb, range);
        }
        song.previewStart = range.start;
        song.previewStop = range.stop;
      }

      song.shadowedBy = seenMusicIds.has(song.musicId) ? seenMusicIds.get(song.musicId) : null;
      if (!song.shadowedBy) seenMusicIds.set(song.musicId, song.key);
      songs.push(song);
    }
  }

  const versions = Array.from(
    new Map(
      songs
        .map((s) => [s.releaseTag || 'UNKNOWN', s.releaseTagId])
    ).entries()
  )
    .sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]))
    .map(([name]) => name);

  const genres = Array.from(new Set(songs.map((s) => s.genre || 'UNKNOWN'))).sort((a, b) =>
    a.localeCompare(b)
  );
  const packNames = packs.map((p) => p.name);

  return {
    songs,
    packs: packNames,
    versions,
    genres,
    releaseTagCount: releaseTitles.size,
  };
}
