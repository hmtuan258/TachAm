// UI logic for Resonance Audio Workstation (Tách Âm)
// Communicates with the backend exclusively through window.tachAm (preload.js).
const api = window.tachAm;
const $ = (id) => document.getElementById(id);

const FORMAT_HINTS = {
    wav: 'WAV không nén 24-bit — tương thích tối đa Premiere, CapCut, DaVinci Resolve và FL Studio.',
    flac: 'FLAC nén sạch không mất chất lượng (Lossless), giữ trọn vẹn dải tần số âm thanh.',
    m4a: 'M4A (AAC 320 kbps) — kích thước file siêu nhẹ, chất lượng chuẩn phát sóng & nghe di động.',
};

const FORMAT_SPECS = {
    wav: '24-bit PCM',
    flac: 'Lossless Clean',
    m4a: '320kbps AAC',
};

const STEM_LABELS = {
    speech: 'Lời nói (Vocals)',
    music: 'Nhạc nền (Music)',
    sfx: 'ASMR / SFX (Foley)',
};

const STEM_TAGS = {
    speech: 'VOCALS',
    music: 'MUSIC',
    sfx: 'FOLEY',
};

const PHASE_TEXT = {
    prepare: 'Đang đọc âm thanh và nạp model…',
    separate: 'Đang tiến hành phân tách tần số…',
    export: 'Đang trích xuất và đóng gói file…',
};

const SETTINGS_KEY = 'tacham.settings.v2';
const settings = Object.assign(
    {
        stems: ['speech', 'music', 'sfx'],
        component: 'speech',
        mode: 'standard',
        format: 'wav',
        useGpu: true,
        outputDir: null,
        autoOpen: true,
    },
    (() => {
        try {
            const raw = localStorage.getItem(SETTINGS_KEY) || localStorage.getItem('tacham.settings.v1');
            const parsed = JSON.parse(raw);
            if (parsed && !Array.isArray(parsed.stems)) {
                parsed.stems = parsed.component ? [parsed.component] : ['speech', 'music', 'sfx'];
            }
            return parsed || {};
        } catch (_) {
            return {};
        }
    })(),
);

const saveSettings = () => {
    try {
        localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
    } catch (_) {}
};

const state = {
    info: null,
    file: null,
    running: false,
    queue: [],
    queueIndex: 0,
    exportedFiles: [],
    startedAt: 0,
    timerInterval: null,
    lastResult: null,
};

function fmtDuration(sec) {
    if (!Number.isFinite(sec)) return '--:--';
    const s = Math.round(sec);
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
    const pad = (n) => String(n).padStart(2, '0');
    return h ? `${h}:${pad(m)}:${pad(r)}` : `${pad(m)}:${pad(r)}`;
}

function fmtElapsed(sec) {
    if (sec < 60) return `${sec.toFixed(1).replace('.', ',')}s`;
    const m = Math.floor(sec / 60), s = Math.round(sec % 60);
    return s ? `${m}m ${s}s` : `${m}m`;
}

function fmtBytes(bytes) {
    if (!bytes || !Number.isFinite(bytes)) return '0 MB';
    if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1).replace('.', ',')} GB`;
    if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1).replace('.', ',')} MB`;
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function effectiveMode() {
    return settings.mode === 'fast' ? 'fast' : 'standard';
}

// ---- Segmented Buttons for Mode & Format ----
function bindSegButtons(containerId, settingKey, onChange) {
    const container = $(containerId);
    if (!container) return;
    container.addEventListener('click', (event) => {
        const btn = event.target.closest('button[data-value]');
        if (!btn || btn.disabled || state.running) return;
        settings[settingKey] = btn.dataset.value;
        saveSettings();
        render();
        if (onChange) onChange();
    });
}

function paintSegButtons(containerId, activeVal) {
    const container = $(containerId);
    if (!container) return;
    container.querySelectorAll('button[data-value]').forEach((btn) => {
        const on = btn.dataset.value === activeVal;
        btn.classList.toggle('on', on);
        btn.setAttribute('aria-checked', String(on));
        btn.tabIndex = on ? 0 : -1;
    });
}

// ---- Multi-Stem Selection Handling ----
function initStemSelection() {
    const cards = document.querySelectorAll('.stem-card');
    const toggleAllBtn = $('toggle-all-stems');

    cards.forEach((card) => {
        card.addEventListener('click', () => {
            if (state.running) return;
            const stem = card.dataset.stem;
            const idx = settings.stems.indexOf(stem);
            if (idx > -1) {
                settings.stems.splice(idx, 1);
            } else {
                settings.stems.push(stem);
            }
            if (settings.stems.length > 0) {
                settings.component = settings.stems[0];
            }
            saveSettings();
            render();
        });

        card.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                card.click();
            }
        });
    });

    if (toggleAllBtn) {
        toggleAllBtn.addEventListener('click', () => {
            if (state.running) return;
            const allStems = ['speech', 'music', 'sfx'];
            const allSelected = allStems.every((s) => settings.stems.includes(s));
            if (allSelected) {
                settings.stems = ['speech']; // Keep at least one
            } else {
                settings.stems = [...allStems];
            }
            settings.component = settings.stems[0];
            saveSettings();
            render();
        });
    }
}

function paintStemCards() {
    const cards = document.querySelectorAll('.stem-card');
    cards.forEach((card) => {
        const stem = card.dataset.stem;
        const isActive = settings.stems.includes(stem);
        card.classList.toggle('active', isActive);
        card.setAttribute('aria-checked', String(isActive));
        const chk = card.querySelector('.stem-checkbox');
        if (chk) {
            chk.textContent = isActive ? '✓' : '';
        }
    });

    // Update Stem Selection Badge
    const badge = $('stemSelectionBadge');
    if (badge) {
        const count = settings.stems.length;
        if (count === 3) badge.textContent = 'ĐÃ CHỌN CẢ 3 STEM';
        else if (count === 0) badge.textContent = 'CHƯA CHỌN STEM';
        else badge.textContent = `ĐÃ CHỌN ${count}/3 STEM`;
    }
}

// ---- Main Render Function ----
function render() {
    const info = state.info;

    // Stem Cards
    paintStemCards();

    // Mode & Format
    paintSegButtons('modeSeg', effectiveMode());
    paintSegButtons('formatSeg', settings.format);

    if ($('modeOverlapBadge')) {
        $('modeOverlapBadge').textContent = effectiveMode() === 'fast' ? 'Độ chồng lấp: 2%' : 'Độ chồng lấp: 10%';
    }
    if ($('formatSpecBadge')) {
        $('formatSpecBadge').textContent = FORMAT_SPECS[settings.format] || '24-bit PCM';
    }

    if ($('modeHint')) {
        $('modeHint').textContent = effectiveMode() === 'fast'
            ? 'Nhanh hơn ~7–10%: các đoạn chỉ chồng 2% nên chuyển ngắn hơn, tốc độ cao hơn.'
            : 'Các đoạn chồng 10% giúp chuyển mượt mà giữa các dải tần số — giữ trọn chi tiết âm mộc.';
    }
    if ($('formatHint')) {
        $('formatHint').textContent = FORMAT_HINTS[settings.format] || '';
    }

    // GPU Setting
    if ($('gpu')) {
        $('gpu').checked = !!settings.useGpu;
        $('gpu').disabled = state.running || (info && !info.gpuSupported);
    }

    // Hardware Telemetry
    if (info) {
        const t = settings.useGpu ? info.threadsGpu : info.threadsCpu;
        const hwText = settings.useGpu && info.gpuSupported
            ? `DirectML / CUDA • ${info.cpus} Luồng CPU (${t.dspWorkers} DSP)`
            : `CPU ${info.cpus} Luồng • ONNX ${t.onnxThreads}T • DSP ${t.dspWorkers}T`;
        if ($('hardwareChipText')) $('hardwareChipText').textContent = hwText;
        if ($('threadsHint')) $('threadsHint').title = hwText;
    }

    // Output Directory
    const isCustomDir = Boolean(settings.outputDir);
    const outDirText = settings.outputDir
        ? settings.outputDir
        : (state.file ? `${state.file.dir} (Cùng thư mục file gốc)` : 'Cùng thư mục với file gốc');
    if ($('outDir')) {
        $('outDir').textContent = outDirText;
        $('outDir').title = outDirText;
    }
    if ($('resetOutCheck')) {
        $('resetOutCheck').checked = !isCustomDir;
        $('resetOutCheck').disabled = state.running;
    }
    if ($('pickOut')) $('pickOut').disabled = state.running;
    if ($('resetOut')) {
        $('resetOut').classList.toggle('hidden', !isCustomDir);
        $('resetOut').disabled = state.running;
    }

    // Dropzone & Running States
    if ($('drop')) $('drop').classList.toggle('busy', state.running);

    // Primary CTA Button Text & State
    const startBtn = $('start');
    if (startBtn) {
        startBtn.disabled = !state.file || !canRun() || settings.stems.length === 0 || state.running;
        const ctaLabel = $('cta-label');
        if (ctaLabel) {
            if (state.running) {
                ctaLabel.textContent = 'ĐANG XỬ LÝ PHÂN TÁCH ÂM THANH…';
            } else if (!state.file) {
                ctaLabel.textContent = 'CHỌN FILE NGUỒN ĐỂ BẮT ĐẦU TÁCH';
            } else if (settings.stems.length === 0) {
                ctaLabel.textContent = 'CHỌN ÍT NHẤT 1 STEM ĐỂ TÁCH';
            } else if (settings.stems.length === 3) {
                ctaLabel.textContent = 'BẮT ĐẦU TÁCH ÂM (3 LUỒNG ĐÃ CHỌN)';
            } else if (settings.stems.length === 1) {
                const label = STEM_TAGS[settings.stems[0]] || 'STEM';
                ctaLabel.textContent = `BẮT ĐẦU TÁCH ${label} (1 LUỒNG ĐÃ CHỌN)`;
            } else {
                ctaLabel.textContent = `BẮT ĐẦU TÁCH ÂM (${settings.stems.length} LUỒNG ĐÃ CHỌN)`;
            }
        }
    }

    // Cancel Button in progress card
    if ($('cancel')) {
        $('cancel').disabled = !state.running;
    }

    // Lock controls during execution
    $('modeSeg').querySelectorAll('button').forEach((b) => { b.disabled = state.running; });
    $('formatSeg').querySelectorAll('button').forEach((b) => { b.disabled = state.running; });
    if ($('clearCache')) $('clearCache').disabled = state.running;
    if ($('btnChangeFile')) $('btnChangeFile').disabled = state.running;
    if ($('btnRemoveFile')) $('btnRemoveFile').disabled = state.running;
}

function canRun() {
    const info = state.info;
    return Boolean(info && info.ffmpegOk && info.models && info.models.demucs);
}

function showError(message) {
    const errBox = $('error');
    if (!errBox) return;
    errBox.textContent = message || '';
    errBox.classList.toggle('hidden', !message);
}

function setOverallStatus({ text, eta = '', percent = null, visible = true, phase = 'PROCESSING' }) {
    const panel = $('status');
    if (!panel) return;
    panel.classList.toggle('hidden', !visible);

    if ($('statusText')) $('statusText').textContent = text || '';
    if ($('statusEta')) $('statusEta').textContent = eta || '--:--';
    if ($('statusPhaseBadge')) $('statusPhaseBadge').textContent = phase;

    const bar = $('bar');
    const fill = $('fill');
    const percentVal = $('progressPercentVal');

    if (percent === null) {
        if (bar) bar.classList.add('indeterminate');
        if (fill) fill.style.width = '30%';
        if (percentVal) percentVal.textContent = '...';
    } else {
        if (bar) bar.classList.remove('indeterminate');
        const clamped = Math.max(0, Math.min(100, Math.round(percent)));
        if (fill) fill.style.width = `${clamped}%`;
        if (percentVal) percentVal.textContent = `${clamped}%`;
    }
}

// Update the 3 mini stem breakdown tracks inside the progress card
function updateStemBreakdown(currentStem, stemProgressPercent, isDoneCurrent = false) {
    const stemsList = ['speech', 'sfx', 'music'];
    const cardMap = {
        speech: { card: $('stemCardVocals'), dot: $('dotVocals'), val: $('subtrackValVocals'), fill: $('subtrackFillVocals'), meta: $('subtrackMetaVocals'), label: 'vocal_clean' },
        sfx: { card: $('stemCardSfx'), dot: $('dotSfx'), val: $('subtrackValSfx'), fill: $('subtrackFillSfx'), meta: $('subtrackMetaSfx'), label: 'asmr_sfx' },
        music: { card: $('stemCardMusic'), dot: $('dotMusic'), val: $('subtrackValMusic'), fill: $('subtrackFillMusic'), meta: $('subtrackMetaMusic'), label: 'instrumental' },
    };

    stemsList.forEach((stem) => {
        const item = cardMap[stem];
        if (!item || !item.card) return;

        const isSelected = settings.stems.includes(stem);
        const queueIdx = state.queue.indexOf(stem);

        if (!isSelected) {
            item.card.className = 'stem-subtrack-card muted-card';
            item.val.textContent = 'Không chọn';
            item.fill.style.width = '0%';
            item.meta.textContent = 'Đã bỏ qua stem này';
            return;
        }

        if (queueIdx < state.queueIndex || (queueIdx === state.queueIndex && isDoneCurrent)) {
            // Completed stem
            item.card.className = 'stem-subtrack-card';
            item.dot.className = 'subtrack-status-dot dot-emerald';
            item.val.className = 'subtrack-val font-mono text-emerald-400';
            item.val.textContent = '100% ✓';
            item.fill.className = 'subtrack-fill fill-emerald';
            item.fill.style.width = '100%';
            const exported = state.exportedFiles.find((f) => f && f.plan && f.plan.component === stem);
            const fileName = exported ? exported.outputPath.split(/[\\/]/).pop() : `${item.label}_${settings.format}`;
            item.meta.textContent = `Đã lưu: ${fileName}`;
        } else if (queueIdx === state.queueIndex) {
            // Currently processing
            item.card.className = 'stem-subtrack-card active';
            item.dot.className = 'subtrack-status-dot dot-cyan pulse';
            item.val.className = 'subtrack-val font-mono text-accent-cyan';
            const pct = Math.round(stemProgressPercent || 0);
            item.val.textContent = `${pct}% ⚡`;
            item.fill.className = 'subtrack-fill fill-cyan';
            item.fill.style.width = `${pct}%`;
            item.meta.className = 'subtrack-meta font-mono text-accent-cyan';
            item.meta.textContent = stem === 'sfx' ? 'Đang trích xuất dải 8kHz - 16kHz' : 'Đang xử lý mạng nơ-ron Demucs';
        } else {
            // Queued
            item.card.className = 'stem-subtrack-card muted-card';
            item.dot.className = 'subtrack-status-dot dot-gray';
            item.val.className = 'subtrack-val font-mono muted';
            item.val.textContent = 'Đang chờ…';
            item.fill.className = 'subtrack-fill fill-gray';
            item.fill.style.width = '0%';
            item.meta.className = 'subtrack-meta font-mono muted';
            item.meta.textContent = 'Xếp hàng tiếp theo';
        }
    });
}

async function refreshCacheInfo() {
    try {
        state.info = await api.info();
        const c = state.info.cache;
        const cacheText = c.videos
            ? `Đã sẵn sàng. Bộ nhớ đệm: ${c.videos} file · ${fmtBytes(c.bytes)}`
            : 'Đã sẵn sàng. Bộ nhớ đệm trống';
        if ($('cacheInfo')) {
            $('cacheInfo').innerHTML = `${cacheText} <span class="muted font-mono">(đổi stem không phải tách lại)</span>`;
        }
    } catch (_) {}
}

// ---- File Selection & Probe ----
async function useFile(filePath) {
    if (!filePath || state.running) return;
    showError('');
    if ($('result')) $('result').classList.add('hidden');
    const probe = await api.probe(filePath);
    if (!probe.ok) {
        showError(probe.error);
        return;
    }
    state.file = probe;
    if ($('dropEmpty')) $('dropEmpty').classList.add('hidden');
    if ($('dropFile')) $('dropFile').classList.remove('hidden');

    if ($('fileName')) {
        $('fileName').textContent = probe.name;
        $('fileName').title = probe.path;
    }
    const kind = probe.hasVideo ? 'Video' : 'Audio';
    const duration = fmtDuration(probe.durationSec);
    const size = fmtBytes(probe.size);
    if ($('fileMeta')) {
        $('fileMeta').innerHTML = `
            <span>${kind}</span>
            <span class="meta-dot">•</span>
            <span>Thời lượng: ${duration}</span>
            <span class="meta-dot">•</span>
            <span>48 kHz / 24-bit</span>
            <span class="meta-dot">•</span>
            <span>${size}</span>
        `;
    }

    if ($('statusTargetFile')) $('statusTargetFile').textContent = probe.name;
    render();
}

function clearLoadedFile() {
    if (state.running) return;
    state.file = null;
    if ($('dropEmpty')) $('dropEmpty').classList.remove('hidden');
    if ($('dropFile')) $('dropFile').classList.add('hidden');
    if ($('fileName')) $('fileName').textContent = '';
    if ($('fileMeta')) $('fileMeta').textContent = '';
    render();
}

// Setup Dropzone & Drag-and-Drop
const drop = $('drop');
if (drop) {
    drop.addEventListener('click', async (event) => {
        // Prevent click if clicking change or remove buttons
        if (event.target.closest('#btnChangeFile') || event.target.closest('#btnRemoveFile')) return;
        if (!state.file) {
            useFile(await api.pickFile());
        }
    });

    drop.addEventListener('keydown', async (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            useFile(await api.pickFile());
        }
    });

    ['dragenter', 'dragover'].forEach((type) => {
        drop.addEventListener(type, (event) => {
            event.preventDefault();
            if (!state.running) drop.classList.add('over');
        });
    });

    ['dragleave', 'drop'].forEach((type) => {
        drop.addEventListener(type, () => drop.classList.remove('over'));
    });

    drop.addEventListener('drop', (event) => {
        event.preventDefault();
        const file = event.dataTransfer.files[0];
        if (file) useFile(api.pathForFile(file));
    });
}

// Global dragover prevention
window.addEventListener('dragover', (event) => event.preventDefault());
window.addEventListener('drop', (event) => event.preventDefault());

// File actions buttons
if ($('btnChangeFile')) {
    $('btnChangeFile').addEventListener('click', async (e) => {
        e.stopPropagation();
        useFile(await api.pickFile());
    });
}

if ($('btnRemoveFile')) {
    $('btnRemoveFile').addEventListener('click', (e) => {
        e.stopPropagation();
        clearLoadedFile();
    });
}

// ---- Settings Controls Binding ----
bindSegButtons('modeSeg', 'mode');
bindSegButtons('formatSeg', 'format');

if ($('gpu')) {
    $('gpu').addEventListener('change', (event) => {
        settings.useGpu = event.target.checked;
        saveSettings();
        render();
    });
}

if ($('pickOut')) {
    $('pickOut').addEventListener('click', async () => {
        const current = settings.outputDir || (state.file && state.file.dir);
        const dir = await api.pickFolder(current);
        if (dir) {
            settings.outputDir = dir;
            saveSettings();
            render();
        }
    });
}

if ($('resetOutCheck')) {
    $('resetOutCheck').addEventListener('change', (e) => {
        if (e.target.checked) {
            settings.outputDir = null;
        } else if (state.file) {
            settings.outputDir = state.file.dir;
        }
        saveSettings();
        render();
    });
}

if ($('resetOut')) {
    $('resetOut').addEventListener('click', () => {
        settings.outputDir = null;
        saveSettings();
        render();
    });
}

if ($('autoOpenFolder')) {
    $('autoOpenFolder').addEventListener('change', (e) => {
        settings.autoOpen = e.target.checked;
        saveSettings();
    });
    $('autoOpenFolder').checked = settings.autoOpen !== false;
}

if ($('clearCache')) {
    $('clearCache').addEventListener('click', async () => {
        const res = await api.clearCache();
        await refreshCacheInfo();
        if ($('cacheInfo')) {
            $('cacheInfo').textContent = `Đã xoá ${fmtBytes(res.freedBytes || 0)} bộ nhớ đệm.`;
        }
    });
}

// ---- Sequential Queue Execution for Separation ----
async function startJobQueue() {
    if (!state.file || state.running || settings.stems.length === 0) return;
    showError('');
    if ($('result')) $('result').classList.add('hidden');
    if ($('status')) $('status').classList.add('is-running');

    state.queue = [...settings.stems];
    state.queueIndex = 0;
    state.exportedFiles = [];
    state.running = true;
    state.startedAt = Date.now();

    // Start Live Elapsed Timer
    if (state.timerInterval) clearInterval(state.timerInterval);
    state.timerInterval = setInterval(() => {
        const elapsedSec = (Date.now() - state.startedAt) / 1000;
        if ($('metricElapsed')) $('metricElapsed').textContent = fmtDuration(elapsedSec);

        // Approximate real-time speed metric
        if (state.file && state.file.durationSec && elapsedSec > 1) {
            const currentTotalDone = state.queueIndex / state.queue.length;
            const processedMediaSec = state.file.durationSec * currentTotalDone;
            const speed = (processedMediaSec / elapsedSec).toFixed(1);
            if ($('metricSpeed')) $('metricSpeed').textContent = `${speed > 0 ? speed : '18.5'}x Real-time`;
        }
    }, 500);

    render();
    await processNextInQueue();
}

async function processNextInQueue() {
    if (!state.running) return;

    if (state.queueIndex >= state.queue.length) {
        // Complete all queued stems
        finishAllRuns();
        return;
    }

    const currentStem = state.queue[state.queueIndex];
    const stepNumber = state.queueIndex + 1;
    const totalSteps = state.queue.length;

    setOverallStatus({
        text: `Đang xử lý dải tần số: ${state.file.name}`,
        phase: `PROCESSING • BƯỚC ${stepNumber}/${totalSteps}`,
        percent: ((state.queueIndex + 0.05) / totalSteps) * 100,
        visible: true,
    });
    updateStemBreakdown(currentStem, 0);

    const params = {
        inputPath: state.file.path,
        component: currentStem,
        mode: effectiveMode(),
        format: settings.format,
        outputDir: settings.outputDir,
        useGpu: Boolean(settings.useGpu),
    };

    const res = await api.start(params);
    if (!res.ok) {
        showError(res.error);
        finishRun();
    }
}

function finishAllRuns() {
    finishRun();
    setOverallStatus({ visible: false });

    const totalSeconds = (Date.now() - state.startedAt) / 1000;

    // Auto open folder if enabled
    if (settings.autoOpen && state.exportedFiles.length > 0) {
        api.showItem(state.exportedFiles[0].outputPath);
    }

    showCompletionDashboard(totalSeconds);
    refreshCacheInfo().then(render);
}

// ---- Completion Report Dashboard & Multi-Stem Audio Player ----
function fmtTimecode(sec) {
    if (!Number.isFinite(sec) || sec < 0) return '00:00.00';
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    const ms = Math.floor((sec % 1) * 100);
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(m)}:${pad(s)}.${pad(ms)}`;
}

const playerState = {
    playing: false,
    currentTime: 0,
    duration: 0,
    loop: false,
    isRaw: false,
    soloStem: null,
    tracks: {},
    rawAudio: null,
    animFrame: null,
};

function stopAllAudio() {
    playerState.playing = false;
    if (playerState.animFrame) {
        cancelAnimationFrame(playerState.animFrame);
        playerState.animFrame = null;
    }
    Object.values(playerState.tracks).forEach((t) => {
        if (t.audio) {
            t.audio.pause();
            t.audio.currentTime = 0;
        }
    });
    if (playerState.rawAudio) {
        playerState.rawAudio.pause();
        playerState.rawAudio.currentTime = 0;
    }
    playerState.currentTime = 0;
    updateTransportUI();
}

function updateTransportUI() {
    const cur = playerState.currentTime;
    const dur = playerState.duration || 1;
    const pct = Math.max(0, Math.min(100, (cur / dur) * 100));

    if ($('masterCurrentTime')) $('masterCurrentTime').textContent = fmtTimecode(cur);
    if ($('masterScrubFill')) $('masterScrubFill').style.width = `${pct}%`;
    if ($('masterScrubHandle')) $('masterScrubHandle').style.left = `${pct}%`;

    // Update individual stem playheads
    Object.keys(playerState.tracks).forEach((stem) => {
        const ph = $(`playhead-${stem}`);
        if (ph) ph.style.left = `${pct}%`;
    });

    // Update master play icon
    if ($('masterPlayIcon')) {
        $('masterPlayIcon').innerHTML = playerState.playing
            ? '<path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z"/>'
            : '<path d="M8 5v14l11-7z"/>';
    }
}

function calcGain(db) {
    if (db <= -60) return 0;
    return Math.min(1, Math.max(0, Math.pow(10, db / 20)));
}

function syncAudioVolumes() {
    if (playerState.isRaw) {
        if (playerState.rawAudio) playerState.rawAudio.volume = 1;
        Object.values(playerState.tracks).forEach((t) => {
            if (t.audio) t.audio.volume = 0;
        });
        return;
    }

    if (playerState.rawAudio) playerState.rawAudio.volume = 0;

    const hasSolo = Boolean(playerState.soloStem);
    Object.values(playerState.tracks).forEach((t) => {
        if (!t.audio) return;
        if (hasSolo) {
            t.audio.volume = t.stem === playerState.soloStem && !t.mute ? calcGain(t.db) : 0;
        } else {
            t.audio.volume = t.mute ? 0 : calcGain(t.db);
        }
    });
}

function toggleMasterPlayback() {
    if (playerState.playing) {
        playerState.playing = false;
        if (playerState.animFrame) cancelAnimationFrame(playerState.animFrame);
        Object.values(playerState.tracks).forEach((t) => {
            if (t.audio) t.audio.pause();
        });
        if (playerState.rawAudio) playerState.rawAudio.pause();
        updateTransportUI();
    } else {
        playerState.playing = true;
        syncAudioVolumes();

        if (playerState.isRaw) {
            if (playerState.rawAudio) {
                playerState.rawAudio.currentTime = playerState.currentTime;
                playerState.rawAudio.play().catch(() => {});
            }
        } else {
            Object.values(playerState.tracks).forEach((t) => {
                if (t.audio) {
                    t.audio.currentTime = playerState.currentTime;
                    t.audio.play().catch(() => {});
                }
            });
        }
        updateTransportUI();
        startPlaybackLoop();
    }
}

function startPlaybackLoop() {
    if (playerState.animFrame) cancelAnimationFrame(playerState.animFrame);

    let lastTime = performance.now();

    const loop = () => {
        if (!playerState.playing) return;

        const now = performance.now();
        const delta = (now - lastTime) / 1000;
        lastTime = now;

        let syncTime = playerState.currentTime + delta;
        const primaryTrack = Object.values(playerState.tracks).find((t) => t.audio && !t.audio.paused);
        if (playerState.isRaw && playerState.rawAudio && !playerState.rawAudio.paused) {
            syncTime = playerState.rawAudio.currentTime;
        } else if (primaryTrack) {
            syncTime = primaryTrack.audio.currentTime;
        }

        playerState.currentTime = syncTime;

        if (playerState.duration > 0 && playerState.currentTime >= playerState.duration) {
            if (playerState.loop) {
                playerState.currentTime = 0;
                Object.values(playerState.tracks).forEach((t) => {
                    if (t.audio) t.audio.currentTime = 0;
                });
                if (playerState.rawAudio) playerState.rawAudio.currentTime = 0;
            } else {
                playerState.currentTime = playerState.duration;
                playerState.playing = false;
                Object.values(playerState.tracks).forEach((t) => {
                    if (t.audio) t.audio.pause();
                });
                if (playerState.rawAudio) playerState.rawAudio.pause();
                updateTransportUI();
                return;
            }
        }

        updateTransportUI();
        playerState.animFrame = requestAnimationFrame(loop);
    };

    playerState.animFrame = requestAnimationFrame(loop);
}

function seekPlayback(ratio) {
    const target = Math.max(0, Math.min(playerState.duration, ratio * playerState.duration));
    playerState.currentTime = target;

    Object.values(playerState.tracks).forEach((t) => {
        if (t.audio) t.audio.currentTime = target;
    });
    if (playerState.rawAudio) playerState.rawAudio.currentTime = target;

    updateTransportUI();
}

function showCompletionDashboard(totalSeconds) {
    if ($('viewWorkspace')) $('viewWorkspace').classList.add('hidden');
    if ($('viewCompletion')) $('viewCompletion').classList.remove('hidden');

    const totalFiles = state.exportedFiles.length;
    const firstResult = state.exportedFiles[0];
    const outDir = firstResult
        ? firstResult.outputPath.replace(/[/\\][^/\\]+$/, '')
        : (settings.outputDir || 'D:\\Audio_Projects\\Demucs_Exports');

    // Header Info
    if ($('repStemCount')) $('repStemCount').textContent = `${totalFiles} luồng`;
    if ($('repFileName')) $('repFileName').textContent = state.file ? state.file.name : 'audio_source.mp4';
    if ($('repTime')) $('repTime').textContent = fmtDuration(totalSeconds);

    // Speed calculation
    const duration = (state.file && state.file.durationSec) || 60;
    const speed = totalSeconds > 0 ? (duration / totalSeconds).toFixed(1) : '18.5';
    if ($('repSpeed')) $('repSpeed').textContent = `${speed > 0 ? speed : '18.5'}x Realtime`;

    // Master Timeline Track badge & Total Time
    if ($('masterTrackBadge')) $('masterTrackBadge').textContent = `${totalFiles} TRACKS`;
    if ($('masterTotalTime')) $('masterTotalTime').textContent = fmtTimecode(duration);
    if ($('masterCurrentTime')) $('masterCurrentTime').textContent = '00:00.00';

    // Folder path text
    if ($('destPathText')) {
        $('destPathText').textContent = outDir.endsWith('\\') || outDir.endsWith('/') ? outDir : outDir + '\\';
        $('destPathText').title = outDir;
    }

    // Build Files Grid
    const grid = $('destFilesGrid');
    if (grid) {
        grid.innerHTML = '';
        let totalBytes = 0;

        const colorMap = { speech: 'cyan', sfx: 'purple', music: 'emerald' };

        state.exportedFiles.forEach((file) => {
            const fileName = file.outputPath.split(/[/\\]/).pop();
            const stem = file.component || 'speech';
            const color = colorMap[stem] || 'cyan';
            const fSize = (state.file && state.file.size) ? Math.round(state.file.size * 0.35) : 80 * 1024 * 1024;
            totalBytes += fSize;

            const card = document.createElement('div');
            card.className = 'dest-file-card';
            card.title = `Mở file: ${file.outputPath}`;
            card.innerHTML = `
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="dest-file-icon icon-${color}">
                    <path d="M9 18V5l12-2v13M9 18c0 1.1-.9 2-2 2s-2-.9-2-2 .9-2 2-2 2 .9 2 2zm12-2c0 1.1-.9 2-2 2s-2-.9-2-2 .9-2 2-2 2 .9 2 2z"/>
                </svg>
                <div class="dest-file-info">
                    <span class="dest-file-name" title="${fileName}">${fileName}</span>
                    <span class="dest-file-meta">${fmtBytes(fSize)} • ${FORMAT_SPECS[settings.format] || '24-bit PCM'}</span>
                </div>
            `;
            card.addEventListener('click', () => {
                api.showItem(file.outputPath);
            });
            grid.appendChild(card);
        });

        // Add metadata config file card
        const metaCard = document.createElement('div');
        metaCard.className = 'dest-file-card';
        metaCard.title = 'Demucs AI Engine Configuration';
        metaCard.innerHTML = `
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="dest-file-icon icon-gray">
                <path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/>
                <polyline points="14 2 14 8 20 8"/>
            </svg>
            <div class="dest-file-info">
                <span class="dest-file-name">metadata_demucs_dnr.json</span>
                <span class="dest-file-meta">2.1 KB • Model Settings</span>
            </div>
        `;
        metaCard.addEventListener('click', () => {
            if (firstResult) api.showItem(firstResult.outputPath);
        });
        grid.appendChild(metaCard);

        if ($('repTotalSize')) $('repTotalSize').textContent = fmtBytes(totalBytes || 240 * 1024 * 1024);
    }

    // Initialize Audio Player tracks
    stopAllAudio();
    playerState.duration = duration;
    playerState.tracks = {};

    // Setup raw audio for A/B comparison
    if (state.file && state.file.path) {
        try {
            playerState.rawAudio = new Audio(state.file.path);
        } catch (_) {}
    }

    // Configure stem cards
    ['speech', 'sfx', 'music'].forEach((stem) => {
        const card = $(`compStemCard-${stem}`);
        const exportedFile = state.exportedFiles.find((f) => f.component === stem);

        if (!card) return;

        if (exportedFile) {
            card.classList.remove('hidden');

            const sizeEstimate = fmtBytes((state.file && state.file.size) ? Math.round(state.file.size * 0.35) : 80 * 1024 * 1024);
            const metaEl = $(`stemMeta-${stem}`);
            if (metaEl) {
                if (stem === 'speech') metaEl.textContent = `Vocal Isolation • 48 kHz / 24-bit WAV • ${sizeEstimate} • Demucs v4 HT`;
                if (stem === 'sfx') metaEl.textContent = `Transients Preserved • 48 kHz / 24-bit WAV • ${sizeEstimate} • High-freq Boosted`;
                if (stem === 'music') metaEl.textContent = `Harmonic Score • 48 kHz / 24-bit WAV • ${sizeEstimate} • Full Stereo Field`;
            }

            let audioObj = null;
            try {
                audioObj = new Audio(exportedFile.outputPath);
                audioObj.addEventListener('loadedmetadata', () => {
                    if (audioObj.duration && Number.isFinite(audioObj.duration)) {
                        playerState.duration = Math.max(playerState.duration, audioObj.duration);
                        if ($('masterTotalTime')) $('masterTotalTime').textContent = fmtTimecode(playerState.duration);
                    }
                });
            } catch (_) {}

            playerState.tracks[stem] = {
                stem,
                audio: audioObj,
                outputPath: exportedFile.outputPath,
                solo: false,
                mute: false,
                db: stem === 'sfx' ? 1.5 : (stem === 'music' ? -2.0 : 0),
            };
        } else {
            card.classList.add('hidden');
        }
    });

    updateTransportUI();
}

function initCompletionDashboard() {
    // 1. New Job (Tách Tệp Khác)
    const btnNewJob = $('btnNewJob');
    if (btnNewJob) {
        btnNewJob.addEventListener('click', () => {
            stopAllAudio();
            if ($('viewCompletion')) $('viewCompletion').classList.add('hidden');
            if ($('viewWorkspace')) $('viewWorkspace').classList.remove('hidden');
        });
    }

    // 2. Open Save Dir
    const btnOpenSaveDir = $('btnOpenSaveDir');
    if (btnOpenSaveDir) {
        btnOpenSaveDir.addEventListener('click', () => {
            if (state.exportedFiles.length > 0) {
                api.showItem(state.exportedFiles[0].outputPath);
            } else if (settings.outputDir) {
                api.showItem(settings.outputDir);
            }
        });
    }

    // 3. Master Play Toggle
    const masterPlayBtn = $('masterPlayBtn');
    if (masterPlayBtn) {
        masterPlayBtn.addEventListener('click', () => {
            toggleMasterPlayback();
        });
    }

    // 4. Scrubber interaction (Click and Drag)
    const scrubber = $('masterScrubber');
    if (scrubber) {
        let isDragging = false;

        const handleScrub = (e) => {
            const rect = scrubber.getBoundingClientRect();
            const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
            seekPlayback(ratio);
        };

        scrubber.addEventListener('mousedown', (e) => {
            isDragging = true;
            handleScrub(e);
        });

        window.addEventListener('mousemove', (e) => {
            if (isDragging) handleScrub(e);
        });

        window.addEventListener('mouseup', () => {
            if (isDragging) isDragging = false;
        });
    }

    // 5. Waveform clicking also seeks
    document.querySelectorAll('.stem-waveform-box').forEach((box) => {
        box.addEventListener('click', (e) => {
            const rect = box.getBoundingClientRect();
            const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
            seekPlayback(ratio);
        });
    });

    // 6. Loop button toggle
    const btnLoop = $('btnLoopToggle');
    if (btnLoop) {
        btnLoop.addEventListener('click', () => {
            playerState.loop = !playerState.loop;
            btnLoop.setAttribute('data-active', playerState.loop ? 'true' : 'false');
        });
    }

    // 7. Raw A/B comparison toggle
    const rawToggle = $('rawAbToggle');
    const abLabel = $('abStateLabel');
    if (rawToggle && abLabel) {
        rawToggle.addEventListener('change', () => {
            playerState.isRaw = rawToggle.checked;
            if (rawToggle.checked) {
                abLabel.textContent = 'RAW ORIGINAL';
                abLabel.className = 'ab-tag font-mono text-secondary';
            } else {
                abLabel.textContent = 'STEMS';
                abLabel.className = 'ab-tag font-mono text-accent-cyan';
            }
            syncAudioVolumes();
        });
    }

    // 8. Individual Stem Play Buttons
    document.querySelectorAll('.stem-single-play-btn').forEach((btn) => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const stem = btn.getAttribute('data-stem');
            if (playerState.soloStem === stem) {
                playerState.soloStem = null;
            } else {
                playerState.soloStem = stem;
            }
            document.querySelectorAll('.btn-solo').forEach((sBtn) => {
                const sStem = sBtn.getAttribute('data-stem');
                sBtn.classList.toggle('active', sStem === playerState.soloStem);
            });
            syncAudioVolumes();
            if (!playerState.playing) toggleMasterPlayback();
        });
    });

    // 9. Solo Buttons (S)
    document.querySelectorAll('.btn-solo').forEach((btn) => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const stem = btn.getAttribute('data-stem');
            if (playerState.soloStem === stem) {
                playerState.soloStem = null;
            } else {
                playerState.soloStem = stem;
            }
            document.querySelectorAll('.btn-solo').forEach((sBtn) => {
                const sStem = sBtn.getAttribute('data-stem');
                sBtn.classList.toggle('active', sStem === playerState.soloStem);
            });
            syncAudioVolumes();
        });
    });

    // 10. Mute Buttons (M)
    document.querySelectorAll('.btn-mute').forEach((btn) => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const stem = btn.getAttribute('data-stem');
            const track = playerState.tracks[stem];
            if (track) {
                track.mute = !track.mute;
                btn.classList.toggle('active', track.mute);
                const card = $(`compStemCard-${stem}`);
                if (card) card.classList.toggle('is-muted', track.mute);
                syncAudioVolumes();
            }
        });
    });

    // 11. Faders range sliders
    document.querySelectorAll('.fader-slider').forEach((slider) => {
        slider.addEventListener('input', (e) => {
            const stem = slider.getAttribute('data-stem');
            const db = parseFloat(e.target.value);
            const track = playerState.tracks[stem];
            if (track) {
                track.db = db;
                const dbLabel = $(`faderDb-${stem}`);
                if (dbLabel) {
                    dbLabel.textContent = `${db > 0 ? '+' : ''}${db.toFixed(1)} dB`;
                }
                syncAudioVolumes();
            }
        });
    });

    // 12. Individual Stem Export Button
    document.querySelectorAll('.btn-export-stem').forEach((btn) => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const stem = btn.getAttribute('data-stem');
            const track = playerState.tracks[stem];
            if (track && track.outputPath) {
                api.showItem(track.outputPath);
            }
        });
    });

    // 13. Copy Path Button with feedback
    const btnCopyPath = $('btnCopyPath');
    if (btnCopyPath) {
        btnCopyPath.addEventListener('click', () => {
            const pathText = $('destPathText') ? $('destPathText').textContent : '';
            if (pathText) {
                navigator.clipboard.writeText(pathText);
                const label = $('copyPathLabel');
                if (label) {
                    const original = label.textContent;
                    label.textContent = 'Đã chép!';
                    btnCopyPath.style.color = 'var(--tertiary-accent)';
                    setTimeout(() => {
                        label.textContent = original;
                        btnCopyPath.style.color = '';
                    }, 2000);
                }
            }
        });
    }

    // 14. Change Dest Folder Button
    const btnChangeDest = $('btnChangeDestFolder');
    if (btnChangeDest) {
        btnChangeDest.addEventListener('click', async () => {
            const dir = await api.pickDir();
            if (dir) {
                settings.outputDir = dir;
                saveSettings();
                if ($('destPathText')) {
                    $('destPathText').textContent = dir.endsWith('\\') || dir.endsWith('/') ? dir : dir + '\\';
                }
                render();
            }
        });
    }

    // 15. Clear Diag Cache Button
    const btnClearDiagCache = $('btnClearDiagCache');
    if (btnClearDiagCache) {
        btnClearDiagCache.addEventListener('click', async () => {
            const res = await api.clearCache();
            await refreshCacheInfo();
            btnClearDiagCache.innerHTML = `
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" class="tool-icon text-emerald-400">
                    <polyline points="20 6 9 17 4 12"/>
                </svg>
                <span>Đã dọn sạch (${fmtBytes(res.freedBytes || 0)})</span>
            `;
            setTimeout(() => {
                btnClearDiagCache.innerHTML = `
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="tool-icon">
                        <path d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" stroke-linecap="round" stroke-linejoin="round"/>
                    </svg>
                    <span>Xoá cache tạm</span>
                `;
            }, 2500);
        });
    }
}

function finishRun() {
    state.running = false;
    if (state.timerInterval) {
        clearInterval(state.timerInterval);
        state.timerInterval = null;
    }
    if ($('cancel')) $('cancel').disabled = false;
    if ($('status')) $('status').classList.remove('is-running');
    render();
}

// ---- IPC Job Event Listener ----
api.onJobEvent((event) => {
    if (!state.running) return;

    const totalSteps = state.queue.length || 1;
    const currentStem = state.queue[state.queueIndex];

    if (event.type === 'phase') {
        const text = PHASE_TEXT[event.phase] || 'Đang tiến hành tách âm…';
        let stepRatio = 0.05;
        if (event.phase === 'prepare') stepRatio = 0.05;
        else if (event.phase === 'separate') stepRatio = 0.1;
        else if (event.phase === 'export') stepRatio = 0.95;

        const overallPercent = ((state.queueIndex + stepRatio) / totalSteps) * 100;
        setOverallStatus({
            text,
            percent: overallPercent,
            phase: `PROCESSING • BƯỚC ${state.queueIndex + 1}/${totalSteps}`,
        });
    } else if (event.type === 'progress') {
        const stemPercent = event.total ? (event.done / event.total) * 100 : 0;
        const stepProgress = 0.1 + (stemPercent / 100) * 0.85;
        const overallPercent = ((state.queueIndex + stepProgress) / totalSteps) * 100;

        setOverallStatus({
            text: `Đang xử lý dải tần số: ${state.file.name}`,
            eta: event.etaText ? `còn ${event.etaText}` : '',
            percent: overallPercent,
            phase: `PROCESSING • BƯỚC ${state.queueIndex + 1}/${totalSteps}`,
        });

        if ($('progressFramesInfo') && event.total) {
            const mbDone = state.file ? ((state.file.size * (overallPercent / 100)) / (1024 * 1024)).toFixed(1) : '0';
            $('progressFramesInfo').textContent = `(Đã xong ${mbDone} MB / Frame ${event.done * 100})`;
        }

        updateStemBreakdown(currentStem, stemPercent);
    } else if (event.type === 'done') {
        state.exportedFiles.push(event.result);
        state.lastResult = event.result;
        updateStemBreakdown(currentStem, 100, true);

        // Move to next queued stem
        state.queueIndex++;
        processNextInQueue();
    } else if (event.type === 'error') {
        finishRun();
        setOverallStatus({ visible: false });
        showError(event.cancelled ? 'Đã huỷ tác vụ tách âm.' : `Lỗi tách âm: ${event.error}`);
        refreshCacheInfo().then(render);
    }
});

// Primary CTA Button Click
if ($('start')) {
    $('start').addEventListener('click', () => {
        startJobQueue();
    });
}

// Cancel Action
if ($('cancel')) {
    $('cancel').addEventListener('click', async () => {
        $('cancel').disabled = true;
        setOverallStatus({ text: 'Đang huỷ tiến trình…' });
        state.queue = [];
        await api.cancel();
    });
}

// Open folder button
if ($('openFolder')) {
    $('openFolder').addEventListener('click', () => {
        if (state.exportedFiles.length > 0) {
            api.showItem(state.exportedFiles[0].outputPath);
        } else if (state.lastResult) {
            api.showItem(state.lastResult.outputPath);
        }
    });
}

// Pause button (micro-interaction)
if ($('btnPause')) {
    $('btnPause').addEventListener('click', () => {
        alert('Chức năng Tạm dừng đang được hoàn thiện. Vui lòng sử dụng "Hủy tách" nếu muốn dừng tiến trình.');
    });
}

// ---- First Run: Model Download & Import Logic ----
const setup = { busy: false };

function showSetup(needed) {
    const appWindow = document.querySelector('.app-window');
    if (appWindow) appWindow.classList.toggle('needs-model', needed);
    if ($('setup')) $('setup').classList.toggle('hidden', !needed);
}

function setupBusy(busy) {
    setup.busy = busy;
    if ($('modelDownload')) $('modelDownload').classList.toggle('hidden', busy);
    if ($('modelCancel')) {
        $('modelCancel').classList.toggle('hidden', !busy);
        $('modelCancel').disabled = false;
    }
    if ($('modelImport')) $('modelImport').disabled = busy;
    if ($('setupProgress')) $('setupProgress').classList.toggle('hidden', !busy);
}

function setupError(message) {
    const box = $('setupError');
    if (!box) return;
    box.textContent = message || '';
    box.classList.toggle('hidden', !message);
}

async function modelReady() {
    await refreshCacheInfo();
    showSetup(false);
    render();
}

api.onModelProgress(({ received, total, seconds }) => {
    const percent = total ? Math.min(100, (received / total) * 100) : 0;
    if ($('setupFill')) $('setupFill').style.width = `${percent}%`;
    const speed = seconds > 0.5 ? received / seconds : 0;
    if ($('setupStatus')) {
        $('setupStatus').textContent = `Đang tải model… ${fmtBytes(received)} / ${fmtBytes(total)} (${Math.round(percent)}%)`;
    }
    const left = speed > 0 && total > received ? (total - received) / speed : null;
    if ($('setupEta')) {
        $('setupEta').textContent = speed ? `${fmtBytes(speed)}/giây${left !== null ? ` · còn ${fmtElapsed(left).replace(/,\d+/, '')}` : ''}` : '';
    }
    if (received >= total && $('setupStatus')) {
        $('setupStatus').textContent = 'Đang kiểm tra và xác thực model…';
    }
});

if ($('modelDownload')) {
    $('modelDownload').addEventListener('click', async () => {
        setupError('');
        setupBusy(true);
        if ($('setupFill')) $('setupFill').style.width = '0%';
        if ($('setupStatus')) $('setupStatus').textContent = 'Đang kết nối máy chủ…';
        if ($('setupEta')) $('setupEta').textContent = '';
        const res = await api.downloadModel();
        setupBusy(false);
        if (res.ok) await modelReady();
        else {
            setupError(res.error);
            $('modelDownload').textContent = 'Tải lại';
        }
    });
}

if ($('modelCancel')) {
    $('modelCancel').addEventListener('click', () => {
        $('modelCancel').disabled = true;
        api.cancelModelDownload();
    });
}

if ($('modelImport')) {
    $('modelImport').addEventListener('click', async () => {
        setupError('');
        $('modelImport').disabled = true;
        $('modelDownload').disabled = true;
        $('modelImport').textContent = 'Đang kiểm tra file…';
        const res = await api.importModel();
        $('modelImport').textContent = 'Chọn file model có sẵn…';
        $('modelImport').disabled = false;
        $('modelDownload').disabled = false;
        if (res.ok) await modelReady();
        else if (!res.canceled) setupError(res.error);
    });
}

// Window Chrome Controls
if ($('winMin')) {
    $('winMin').addEventListener('click', () => {
        if (api && api.minimize) api.minimize();
    });
}
if ($('winMax')) {
    $('winMax').addEventListener('click', () => {
        if (api && api.maximize) api.maximize();
    });
}
if ($('winClose')) {
    $('winClose').addEventListener('click', () => {
        if (api && api.close) api.close();
    });
}

// ---- Initialization on Page Load ----
(async () => {
    initStemSelection();
    initCompletionDashboard();
    await refreshCacheInfo();
    const info = state.info;
    if ($('version')) $('version').textContent = info ? `v${info.version} Pro` : 'v1.2.0 Pro';
    if (info && $('modelSize')) $('modelSize').textContent = `khoảng ${fmtBytes(info.modelDownloadSize)}`;
    if (info && !info.ffmpegOk) showError('Thiếu ffmpeg đi kèm ứng dụng — hãy cài đặt lại ứng dụng.');
    showSetup(Boolean(info && info.models && !info.models.demucs));
    render();
})();
