// HITOMIRI UGC header scanning and song grouping.

import fs from 'node:fs';
import path from 'node:path';

export function normalizeMusicId(value) {
  const id = String(value ?? '').trim();
  const m = id.match(/:[0-9]+$/);
  return m ? m[0].slice(1) : id;
}

function jsTrimEnd(s) {
  return s.replace(/[\s\uFEFF]+$/u, '');
}

function jsTrim(s) {
  return s.replace(/^[\s\uFEFF]+|[\s\uFEFF]+$/gu, '');
}

function parseIntOrig(s) {
  const n = Number.parseInt(String(s ?? ''), 10);
  return Number.isFinite(n) ? n : 0;
}

function parseFloatOrig(s) {
  const n = Number.parseFloat(String(s ?? ''));
  return Number.isFinite(n) ? n : 0;
}

export function readUgcHeader(text) {
  const z = {
    id: '',
    genre: '',
    chartVersion: '',
    jacket: '',
    background: '',
    fieldBackground: '',
    wave: '',
    difficulty: 0,
    title: '',
    sort: '',
    artist: '',
    designer: '',
    weAttr: '',
    level: '1',
    releaseDate: 0,
    mainBpm: null,
    preview: [0, 0],
    relTag: '',
    constValue: 0,
  };

  const lines = String(text).replace(/\r\n/g, '\n').split('\n');
  for (const raw of lines) {
    const n = jsTrimEnd(raw);
    if (n.length === 0 || n[0] !== '@') continue;
    const parts = n.slice(1).split('\t');
    if (parts[0] === 'ENDHEAD') break;
    if (parts.length < 2) continue;
    switch (parts[0]) {
      case 'GENRE': z.genre = parts[1]; break;
      case 'CHARTVER': z.chartVersion = parts[1]; break;
      case 'DIFF': z.difficulty = parseIntOrig(parts[1]); break;
      case 'WEATTR':
        z.difficulty = 4;
        z.weAttr = parts[1].length > 0 ? parts[1].slice(0, 1) : '';
        break;
      case 'TITLE': z.title = parts[1]; break;
      case 'SORT': z.sort = parts[1]; break;
      case 'RLDATE': z.releaseDate = parseIntOrig(parts[1]); break;
      case 'ARTIST': z.artist = parts[1]; break;
      case 'DESIGN': z.designer = parts[1]; break;
      case 'LEVEL':
        if (parts[1] !== '' && parseIntOrig(parts[1]) > 0) z.level = parts[1];
        break;
      case 'CONST': z.constValue = parseFloatOrig(parts[1]); break;
      case 'MAINBPM': z.mainBpm = parseFloatOrig(parts[1]); break;
      case 'BGMPRV':
        if (parts.length >= 3) z.preview = [parseFloatOrig(parts[1]), parseFloatOrig(parts[2])];
        break;
      case 'SONGID': z.id = parts[1]; break;
      case 'BGM': z.wave = parts[1]; break;
      case 'JACKET': z.jacket = parts[1]; break;
      case 'BGIMG': z.background = parts[1]; break;
      case 'FLDIMG': z.fieldBackground = parts[1]; break;
      case 'RELTAG': z.relTag = parts.length >= 3 ? parts[2] : parts[1]; break;
    }
  }
  return z;
}

export function resolveCategory({ genre, hasAuthoredGenre, chartVersion, folderGenre }) {
  return hasAuthoredGenre && chartVersion ? genre : (folderGenre || genre);
}

export function chartVersionGroup(value) {
  return jsTrim(value ?? '') || 'HITOMIRI';
}

export function groupHeaders(charts, folderGenre) {
  const group = { folderGenre, genre: folderGenre, hasAuthoredGenre: false, chartVersion: '' };
  for (let diff = 0; diff < 6; diff++) {
    const header = charts.get(diff);
    if (!header) continue;
    const genre = jsTrim(header.genre);
    if (genre) {
      group.genre = genre;
      group.hasAuthoredGenre = true;
    }
    const version = jsTrim(header.chartVersion);
    if (version) group.chartVersion = version;
  }
  return { ...group, category: resolveCategory(group), versionGroup: chartVersionGroup(group.chartVersion) };
}

// Mirrors OriginalMusicScan.Scan over a physical /music/<category>/<songDir>/*.ugc tree.
export function scanUgcMusicRoot(musicRoot) {
  const fullRoot = path.resolve(musicRoot);
  if (!fs.existsSync(fullRoot) || !fs.statSync(fullRoot).isDirectory()) return [];

  const categories = fs
    .readdirSync(fullRoot, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name);

  const candidateFolders = [];
  for (const cat of categories) {
    const catPath = path.join(fullRoot, cat);
    const entries = fs.readdirSync(catPath, { withFileTypes: true });
    if (entries.some((e) => !e.isDirectory() && e.name === '.umgrignore')) continue;
    for (const e of entries) {
      if (e.isDirectory()) candidateFolders.push({ category: cat, dirName: e.name });
    }
  }

  const byId = new Map();
  const keys = [];

  for (const item of candidateFolders) {
    const relDir = `${item.category}/${item.dirName}`;
    const absDir = path.join(fullRoot, item.category, item.dirName);
    const files = fs.readdirSync(absDir, { withFileTypes: true });
    for (const f of files) {
      if (f.isDirectory()) continue;
      if (f.name.indexOf('.ugc') !== f.name.length - 4 || f.name.length < 4) continue;
      const text = fs.readFileSync(path.join(absDir, f.name), 'utf8');
      const header = readUgcHeader(text);
      let folder = byId.get(header.id);
      if (!folder) {
        folder = {
          id: header.id,
          normalizedId: normalizeMusicId(header.id),
          genre: '',
          dir: '',
          folderGenre: '',
          jacket: '',
          wave: '',
          charts: new Map(),
          fileNames: new Map(),
        };
        byId.set(header.id, folder);
        keys.push(header.id);
      }
      if (folder.dir.length === 0 || folder.dir === relDir) {
        folder.charts.set(header.difficulty, header);
        folder.fileNames.set(header.difficulty, f.name);
        folder.dir = relDir;
        folder.folderGenre = item.category;
      }
    }
  }

  const result = [];
  for (const id of keys) {
    const folder = byId.get(id);
    Object.assign(folder, groupHeaders(folder.charts, folder.folderGenre));
    for (let diff = 0; diff < 6; diff++) {
      const z = folder.charts.get(diff);
      if (!z) continue;
      if (z.jacket) folder.jacket = z.jacket;
      if (z.wave) folder.wave = z.wave;
    }
    result.push(folder);
  }
  result.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return result;
}
