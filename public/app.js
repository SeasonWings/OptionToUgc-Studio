// Dual-mode frontend bridge: uses Tauri 2 native IPC (window.__TAURI__) when running
// inside the desktop app, with automatic fallback to local HTTP server in plain browser.

const IS_TAURI = Boolean(window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.invoke);
const tauriInvoke = IS_TAURI ? window.__TAURI__.core.invoke : null;
const tauriListen = IS_TAURI && window.__TAURI__.event ? window.__TAURI__.event.listen : null;

const DIFF_LABELS = { 0: 'BAS', 1: 'ADV', 2: 'EXP', 3: 'MAS', 4: 'WE', 5: 'ULT' };

const state = {
  inputs: [''],
  extraCueRoots: [],
  groupBy: 'genre',
  songDirStyle: 'musicId',
  songs: [],
  selectedKeys: new Set(),
  filteredSongs: [],
  activeJobRunning: false,
  activeJobId: null,
  activeSse: null,
  lastMusicRoot: '',
  lastMediaOutRoot: '',
  drawerSong: null,
  drawerCharts: [],
  activeChartIdx: 0,
  coverDataUrls: new Map(),
};

const $ = (id) => document.getElementById(id);

function showToast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => el.classList.add('hidden'), 3400);
}

function sanitizeSegment(name, fallback = 'UNKNOWN') {
  const raw = String(name ?? '').trim();
  if (!raw) return fallback;
  let out = '';
  for (const ch of raw) {
    const code = ch.charCodeAt(0);
    if (code < 32 || '<>:"/\\|?*'.includes(ch)) out += '_';
    else out += ch;
  }
  out = out.trim().replace(/[. ]+$/, '');
  if (!out || out === '.' || out === '..' || /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i.test(out.split('.')[0])) {
    return fallback;
  }
  return out;
}

function songGroupFolder(song) {
  return state.groupBy === 'version'
    ? sanitizeSegment(song.version || 'UNKNOWN')
    : sanitizeSegment(song.genre || 'UNKNOWN');
}

function songDirName(song) {
  return state.songDirStyle === 'dataName'
    ? sanitizeSegment(song.dataName, `music${song.id}`)
    : `music${song.id}`;
}

function songRelativePath(song) {
  return `music/${songGroupFolder(song)}/${songDirName(song)}`;
}

async function httpJson(url, options = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

// ---------------------------------------------------------------------------
// Unified Backend Calls (Tauri IPC or HTTP fallback)
// ---------------------------------------------------------------------------
async function backendGetEnv() {
  if (IS_TAURI) return tauriInvoke('get_env');
  return httpJson('/api/env');
}

async function backendPickFolder(title, initialDir) {
  if (IS_TAURI) return tauriInvoke('pick_folder', { title, initialDir: initialDir || null });
  const res = await httpJson('/api/browse-folder', {
    method: 'POST',
    body: JSON.stringify({ title, initialDir }),
  });
  return res.path;
}

async function backendOpenFolder(targetPath) {
  if (IS_TAURI) return tauriInvoke('open_folder', { path: targetPath });
  return httpJson('/api/open-folder', {
    method: 'POST',
    body: JSON.stringify({ path: targetPath }),
  });
}

async function backendScanOption(inputs, extraCueRoots) {
  if (IS_TAURI) return tauriInvoke('scan_option', { inputs, extraCueRoots });
  return httpJson('/api/scan', {
    method: 'POST',
    body: JSON.stringify({ inputs, extraCueRoots }),
  });
}

async function backendPreviewUgc(songKey) {
  const params = {
    key: songKey,
    groupBy: state.groupBy,
    songDirStyle: state.songDirStyle,
    genrePolicy: $('genrePolicy').value,
    jacketFormat: $('jacketFormat').value,
    audioFormat: $('audioFormat').value,
  };
  if (IS_TAURI) return tauriInvoke('preview_ugc', params);
  const qs = new URLSearchParams({
    key: params.key,
    groupBy: params.groupBy,
    songDirStyle: params.songDirStyle,
    genrePolicy: params.genrePolicy,
    jacketPng: String(params.jacketFormat === 'png'),
  });
  return httpJson(`/api/ugc-preview?${qs.toString()}`);
}

async function loadCoverIntoImg(imgEl, songKey) {
  if (!IS_TAURI) {
    imgEl.src = `/api/jacket?key=${encodeURIComponent(songKey)}`;
    return;
  }
  if (state.coverDataUrls.has(songKey)) {
    const cached = state.coverDataUrls.get(songKey);
    if (cached) imgEl.src = cached;
    return;
  }
  try {
    const dataUrl = await tauriInvoke('get_jacket_data_url', { key: songKey });
    state.coverDataUrls.set(songKey, dataUrl || '');
    if (dataUrl && imgEl.dataset.songKey === songKey) {
      imgEl.src = dataUrl;
    }
  } catch {}
}

// Lazy-load visible cover thumbnails smoothly in Tauri mode.
const coverObserver = new IntersectionObserver(
  (entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      const img = entry.target;
      coverObserver.unobserve(img);
      const key = img.dataset.songKey;
      if (key) loadCoverIntoImg(img, key);
    }
  },
  { rootMargin: '120px' }
);

// ---------------------------------------------------------------------------
// Path List Editors
// ---------------------------------------------------------------------------
function renderPathList(container, arr, placeholder, allowEmpty) {
  container.innerHTML = '';
  arr.forEach((val, idx) => {
    const row = document.createElement('div');
    row.className = 'input-group';

    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'input';
    input.value = val;
    input.placeholder = placeholder;
    input.addEventListener('input', () => {
      arr[idx] = input.value;
    });

    const browseBtn = document.createElement('button');
    browseBtn.type = 'button';
    browseBtn.className = 'btn btn-secondary btn-xs';
    browseBtn.textContent = '浏览';
    browseBtn.addEventListener('click', async () => {
      try {
        const picked = await backendPickFolder('选择 Option 目录', input.value);
        if (picked) {
          arr[idx] = picked;
          input.value = picked;
        }
      } catch (err) {
        showToast(`打开目录选择器失败: ${err.message || err}`);
      }
    });

    row.append(input, browseBtn);
    if (allowEmpty || arr.length > 1) {
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'btn-icon';
      delBtn.textContent = '✕';
      delBtn.title = '移除';
      delBtn.addEventListener('click', () => {
        arr.splice(idx, 1);
        renderPathList(container, arr, placeholder, allowEmpty);
      });
      row.appendChild(delBtn);
    }
    container.appendChild(row);
  });
}

function updateOutputHints() {
  const outVal = $('outputRoot').value.trim();
  const groupLabel = state.groupBy === 'version' ? '版本' : '分类';
  const songLabel = state.songDirStyle === 'dataName' ? 'music0<id>' : 'music<id>';
  $('topFormula').textContent = `music / <${groupLabel}> / ${songLabel}`;

  const sampleSong = state.filteredSongs[0] || state.songs[0];
  const sampleGroup = sampleSong
    ? songGroupFolder(sampleSong)
    : state.groupBy === 'version'
      ? 'CHUNITHM LUMINOUS'
      : 'ORIGINAL';
  const sampleDir = sampleSong
    ? songDirName(sampleSong)
    : state.songDirStyle === 'dataName'
      ? 'music0242'
      : 'music242';
  const audioFormat = $('audioFormat').value;
  const jacketFormat = $('jacketFormat').value;
  const audioLabel = audioFormat === 'mp3' ? 'audio.mp3' : audioFormat === 'wav' ? 'audio.wav' : '(无音频)';
  const jacketExt = jacketFormat === 'png' ? 'png' : 'dds';

  $('treeGroupSample').textContent = `${sampleGroup}/`;
  $('treeSongSample').textContent = `${sampleDir}/`;
  $('treeFilesSample').textContent = `*.ugc · ${audioLabel} · jacket.${jacketExt}`;
  $('mp3BitrateWrap').style.opacity = audioFormat === 'mp3' ? '1' : '0.45';
  $('mp3Bitrate').disabled = audioFormat !== 'mp3';

  if (!outVal) {
    $('resolvedOutputHint').textContent = '实际写入目录：请指定输出根目录';
  } else {
    const clean = outVal.replace(/[\\/]+$/, '');
    const base = clean.split(/[\\/]/).pop() || '';
    const musicRoot = base.toLowerCase() === 'music' ? clean : `${clean}\\music`;
    $('resolvedOutputHint').textContent = `实际写入：${musicRoot}\\${sampleGroup}\\${sampleDir}\\`;
  }
}

// ---------------------------------------------------------------------------
// Scanning & Filtering
// ---------------------------------------------------------------------------
async function scanCatalog() {
  const inputs = state.inputs.map((s) => s.trim()).filter(Boolean);
  const extraCueRoots = state.extraCueRoots.map((s) => s.trim()).filter(Boolean);
  if (inputs.length === 0) {
    showToast('请先填写或浏览选择至少一个 Option 目录');
    return;
  }
  const btn = $('scanBtn');
  btn.disabled = true;
  btn.textContent = '正在扫描 Music.xml / ReleaseTag.xml...';
  try {
    const data = await backendScanOption(inputs, extraCueRoots);
    state.songs = data.songs || [];
    state.coverDataUrls.clear();
    state.selectedKeys = new Set(state.songs.filter((s) => !s.shadowedBy).map((s) => s.key));

    $('statTotal').textContent = String(data.totalSongs);
    $('statUnique').textContent = String(data.uniqueMusicIds);
    $('statAudio').textContent = String(data.audioReadyCount);

    populateSelect($('filterVersion'), data.versions || [], '全部版本');
    populateSelect($('filterGenre'), data.genres || [], '全部分类');
    populateSelect($('filterPack'), data.packs || [], '全部 Pack');

    applyFilters();
    updateOutputHints();
    showToast(`扫描完成：共 ${data.totalSongs} 首（${data.uniqueMusicIds} 个唯一 musicID）`);
  } catch (err) {
    showToast(`扫描失败：${err.message || err}`);
  } finally {
    btn.disabled = false;
    btn.textContent = '扫描 Option 曲库';
  }
}

function populateSelect(selectEl, items, defaultLabel) {
  const prev = selectEl.value;
  selectEl.innerHTML = '';
  const def = document.createElement('option');
  def.value = '';
  def.textContent = defaultLabel;
  selectEl.appendChild(def);
  for (const item of items) {
    const opt = document.createElement('option');
    opt.value = item;
    opt.textContent = item;
    selectEl.appendChild(opt);
  }
  if (items.includes(prev)) selectEl.value = prev;
}

function applyFilters() {
  const q = $('searchInput').value.trim().toLowerCase();
  const ver = $('filterVersion').value;
  const genre = $('filterGenre').value;
  const pack = $('filterPack').value;
  const audio = $('filterAudio').value;

  state.filteredSongs = state.songs.filter((s) => {
    if (ver && s.version !== ver) return false;
    if (genre && s.genre !== genre) return false;
    if (pack && s.pack !== pack) return false;
    if (audio === 'yes' && !s.hasAudio) return false;
    if (audio === 'no' && s.hasAudio) return false;
    if (q) {
      const hay = `${s.musicId} ${s.dataName} ${s.title} ${s.artist} ${s.genre} ${s.version} ${s.pack}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  renderTable();
  updateSelectionSummary();
  updateOutputHints();
}

function updateSelectionSummary() {
  const count = state.selectedKeys.size;
  $('statSelected').textContent = String(count);
  $('filteredCountLabel').textContent = `显示 ${state.filteredSongs.length} / ${state.songs.length} 首`;

  const convertBtn = $('convertBtn');
  if (!state.activeJobRunning) {
    convertBtn.disabled = count === 0;
    convertBtn.textContent = count > 0 ? `开始生成 UGC 曲包（已选 ${count} 首）` : '开始生成 UGC 曲包';
  }

  const allFilteredChecked =
    state.filteredSongs.length > 0 &&
    state.filteredSongs.every((s) => state.selectedKeys.has(s.key));
  $('masterCheck').checked = allFilteredChecked;
}

function renderTable() {
  const tbody = $('songTbody');
  if (state.filteredSongs.length === 0) {
    tbody.innerHTML = `
      <tr class="empty-row"><td colspan="8">
        <div class="empty-state">
          <div class="empty-icon">♪</div>
          <p>${state.songs.length === 0 ? '请先在左侧选择 Option 目录并点击「扫描 Option 曲库」' : '当前筛选条件下没有匹配的曲目'}</p>
        </div>
      </td></tr>`;
    return;
  }

  const frag = document.createDocumentFragment();
  for (const song of state.filteredSongs) {
    const tr = document.createElement('tr');
    if (song.shadowedBy) tr.className = 'shadowed';

    const tdCheck = document.createElement('td');
    tdCheck.className = 'col-check';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = state.selectedKeys.has(song.key);
    cb.addEventListener('click', (e) => e.stopPropagation());
    cb.addEventListener('change', () => {
      if (cb.checked) state.selectedKeys.add(song.key);
      else state.selectedKeys.delete(song.key);
      updateSelectionSummary();
    });
    tdCheck.appendChild(cb);

    const tdCover = document.createElement('td');
    tdCover.className = 'col-cover';
    if (song.hasJacket) {
      const img = document.createElement('img');
      img.className = 'cover-thumb';
      img.alt = song.title;
      img.dataset.songKey = song.key;
      if (IS_TAURI) {
        if (state.coverDataUrls.has(song.key)) {
          img.src = state.coverDataUrls.get(song.key);
        } else {
          coverObserver.observe(img);
        }
      } else {
        img.loading = 'lazy';
        img.src = `/api/jacket?key=${encodeURIComponent(song.key)}`;
      }
      tdCover.appendChild(img);
    } else {
      const ph = document.createElement('div');
      ph.className = 'cover-placeholder';
      ph.textContent = '♪';
      tdCover.appendChild(ph);
    }

    const tdId = document.createElement('td');
    tdId.className = 'col-id';
    const idPill = document.createElement('span');
    idPill.className = 'id-pill';
    idPill.textContent = song.musicId;
    tdId.appendChild(idPill);

    const tdTitle = document.createElement('td');
    const titleEl = document.createElement('div');
    titleEl.className = 'song-title';
    titleEl.textContent = song.title || song.dataName;
    const artistEl = document.createElement('div');
    artistEl.className = 'song-artist';
    artistEl.textContent = `${song.artist || 'Unknown'} · ${song.pack}/${song.dataName}`;
    tdTitle.append(titleEl, artistEl);

    const tdTags = document.createElement('td');
    const stack = document.createElement('div');
    stack.className = 'tag-stack';
    const gTag = document.createElement('span');
    gTag.className = 'tag';
    gTag.textContent = song.genre;
    const vTag = document.createElement('span');
    vTag.className = 'tag version';
    vTag.textContent = song.version;
    stack.append(gTag, vTag);
    if (song.shadowedBy) {
      const sTag = document.createElement('span');
      sTag.className = 'tag warn';
      sTag.textContent = `重复ID (被 ${song.shadowedBy} 覆盖)`;
      stack.appendChild(sTag);
    }
    tdTags.appendChild(stack);

    const tdDiffs = document.createElement('td');
    const dList = document.createElement('div');
    dList.className = 'diff-list';
    for (const c of [...song.charts].sort((a, b) => a.difficulty - b.difficulty)) {
      const pill = document.createElement('span');
      pill.className = `diff-pill diff-${c.difficulty}`;
      pill.textContent = `${DIFF_LABELS[c.difficulty] || c.difficulty} ${c.level || ''}`.trim();
      if (c.constant > 0) pill.title = `定数 ${c.constant.toFixed(1)} · ${c.designer || ''}`;
      dList.appendChild(pill);
    }
    tdDiffs.appendChild(dList);

    const tdPath = document.createElement('td');
    tdPath.className = 'path-cell';
    const dot = document.createElement('span');
    dot.className = `audio-dot ${song.hasAudio ? 'yes' : 'no'}`;
    dot.title = song.hasAudio ? '已匹配到 ACB/AWB 音频' : '未找到对应 cueFile 音频';
    const pathCode = document.createElement('code');
    pathCode.textContent = songRelativePath(song);
    tdPath.append(dot, pathCode);

    const tdAct = document.createElement('td');
    tdAct.className = 'col-act';
    const prevBtn = document.createElement('button');
    prevBtn.type = 'button';
    prevBtn.className = 'btn btn-xs btn-secondary';
    prevBtn.textContent = '预览';
    prevBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      openDrawer(song);
    });
    tdAct.appendChild(prevBtn);

    tr.append(tdCheck, tdCover, tdId, tdTitle, tdTags, tdDiffs, tdPath, tdAct);
    tr.addEventListener('click', () => openDrawer(song));
    frag.appendChild(tr);
  }
  tbody.innerHTML = '';
  tbody.appendChild(frag);
}

// ---------------------------------------------------------------------------
// Conversion Job (Tauri Events or SSE Fallback)
// ---------------------------------------------------------------------------
function appendLog(level, message, timeIso) {
  const box = $('logBox');
  const div = document.createElement('div');
  div.className = `log-line ${level || 'info'}`;
  const time = (timeIso || new Date().toISOString()).slice(11, 19);
  div.textContent = `[${time}] ${message}`;
  box.appendChild(div);
  box.scrollTop = box.scrollHeight;
}

function handleConvertProgress(p) {
  const pct = p.total > 0 ? Math.min(100, Math.round((p.index / p.total) * 100)) : 0;
  $('progressFill').style.width = `${pct}%`;
  $('jmProgress').textContent = `${p.index} / ${p.total}`;
  $('jmOk').textContent = String(p.converted ?? 0);
  $('jmSkipped').textContent = String(p.skipped ?? 0);
  $('jmFailed').textContent = String(p.failed ?? 0);
  if (p.verified !== null && p.verified !== undefined) $('jmVerified').textContent = String(p.verified);
  const mid = p.currentMusicId || p.currentSong?.musicId;
  const title = p.currentTitle || p.currentSong?.title;
  const dir = p.currentRelativeDir || p.currentSong?.relativeDir;
  if (mid) {
    $('jobSubtitle').textContent = `正在处理 [musicID=${mid}] ${title} → ${dir}`;
  }
}

function handleConvertDone(report) {
  state.activeJobRunning = false;
  state.activeJobId = null;
  state.lastMusicRoot = report.musicRoot || state.lastMusicRoot;

  $('progressFill').style.width = '100%';
  $('jmProgress').textContent = `${report.total} / ${report.total}`;
  $('jmOk').textContent = String(report.converted);
  $('jmVerified').textContent = String(report.verified);
  $('jmSkipped').textContent = String(report.skipped);
  $('jmFailed').textContent = String(report.failed);
  $('jmElapsed').textContent = `${(Number(report.elapsedMs) / 1000).toFixed(2)}s`;

  $('jobTitle').textContent = report.cancelled ? '转换已中止' : 'UGC 曲包生成完成';
  $('jobSubtitle').textContent = `输出目录：${report.musicRoot}`;
  $('cancelBtn').classList.add('hidden');
  $('openOutputBtn').classList.remove('hidden');
  $('closeJobBtn').classList.remove('hidden');

  const banner = $('parityBanner');
  banner.classList.remove('hidden', 'pass', 'fail');
  if (report.errors.length === 0 && report.verified === report.converted) {
    banner.classList.add('pass');
    banner.textContent = `✓ ${report.verified} / ${report.converted} 首曲目的 musicID、分类和版本校验通过。`;
  } else if (report.errors.length === 0) {
    banner.classList.add('pass');
    banner.textContent = `✓ 转换完成：共生成 ${report.converted} 首曲目`;
  } else {
    banner.classList.add('fail');
    banner.textContent = `✕ 发现 ${report.errors.length} 个错误，已通过校验 ${report.verified} / ${report.converted} 首，请查看下方日志。`;
  }
  updateSelectionSummary();
  showToast(report.cancelled ? '任务已中止' : `完成：生成 ${report.converted} 首 UGC`);
}

async function startConversion() {
  const outputRoot = $('outputRoot').value.trim();
  if (!outputRoot) {
    showToast('请先指定输出根目录');
    return;
  }
  const songKeys = state.songs
    .filter((s) => state.selectedKeys.has(s.key))
    .map((s) => s.key);
  if (songKeys.length === 0) {
    showToast('请先勾选至少一首曲目');
    return;
  }

  const request = {
    songKeys,
    outputRoot,
    groupBy: state.groupBy,
    songDirStyle: state.songDirStyle,
    genrePolicy: $('genrePolicy').value,
    jacketFormat: $('jacketFormat').value,
    audioFormat: $('audioFormat').value,
    mp3Bitrate: Number($('mp3Bitrate').value) || 320,
    criwareMode: $('criwareMode').value,
    hcaKey: $('hcaKey').value.trim(),
    exportZip: $('exportZip').checked,
    overwrite: $('overwrite').checked,
    verify: $('verifyParity').checked,
  };

  state.activeJobRunning = true;
  $('convertBtn').disabled = true;
  $('cancelBtn').classList.remove('hidden');
  $('jobPanel').classList.remove('hidden');
  $('openOutputBtn').classList.add('hidden');
  $('closeJobBtn').classList.add('hidden');
  $('parityBanner').classList.add('hidden');
  $('logBox').innerHTML = '';
  $('progressFill').style.width = '0%';
  $('jmElapsed').textContent = '—';
  $('jobTitle').textContent = '正在生成 UGC 曲包...';
  $('jobSubtitle').textContent = `共 ${songKeys.length} 首曲目`;

  try {
    if (IS_TAURI) {
      state.lastMusicRoot = await tauriInvoke('start_convert', { request });
    } else {
      const res = await httpJson('/api/convert', {
        method: 'POST',
        body: JSON.stringify({
          ...request,
          jacketPng: request.jacketFormat === 'png',
          skipAudio: request.audioFormat === 'skip',
        }),
      });
      state.activeJobId = res.jobId;
      state.lastMusicRoot = res.resolvedMusicRoot;
      subscribeSse(res.jobId);
    }
  } catch (err) {
    state.activeJobRunning = false;
    showToast(`启动转换失败：${err.message || err}`);
    $('cancelBtn').classList.add('hidden');
    updateSelectionSummary();
  }
}

function subscribeSse(jobId) {
  if (state.activeSse) state.activeSse.close();
  const sse = new EventSource(`/api/jobs/${jobId}/events`);
  state.activeSse = sse;
  sse.addEventListener('progress', (e) => handleConvertProgress(JSON.parse(e.data)));
  sse.addEventListener('log', (e) => {
    const entry = JSON.parse(e.data);
    appendLog(entry.level, entry.message, entry.time);
  });
  sse.addEventListener('done', (e) => {
    sse.close();
    state.activeSse = null;
    handleConvertDone(JSON.parse(e.data));
  });
  sse.addEventListener('error', (e) => {
    if (e.data) {
      const payload = JSON.parse(e.data);
      appendLog('error', payload.error);
      showToast(`转换出错：${payload.error}`);
    }
    sse.close();
    state.activeSse = null;
    state.activeJobRunning = false;
    $('cancelBtn').classList.add('hidden');
    $('closeJobBtn').classList.remove('hidden');
    updateSelectionSummary();
  });
}

// ---------------------------------------------------------------------------
// Tab 2: Standalone Batch Media Converter (曲绘转 PNG / WAV 转 MP3)
// ---------------------------------------------------------------------------
async function runStandaloneMediaConvert() {
  if (!IS_TAURI) {
    showToast('批量 WAV 转 MP3（LAME）与曲绘转 PNG 工具请在 Tauri 桌面端运行');
    return;
  }
  const inputDir = $('mediaInputDir').value.trim();
  if (!inputDir) {
    showToast('请先选择待转换目录');
    return;
  }
  const convertJacketsToPng = $('mediaDoPng').checked;
  const convertWavToMp3 = $('mediaDoMp3').checked;
  if (!convertJacketsToPng && !convertWavToMp3) {
    showToast('请至少勾选「曲绘转 PNG」或「WAV 转 MP3」之一');
    return;
  }

  const btn = $('runMediaBtn');
  btn.disabled = true;
  btn.textContent = '正在批量转换中...';
  $('mediaProgressWrap').classList.remove('hidden');
  $('openMediaOutBtn').classList.add('hidden');
  $('mediaProgressFill').style.width = '0%';
  $('mediaLogBox').innerHTML = '';

  try {
    const report = await tauriInvoke('run_batch_media', {
      request: {
        inputDir,
        outputDir: $('mediaOutputDir').value.trim(),
        convertJacketsToPng,
        convertWavToMp3,
        mp3Bitrate: Number($('mediaMp3Bitrate').value) || 320,
        recursive: $('mediaRecursive').checked,
        updateUgcHeaders: $('mediaUpdateUgc').checked,
        deleteSource: $('mediaDeleteSource').checked,
        overwrite: $('mediaOverwrite').checked,
      },
    });

    state.lastMediaOutRoot = report.outputRoot;
    $('mediaProgressFill').style.width = '100%';
    $('mediaCurrentFile').textContent = '全部完成';
    $('mediaPngCount').textContent = String(report.pngConverted);
    $('mediaMp3Count').textContent = String(report.mp3Converted);
    $('mediaUgcCount').textContent = String(report.ugcUpdated);
    $('mediaSkipCount').textContent = String(report.skipped);
    $('mediaFailCount').textContent = String(report.failed);
    $('mediaElapsed').textContent = `${(Number(report.elapsedMs) / 1000).toFixed(2)}s`;
    $('openMediaOutBtn').classList.remove('hidden');

    const box = $('mediaLogBox');
    for (const line of report.logs) {
      const div = document.createElement('div');
      div.className = `log-line ${line.startsWith('[OK]') ? 'ok' : line.startsWith('[FAIL]') ? 'error' : 'warn'}`;
      div.textContent = line;
      box.appendChild(div);
    }
    showToast(`批量转换完成：PNG ${report.pngConverted} 张，MP3 ${report.mp3Converted} 首`);
  } catch (err) {
    showToast(`批量转换失败：${err.message || err}`);
  } finally {
    btn.disabled = false;
    btn.textContent = '开始批量转换';
  }
}

// ---------------------------------------------------------------------------
// Song Detail Drawer
// ---------------------------------------------------------------------------
async function openDrawer(song) {
  state.drawerSong = song;
  $('drawerBackdrop').classList.remove('hidden');
  $('detailDrawer').classList.remove('hidden');
  $('detailDrawer').setAttribute('aria-hidden', 'false');

  $('drawerMusicId').textContent = `musicID: ${song.musicId}`;
  $('drawerTitle').textContent = song.title || song.dataName;
  $('drawerArtist').textContent = song.artist || '—';
  $('drawerGenre').textContent = song.genre;
  $('drawerVersion').textContent = song.version;
  $('drawerSource').textContent = `${song.pack}/${song.dataName}`;
  $('drawerOutPath').textContent = songRelativePath(song);
  $('drawerPreviewRange').textContent =
    song.previewStop > song.previewStart
      ? `${song.previewStart.toFixed(2)}s ~ ${song.previewStop.toFixed(2)}s`
      : '无 ACB 预览区间 (0.00s)';

  const cover = $('drawerCover');
  cover.dataset.songKey = song.key;
  if (song.hasJacket) {
    cover.style.visibility = 'visible';
    loadCoverIntoImg(cover, song.key);
  } else {
    cover.removeAttribute('src');
    cover.style.visibility = 'hidden';
  }

  const audioEl = $('drawerAudio');
  audioEl.pause();
  audioEl.removeAttribute('src');
  audioEl.load();
  $('loadAudioBtn').disabled = !song.hasAudio;
  $('jumpPreviewBtn').disabled = true;
  $('audioStatus').textContent = song.hasAudio
    ? '点击「加载音频」实时解码该曲 ACB/AWB'
    : '该曲目未匹配到 ACB/AWB 音频文件';

  await refreshDrawerPreview();
}

let previewGeneration = 0;
async function refreshDrawerPreview() {
  const song = state.drawerSong;
  if (!song || $('detailDrawer').classList.contains('hidden')) return;
  const generation = ++previewGeneration;
  $('drawerOutPath').textContent = songRelativePath(song);
  $('ugcTabs').innerHTML = '';
  $('ugcCode').textContent = '正在实时生成 UGC 预览...';

  try {
    const preview = await backendPreviewUgc(song.key);
    if (generation !== previewGeneration) return;
    state.drawerCharts = preview.charts || [];
    state.activeChartIdx = 0;
    renderUgcTabs();
  } catch (err) {
    if (generation !== previewGeneration) return;
    $('ugcCode').textContent = `生成预览失败：${err.message || err}`;
  }
}

function renderUgcTabs() {
  const tabs = $('ugcTabs');
  tabs.innerHTML = '';
  if (state.drawerCharts.length === 0) {
    $('ugcCode').textContent = '无可用谱面';
    return;
  }
  state.drawerCharts.forEach((c, idx) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `btn btn-xs ${idx === state.activeChartIdx ? 'btn-primary' : 'btn-ghost'}`;
    btn.textContent = `${DIFF_LABELS[c.difficulty] || c.difficulty} ${c.level} (${c.fileName})`;
    btn.addEventListener('click', () => {
      state.activeChartIdx = idx;
      renderUgcTabs();
    });
    tabs.appendChild(btn);
  });
  const active = state.drawerCharts[state.activeChartIdx];
  $('ugcCode').textContent =
    `${active.previewText}\n... (共 ${active.totalLines} 行，@SONGID=${active.songId}\n@GENRE=${active.genre || '—'}，@CHARTVER=${active.chartVersion || '—'}\nCategory=${active.category}，ChartVersion=${active.versionGroup}\n@BGM=${active.bgm || 'audio.wav'}，@JACKET=${active.jacket || ''})`;
}

function closeDrawer() {
  $('drawerBackdrop').classList.add('hidden');
  $('detailDrawer').classList.add('hidden');
  $('detailDrawer').setAttribute('aria-hidden', 'true');
  $('drawerAudio').pause();
}

// ---------------------------------------------------------------------------
// Init
// ---------------------------------------------------------------------------
async function init() {
  $('runtimeBadge').textContent = IS_TAURI ? 'Tauri 2 Native' : 'Web Local';

  const savedTheme = localStorage.getItem('optionToUgcTheme') || 'dark';
  document.documentElement.setAttribute('data-theme', savedTheme);
  $('themeToggle').addEventListener('click', () => {
    const next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', next);
    localStorage.setItem('optionToUgcTheme', next);
  });

  // Top nav tabs
  document.querySelectorAll('.nav-tab').forEach((tabBtn) => {
    tabBtn.addEventListener('click', () => {
      document.querySelectorAll('.nav-tab').forEach((b) => b.classList.remove('active'));
      tabBtn.classList.add('active');
      const target = tabBtn.dataset.tab;
      $('tabOption').classList.toggle('hidden', target !== 'option');
      $('tabMedia').classList.toggle('hidden', target !== 'media');
    });
  });

  // Tauri event listeners
  if (IS_TAURI && tauriListen) {
    await tauriListen('convert-progress', (ev) => handleConvertProgress(ev.payload));
    await tauriListen('convert-log', (ev) => appendLog(ev.payload.level, ev.payload.message));
    await tauriListen('convert-done', (ev) => handleConvertDone(ev.payload));
    await tauriListen('convert-error', (ev) => {
      state.activeJobRunning = false;
      appendLog('error', ev.payload.error || 'Unknown error');
      showToast(`转换出错：${ev.payload.error}`);
      $('cancelBtn').classList.add('hidden');
      $('closeJobBtn').classList.remove('hidden');
      updateSelectionSummary();
    });
    await tauriListen('media-progress', (ev) => {
      const p = ev.payload;
      const pct = p.total > 0 ? Math.min(100, Math.round((p.index / p.total) * 100)) : 0;
      $('mediaProgressFill').style.width = `${pct}%`;
      $('mediaCurrentFile').textContent = `${p.index}/${p.total} ${p.currentFile}`;
    });
  }

  // Group-by selector
  document.querySelectorAll('.seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.seg-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      state.groupBy = btn.dataset.groupby;
      renderTable();
      updateOutputHints();
      refreshDrawerPreview();
    });
  });

  $('genrePolicy').addEventListener('change', refreshDrawerPreview);
  $('songDirStyle').addEventListener('change', () => {
    state.songDirStyle = $('songDirStyle').value;
    renderTable();
    updateOutputHints();
    refreshDrawerPreview();
  });
  $('jacketFormat').addEventListener('change', updateOutputHints);
  $('audioFormat').addEventListener('change', updateOutputHints);
  $('outputRoot').addEventListener('input', updateOutputHints);

  $('browseOutputBtn').addEventListener('click', async () => {
    try {
      const picked = await backendPickFolder('选择 UGC 输出根目录', $('outputRoot').value);
      if (picked) {
        $('outputRoot').value = picked;
        updateOutputHints();
      }
    } catch (err) {
      showToast(`打开目录选择器失败: ${err.message || err}`);
    }
  });

  $('browseMediaInputBtn').addEventListener('click', async () => {
    const picked = await backendPickFolder('选择待转换媒体目录', $('mediaInputDir').value).catch(() => null);
    if (picked) $('mediaInputDir').value = picked;
  });
  $('browseMediaOutputBtn').addEventListener('click', async () => {
    const picked = await backendPickFolder('选择媒体输出目录', $('mediaOutputDir').value).catch(() => null);
    if (picked) $('mediaOutputDir').value = picked;
  });
  $('runMediaBtn').addEventListener('click', runStandaloneMediaConvert);
  $('openMediaOutBtn').addEventListener('click', () => {
    if (state.lastMediaOutRoot) backendOpenFolder(state.lastMediaOutRoot).catch((e) => showToast(e));
  });

  $('addInputBtn').addEventListener('click', () => {
    state.inputs.push('');
    renderPathList($('inputList'), state.inputs, '选择 Option 根目录 / Pack / 单曲目录', false);
  });
  $('addCueBtn').addEventListener('click', () => {
    state.extraCueRoots.push('');
    renderPathList($('cueList'), state.extraCueRoots, '额外的 cueFile / releaseTag 目录', true);
  });

  $('scanBtn').addEventListener('click', scanCatalog);
  $('convertBtn').addEventListener('click', startConversion);
  $('cancelBtn').addEventListener('click', async () => {
    if (IS_TAURI) await tauriInvoke('cancel_convert');
    else if (state.activeJobId) await httpJson(`/api/jobs/${state.activeJobId}/cancel`, { method: 'POST' });
    showToast('正在中止任务...');
  });
  $('openOutputBtn').addEventListener('click', () => {
    if (state.lastMusicRoot) backendOpenFolder(state.lastMusicRoot).catch((e) => showToast(e));
  });
  $('closeJobBtn').addEventListener('click', () => $('jobPanel').classList.add('hidden'));

  for (const id of ['searchInput', 'filterVersion', 'filterGenre', 'filterPack', 'filterAudio']) {
    $(id).addEventListener('input', applyFilters);
    $(id).addEventListener('change', applyFilters);
  }
  $('selectFilteredBtn').addEventListener('click', () => {
    for (const s of state.filteredSongs) state.selectedKeys.add(s.key);
    renderTable();
    updateSelectionSummary();
  });
  $('clearFilteredBtn').addEventListener('click', () => {
    for (const s of state.filteredSongs) state.selectedKeys.delete(s.key);
    renderTable();
    updateSelectionSummary();
  });
  $('masterCheck').addEventListener('change', (e) => {
    for (const s of state.filteredSongs) {
      if (e.target.checked) state.selectedKeys.add(s.key);
      else state.selectedKeys.delete(s.key);
    }
    renderTable();
    updateSelectionSummary();
  });

  $('closeDrawerBtn').addEventListener('click', closeDrawer);
  $('drawerBackdrop').addEventListener('click', closeDrawer);

  $('loadAudioBtn').addEventListener('click', async () => {
    const song = state.drawerSong;
    if (!song || !song.hasAudio) return;
    const audioEl = $('drawerAudio');
    $('audioStatus').textContent = '正在实时解码 HCA 音频...';
    try {
      if (IS_TAURI) {
        const dataUrl = await tauriInvoke('get_audio_data_url', {
          key: song.key,
          criwareMode: $('criwareMode').value,
          hcaKey: $('hcaKey').value.trim(),
        });
        audioEl.src = dataUrl;
      } else {
        const qs = new URLSearchParams({
          key: song.key,
          criwareMode: $('criwareMode').value,
          hcaKey: $('hcaKey').value.trim(),
        });
        audioEl.src = `/api/audio?${qs.toString()}`;
      }
      audioEl.oncanplay = () => {
        $('audioStatus').textContent = '解码完成，可直接播放';
        $('jumpPreviewBtn').disabled = !(song.previewStop > song.previewStart);
      };
      audioEl.onerror = () => {
        $('audioStatus').textContent = '音频解码失败（请检查 CRIWARE 密钥预设是否匹配）';
      };
      audioEl.play().catch(() => {});
    } catch (err) {
      $('audioStatus').textContent = `音频解码失败：${err.message || err}`;
    }
  });

  $('jumpPreviewBtn').addEventListener('click', () => {
    const song = state.drawerSong;
    if (song && song.previewStart >= 0) {
      $('drawerAudio').currentTime = song.previewStart;
      $('drawerAudio').play().catch(() => {});
    }
  });

  try {
    const env = await backendGetEnv();
    if (env.suggestedOptionDir) state.inputs = [env.suggestedOptionDir];
    if (env.suggestedOutputDir) $('outputRoot').value = env.suggestedOutputDir;
  } catch {}

  renderPathList($('inputList'), state.inputs, '选择 Option 根目录 / Pack / 单曲目录', false);
  renderPathList($('cueList'), state.extraCueRoots, '额外的 cueFile / releaseTag 目录', true);
  updateOutputHints();
}

init();
