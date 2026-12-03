import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { execFile, spawn } from 'node:child_process';
import { scanOptionCatalog } from './lib/option-catalog.mjs';
import { convertSongs, generateSongCharts, previewSongOutput, resolveMusicRoot } from './lib/converter.mjs';
import { ddsToPng } from './lib/dds-png.mjs';
import { decodeAcbToWav, resolveCriwareKey } from './lib/hca-decoder.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

// In-memory state for scanned catalog, decoded jacket cache, and conversion jobs.
let currentCatalog = {
  inputs: [],
  extraCueRoots: [],
  songs: [],
  songByKey: new Map(),
  packs: [],
  versions: [],
  genres: [],
  releaseTagCount: 0,
};
const jacketCache = new Map();
const jobs = new Map();

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 8 * 1024 * 1024) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text.trim() ? JSON.parse(text) : {});
      } catch (err) {
        reject(new Error(`Invalid JSON body: ${err.message}`));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function pickWindowsFolder(title, initialDir) {
  return new Promise((resolve, reject) => {
    if (process.platform !== 'win32') {
      reject(new Error('Native folder picker is only supported on Windows'));
      return;
    }
    const safeTitle = String(title || 'Select Folder').replace(/'/g, "''");
    const safeInit = initialDir && fs.existsSync(initialDir) ? String(initialDir).replace(/'/g, "''") : '';
    const script = [
      'Add-Type -AssemblyName System.Windows.Forms',
      '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
      '$dlg = New-Object System.Windows.Forms.FolderBrowserDialog',
      `$dlg.Description = '${safeTitle}'`,
      '$dlg.UseDescriptionForTitle = $true',
      safeInit ? `$dlg.SelectedPath = '${safeInit}'` : '',
      '$owner = New-Object System.Windows.Forms.Form',
      '$owner.TopMost = $true',
      '$owner.StartPosition = "Manual"',
      '$owner.Location = New-Object System.Drawing.Point(-32000, -32000)',
      '$owner.ShowInTaskbar = $false',
      '$owner.Show()',
      '$res = $dlg.ShowDialog($owner)',
      '$owner.Close()',
      'if ($res -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $dlg.SelectedPath }',
    ]
      .filter(Boolean)
      .join('; ');

    execFile(
      'powershell',
      ['-NoProfile', '-STA', '-Command', script],
      { encoding: 'utf8', windowsHide: true },
      (err, stdout) => {
        if (err) return reject(err);
        const picked = stdout.trim();
        resolve(picked || null);
      }
    );
  });
}

function serializeSongForUi(song) {
  return {
    key: song.key,
    pack: song.pack,
    dataName: song.dataName,
    id: song.id,
    musicId: song.musicId,
    title: song.title,
    sort: song.sort,
    artist: song.artist,
    genre: song.genre || 'UNKNOWN',
    version: song.releaseTag || song.releaseFallback || 'UNKNOWN',
    releaseTagId: song.releaseTagId,
    releaseDate: song.releaseDate,
    previewStart: song.previewStart,
    previewStop: song.previewStop,
    hasAudio: Boolean(song.audio),
    hasJacket: Boolean(song.jacketPath),
    jacketName: song.jacket,
    shadowedBy: song.shadowedBy,
    charts: song.charts.map((c) => ({
      fileName: c.fileName,
      ugcFileName: c.ugcFileName,
      difficulty: c.difficulty,
      officialDifficulty: c.officialDifficulty,
      level: c.displayLevel || c.level,
      constant: c.constant,
      designer: c.designer,
    })),
  };
}

function broadcastSse(job, eventName, data) {
  const payload = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const client of job.clients) {
    try {
      client.write(payload);
    } catch {}
  }
}

function serveStatic(req, res, pathname) {
  let rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  rel = path.normalize(rel);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  const filePath = path.join(PUBLIC_DIR, rel);
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    res.writeHead(404);
    res.end('Not Found');
    return;
  }
  const ext = path.extname(filePath).toLowerCase();
  const data = fs.readFileSync(filePath);
  res.writeHead(200, {
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    'Content-Length': data.length,
    'Cache-Control': 'no-cache',
  });
  res.end(data);
}

export function createServer() {
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      const pathname = url.pathname;

      if (req.method === 'GET' && pathname === '/api/env') {
        const parentOption = path.resolve(__dirname, '..', 'option');
        const suggestedOutput = path.resolve(__dirname, 'output');
        return sendJson(res, 200, {
          platform: process.platform,
          nodeVersion: process.version,
          suggestedOptionDir: fs.existsSync(parentOption) ? parentOption : '',
          suggestedOutputDir: suggestedOutput,
          criwareModes: ['SDHD', 'SDGS', 'SDHJ'],
        });
      }

      if (req.method === 'POST' && pathname === '/api/browse-folder') {
        const body = await readJsonBody(req);
        const picked = await pickWindowsFolder(body.title, body.initialDir);
        return sendJson(res, 200, { path: picked });
      }

      if (req.method === 'POST' && pathname === '/api/open-folder') {
        const body = await readJsonBody(req);
        const target = body.path ? path.resolve(body.path) : '';
        if (!target || !fs.existsSync(target)) {
          return sendJson(res, 404, { error: 'Directory does not exist' });
        }
        if (process.platform === 'win32') {
          spawn('explorer.exe', [target], { detached: true, stdio: 'ignore' }).unref();
        }
        return sendJson(res, 200, { ok: true });
      }

      if (req.method === 'POST' && pathname === '/api/scan') {
        const body = await readJsonBody(req);
        const inputs = (Array.isArray(body.inputs) ? body.inputs : [])
          .map((s) => String(s ?? '').trim())
          .filter(Boolean);
        const extraCueRoots = (Array.isArray(body.extraCueRoots) ? body.extraCueRoots : [])
          .map((s) => String(s ?? '').trim())
          .filter(Boolean);
        if (inputs.length === 0) {
          return sendJson(res, 400, { error: '请至少添加一个 Option 目录路径' });
        }
        const catalog = scanOptionCatalog(inputs, extraCueRoots);
        jacketCache.clear();
        currentCatalog = {
          inputs,
          extraCueRoots,
          ...catalog,
          songByKey: new Map(catalog.songs.map((s) => [s.key, s])),
        };
        return sendJson(res, 200, {
          totalSongs: catalog.songs.length,
          uniqueMusicIds: new Set(catalog.songs.map((s) => s.musicId)).size,
          audioReadyCount: catalog.songs.filter((s) => Boolean(s.audio)).length,
          packs: catalog.packs,
          versions: catalog.versions,
          genres: catalog.genres,
          releaseTagCount: catalog.releaseTagCount,
          songs: catalog.songs.map(serializeSongForUi),
        });
      }

      if (req.method === 'GET' && pathname === '/api/jacket') {
        const key = url.searchParams.get('key') || '';
        const song = currentCatalog.songByKey.get(key);
        if (!song || !song.jacketPath || !fs.existsSync(song.jacketPath)) {
          res.writeHead(404);
          res.end();
          return;
        }
        let cached = jacketCache.get(key);
        if (!cached) {
          const raw = fs.readFileSync(song.jacketPath);
          if (song.jacketPath.toLowerCase().endsWith('.dds')) {
            const png = ddsToPng(raw);
            if (!png) {
              res.writeHead(415);
              res.end();
              return;
            }
            cached = { mime: 'image/png', data: png };
          } else {
            const ext = path.extname(song.jacketPath).toLowerCase();
            const mime = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : 'image/png';
            cached = { mime, data: raw };
          }
          if (jacketCache.size > 300) {
            const firstKey = jacketCache.keys().next().value;
            jacketCache.delete(firstKey);
          }
          jacketCache.set(key, cached);
        }
        res.writeHead(200, {
          'Content-Type': cached.mime,
          'Content-Length': cached.data.length,
          'Cache-Control': 'public, max-age=3600',
        });
        res.end(cached.data);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/audio') {
        const key = url.searchParams.get('key') || '';
        const criwareMode = url.searchParams.get('criwareMode') || 'SDHD';
        const hcaKey = url.searchParams.get('hcaKey') || '';
        const song = currentCatalog.songByKey.get(key);
        if (!song || !song.audio) {
          return sendJson(res, 404, { error: '该曲目未找到对应的 ACB/AWB 音频文件' });
        }
        const { key: resolvedKey } = resolveCriwareKey(criwareMode, hcaKey);
        const wav = decodeAcbToWav(song.audio.acb, resolvedKey);
        res.writeHead(200, {
          'Content-Type': 'audio/wav',
          'Content-Length': wav.length,
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'no-store',
        });
        res.end(wav);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/ugc-preview') {
        const key = url.searchParams.get('key') || '';
        const groupBy = url.searchParams.get('groupBy') === 'version' ? 'version' : 'genre';
        const songDirStyle = url.searchParams.get('songDirStyle') === 'dataName' ? 'dataName' : 'musicId';
        const genrePolicy = url.searchParams.get('genrePolicy');
        const syncGenreHeader = url.searchParams.get('syncGenreHeader') === 'true';
        const jacketPng = url.searchParams.get('jacketPng') === 'true';
        const song = currentCatalog.songByKey.get(key);
        if (!song) return sendJson(res, 404, { error: 'Song not found in current scan' });

        const pathPreview = previewSongOutput(song, { groupBy, songDirStyle });
        const generated = generateSongCharts(song, {
          groupBy,
          genrePolicy,
          syncGenreHeader,
          jacketPng,
        });

        return sendJson(res, 200, {
          musicId: song.musicId,
          relativeDir: pathPreview.relativeDir,
          targetJacketName: generated.targetJacketName,
          charts: generated.charts.map((c) => ({
            fileName: c.fileName,
            difficulty: c.difficulty,
            level: c.level,
            songId: c.header.id,
            genre: c.header.genre,
            chartVersion: c.header.chartVersion,
            category: generated.category,
            versionGroup: generated.versionGroup,
            bgm: c.header.wave,
            jacket: c.header.jacket,
            previewText: c.text.split('\n').slice(0, 80).join('\n'),
            totalLines: c.text.split('\n').length,
          })),
        });
      }

      if (req.method === 'POST' && pathname === '/api/convert') {
        const body = await readJsonBody(req);
        const selectedKeys = Array.isArray(body.songKeys) ? body.songKeys : null;
        const outputRoot = String(body.outputRoot ?? '').trim();
        if (!outputRoot) return sendJson(res, 400, { error: '请先指定输出目录' });

        let selectedSongs;
        if (selectedKeys && selectedKeys.length > 0) {
          selectedSongs = selectedKeys
            .map((k) => currentCatalog.songByKey.get(k))
            .filter(Boolean);
        } else {
          selectedSongs = currentCatalog.songs.filter((s) => !s.shadowedBy);
        }

        if (selectedSongs.length === 0) {
          return sendJson(res, 400, { error: '未选择任何可转换曲目，请先扫描并勾选曲目' });
        }

        const jobId = crypto.randomBytes(8).toString('hex');
        const groupBy = body.groupBy === 'version' ? 'version' : 'genre';
        const job = {
          id: jobId,
          status: 'running',
          cancelled: false,
          progress: { index: 0, total: selectedSongs.length, converted: 0, failed: 0, skipped: 0 },
          logs: [],
          report: null,
          error: null,
          clients: new Set(),
        };
        jobs.set(jobId, job);

        const convOptions = {
          outputRoot,
          groupBy,
          songDirStyle: body.songDirStyle === 'dataName' ? 'dataName' : 'musicId',
          genrePolicy: body.genrePolicy,
          syncGenreHeader: body.syncGenreHeader,
          criwareMode: body.criwareMode || 'SDHD',
          hcaKey: body.hcaKey || '',
          skipAudio: Boolean(body.skipAudio),
          jacketPng: Boolean(body.jacketPng),
          exportZip: Boolean(body.exportZip),
          overwrite: body.overwrite !== false,
          verify: body.verify !== false,
        };

        // Run conversion asynchronously while streaming progress over SSE.
        convertSongs(selectedSongs, convOptions, {
          isCancelled: () => job.cancelled,
          onProgress: (prog) => {
            job.progress = prog;
            broadcastSse(job, 'progress', prog);
          },
          onLog: (level, message) => {
            const entry = { time: new Date().toISOString(), level, message };
            job.logs.push(entry);
            if (job.logs.length > 2000) job.logs.shift();
            broadcastSse(job, 'log', entry);
          },
        })
          .then((report) => {
            job.status = report.cancelled ? 'cancelled' : 'done';
            job.report = report;
            broadcastSse(job, 'done', report);
            for (const c of job.clients) c.end();
            job.clients.clear();
          })
          .catch((err) => {
            job.status = 'error';
            job.error = err.message;
            broadcastSse(job, 'error', { error: err.message });
            for (const c of job.clients) c.end();
            job.clients.clear();
          });

        return sendJson(res, 200, {
          jobId,
          total: selectedSongs.length,
          resolvedMusicRoot: resolveMusicRoot(outputRoot),
        });
      }

      const sseMatch = pathname.match(/^\/api\/jobs\/([a-f0-9]+)\/events$/);
      if (req.method === 'GET' && sseMatch) {
        const job = jobs.get(sseMatch[1]);
        if (!job) return sendJson(res, 404, { error: 'Job not found' });
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        res.write(`event: progress\ndata: ${JSON.stringify(job.progress)}\n\n`);
        for (const entry of job.logs.slice(-100)) {
          res.write(`event: log\ndata: ${JSON.stringify(entry)}\n\n`);
        }
        if (job.status === 'done' || job.status === 'cancelled') {
          res.write(`event: done\ndata: ${JSON.stringify(job.report)}\n\n`);
          res.end();
          return;
        }
        if (job.status === 'error') {
          res.write(`event: error\ndata: ${JSON.stringify({ error: job.error })}\n\n`);
          res.end();
          return;
        }
        job.clients.add(res);
        req.on('close', () => job.clients.delete(res));
        return;
      }

      const cancelMatch = pathname.match(/^\/api\/jobs\/([a-f0-9]+)\/cancel$/);
      if (req.method === 'POST' && cancelMatch) {
        const job = jobs.get(cancelMatch[1]);
        if (!job) return sendJson(res, 404, { error: 'Job not found' });
        job.cancelled = true;
        return sendJson(res, 200, { ok: true });
      }

      const statusMatch = pathname.match(/^\/api\/jobs\/([a-f0-9]+)$/);
      if (req.method === 'GET' && statusMatch) {
        const job = jobs.get(statusMatch[1]);
        if (!job) return sendJson(res, 404, { error: 'Job not found' });
        return sendJson(res, 200, {
          id: job.id,
          status: job.status,
          progress: job.progress,
          report: job.report,
          error: job.error,
        });
      }

      if (req.method === 'GET') {
        return serveStatic(req, res, pathname);
      }

      sendJson(res, 404, { error: 'Not Found' });
    } catch (err) {
      sendJson(res, 500, { error: err.message || String(err) });
    }
  });
}

// Start server when run directly as CLI entry point.
const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  const args = process.argv.slice(2);
  let port = 4178;
  const portIdx = args.indexOf('--port');
  if (portIdx >= 0 && args[portIdx + 1]) {
    port = Number.parseInt(args[portIdx + 1], 10) || 4178;
  }
  const openBrowser = args.includes('--open');

  const server = createServer();
  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE' && port !== 0) {
      console.log(`Port ${port} is busy, switching to an available port...`);
      server.listen(0, '127.0.0.1');
    } else {
      console.error(err);
      process.exit(1);
    }
  });

  server.listen(port, '127.0.0.1', () => {
    const addr = server.address();
    const url = `http://127.0.0.1:${addr.port}`;
    console.log(`\n  OptionToUgc Web Studio running at: ${url}`);
    console.log('  Press Ctrl+C to stop.\n');
    if (openBrowser && process.platform === 'win32') {
      spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref();
    }
  });
}
