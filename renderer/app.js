// UI logic. Everything that touches files or processes goes through window.tachAm (preload.js).
const api = window.tachAm;
const $ = (id) => document.getElementById(id);

const FORMAT_HINTS = {
    wav: 'Không nén, 16-bit — mở được ở mọi phần mềm.',
    flac: 'Nén không mất chất lượng, 24-bit.',
    m4a: 'AAC 256 kbps — file nhỏ, hợp để nghe / đăng.',
};
const COMPONENT_LABELS = { speech: 'Lời nói', music: 'Nhạc nền', sfx: 'ASMR / SFX' };
const PHASE_TEXT = {
    prepare: 'Đang đọc âm thanh và nạp model…',
    separate: 'Đang tách âm…',
    export: 'Đang xuất file…',
};

const SETTINGS_KEY = 'tacham.settings.v1';
const settings = Object.assign(
    { component: 'speech', mode: 'standard', format: 'wav', useGpu: false, outputDir: null },
    (() => { try { return JSON.parse(localStorage.getItem(SETTINGS_KEY)) || {}; } catch (_) { return {}; } })(),
);
const saveSettings = () => { try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch (_) { } };

const state = { info: null, file: null, running: false, lastResult: null, startedAt: 0 };

function fmtDuration(sec) {
    if (!Number.isFinite(sec)) return '';
    const s = Math.round(sec);
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
    const pad = (n) => String(n).padStart(2, '0');
    return h ? `${h}:${pad(m)}:${pad(r)}` : `${m}:${pad(r)}`;
}
function fmtElapsed(sec) {
    if (sec < 60) return `${sec.toFixed(1).replace('.', ',')} giây`;
    const m = Math.floor(sec / 60), s = Math.round(sec % 60);
    return s ? `${m} phút ${s} giây` : `${m} phút`;
}
function fmtBytes(bytes) {
    if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1).replace('.', ',')} GB`;
    if (bytes >= 1024 ** 2) return `${Math.round(bytes / 1024 ** 2)} MB`;
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

// ---- segmented controls ----
function bindSeg(id, key, onChange) {
    const seg = $(id);
    seg.addEventListener('click', (event) => {
        const button = event.target.closest('button');
        if (!button || button.disabled || state.running) return;
        settings[key] = button.dataset.value;
        saveSettings();
        render();
        if (onChange) onChange();
    });
    seg.addEventListener('keydown', (event) => {
        if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
        const buttons = [...seg.querySelectorAll('button:not(:disabled)')];
        const i = buttons.findIndex((b) => b.dataset.value === settings[key]);
        const next = buttons[(i + (event.key === 'ArrowRight' ? 1 : buttons.length - 1)) % buttons.length];
        if (next) { next.click(); next.focus(); }
    });
}
function paintSeg(id, value) {
    $(id).querySelectorAll('button').forEach((button) => {
        const on = button.dataset.value === value;
        button.classList.toggle('on', on);
        button.setAttribute('aria-checked', String(on));
        button.tabIndex = on ? 0 : -1;
    });
}

function effectiveMode() {
    return settings.mode === 'fast' ? 'fast' : 'standard';
}

function render() {
    const info = state.info;
    paintSeg('componentSeg', settings.component);
    paintSeg('formatSeg', settings.format);

    paintSeg('modeSeg', effectiveMode());
    $('modeHint').textContent = effectiveMode() === 'fast'
        ? 'Nhanh hơn khoảng 7–10%: các đoạn chỉ chồng 2% nên chuyển ngắn hơn, chất lượng gần như Chuẩn.'
        : 'Các đoạn chồng 10% để chuyển mượt — chất lượng tốt nhất (như ClipForge).';
    $('formatHint').textContent = FORMAT_HINTS[settings.format];

    $('gpu').checked = !!settings.useGpu;
    $('gpu').disabled = state.running || (info && !info.gpuSupported);

    const outDir = settings.outputDir || (state.file ? state.file.dir : null);
    $('outDir').textContent = settings.outputDir ? settings.outputDir : (state.file ? `${state.file.dir} (cùng thư mục file gốc)` : 'Cùng thư mục với file gốc');
    $('outDir').title = outDir || '';
    $('resetOut').classList.toggle('hidden', !settings.outputDir);
    $('pickOut').disabled = state.running;
    $('resetOut').disabled = state.running;

    if (info) {
        const t = settings.useGpu ? info.threadsGpu : info.threadsCpu;
        $('threadsHint').textContent = settings.useGpu
            ? `Máy có ${info.cpus} luồng CPU · GPU chạy mạng, ${t.dspWorkers} luồng CPU xử lý tín hiệu.`
            : `Máy có ${info.cpus} luồng CPU · mạng dùng ${t.onnxThreads} luồng, xử lý tín hiệu ${t.dspWorkers} luồng.`;
    }

    $('drop').classList.toggle('busy', state.running);
    $('start').classList.toggle('hidden', state.running);
    $('cancel').classList.toggle('hidden', !state.running);
    $('start').disabled = !state.file || !canRun();
    $('start').textContent = state.file ? `Tách ${COMPONENT_LABELS[settings.component].toLowerCase()}` : 'Bắt đầu tách';
    $('componentSeg').querySelectorAll('button').forEach((b) => { b.disabled = state.running; });
    $('formatSeg').querySelectorAll('button').forEach((b) => { b.disabled = state.running; });
    $('modeSeg').querySelectorAll('button').forEach((b) => { b.disabled = state.running; });
    $('clearCache').disabled = state.running;
}

function canRun() {
    const info = state.info;
    return !!info && info.ffmpegOk && info.models.demucs;
}

function showError(message) {
    $('error').textContent = message;
    $('error').classList.toggle('hidden', !message);
}

function setStatus({ text, eta = '', percent = null, visible = true }) {
    $('status').classList.toggle('hidden', !visible);
    $('statusText').textContent = text || '';
    $('statusEta').textContent = eta;
    $('bar').classList.toggle('indeterminate', percent === null);
    $('fill').style.width = percent === null ? '' : `${Math.max(0, Math.min(100, percent))}%`;
}

async function refreshCacheInfo() {
    try {
        state.info = await api.info();
        const c = state.info.cache;
        $('cacheInfo').textContent = c.videos
            ? `Bộ nhớ đệm: ${c.videos} file đã tách · ${fmtBytes(c.bytes)} (đổi thành phần không phải tách lại)`
            : 'Bộ nhớ đệm trống';
    } catch (_) { }
}

// ---- file selection ----
async function useFile(filePath) {
    if (!filePath || state.running) return;
    showError('');
    $('result').classList.add('hidden');
    const probe = await api.probe(filePath);
    if (!probe.ok) {
        showError(probe.error);
        return;
    }
    state.file = probe;
    $('dropEmpty').classList.add('hidden');
    $('dropFile').classList.remove('hidden');
    $('fileName').textContent = probe.name;
    $('fileName').title = probe.path;
    const kind = probe.hasVideo ? 'Video' : 'Audio';
    $('fileMeta').textContent = [kind, fmtDuration(probe.durationSec), fmtBytes(probe.size)].filter(Boolean).join(' · ');
    render();
}

const drop = $('drop');
drop.addEventListener('click', async () => useFile(await api.pickFile()));
drop.addEventListener('keydown', async (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        useFile(await api.pickFile());
    }
});
['dragenter', 'dragover'].forEach((type) => drop.addEventListener(type, (event) => {
    event.preventDefault();
    if (!state.running) drop.classList.add('over');
}));
['dragleave', 'drop'].forEach((type) => drop.addEventListener(type, () => drop.classList.remove('over')));
drop.addEventListener('drop', (event) => {
    event.preventDefault();
    const file = event.dataTransfer.files[0];
    if (file) useFile(api.pathForFile(file));
});
// Dropping anywhere else must not navigate the window to the file.
window.addEventListener('dragover', (event) => event.preventDefault());
window.addEventListener('drop', (event) => event.preventDefault());

// ---- options ----
bindSeg('componentSeg', 'component');
bindSeg('modeSeg', 'mode');
bindSeg('formatSeg', 'format');
$('gpu').addEventListener('change', (event) => { settings.useGpu = event.target.checked; saveSettings(); render(); });
$('pickOut').addEventListener('click', async () => {
    const dir = await api.pickFolder(settings.outputDir || (state.file && state.file.dir));
    if (dir) { settings.outputDir = dir; saveSettings(); render(); }
});
$('resetOut').addEventListener('click', () => { settings.outputDir = null; saveSettings(); render(); });
$('clearCache').addEventListener('click', async () => {
    const res = await api.clearCache();
    await refreshCacheInfo();
    $('cacheInfo').textContent = `Đã xoá ${fmtBytes(res.freedBytes || 0)} bộ nhớ đệm.`;
});

// ---- run ----
$('start').addEventListener('click', async () => {
    if (!state.file || state.running) return;
    showError('');
    $('result').classList.add('hidden');
    const params = {
        inputPath: state.file.path,
        component: settings.component,
        mode: effectiveMode(),
        format: settings.format,
        outputDir: settings.outputDir,
        useGpu: !!settings.useGpu,
    };
    const res = await api.start(params);
    if (!res.ok) { showError(res.error); return; }
    state.running = true;
    state.startedAt = Date.now();
    setStatus({ text: PHASE_TEXT.prepare });
    render();
});

$('cancel').addEventListener('click', async () => {
    $('cancel').disabled = true;
    setStatus({ text: 'Đang huỷ…' });
    await api.cancel();
});

api.onJobEvent((event) => {
    if (event.type === 'phase') {
        if (event.phase === 'separate') setStatus({ text: PHASE_TEXT.separate, percent: 0 });
        else setStatus({ text: PHASE_TEXT[event.phase] || '' });
    } else if (event.type === 'progress') {
        const percent = event.total ? (event.done / event.total) * 100 : null;
        setStatus({
            text: `${PHASE_TEXT.separate} ${Math.round(percent || 0)}%  (${event.done}/${event.total} đoạn)`,
            eta: event.etaText ? `còn ${event.etaText}` : '',
            percent,
        });
    } else if (event.type === 'done') {
        finishRun();
        const r = event.result;
        state.lastResult = r;
        const name = r.outputPath.split(/[\\/]/).pop();
        $('resultTitle').textContent = name;
        $('resultTitle').title = r.outputPath;
        const device = r.provider === 'dml' ? 'GPU (DirectML)' : r.provider === 'cpu' ? `CPU ${r.threads.logical} luồng` : null;
        const parts = [`Xong sau ${fmtElapsed(r.seconds)}`];
        if (r.cacheHit) parts.push('dùng lại kết quả tách trước đó');
        else if (device) parts.push(device);
        if (r.plan.mode === 'fast') parts.push('chế độ Nhanh');
        $('resultMeta').textContent = parts.join(' · ');
        $('result').classList.remove('hidden');
        setStatus({ visible: false });
        refreshCacheInfo().then(render);
    } else if (event.type === 'error') {
        finishRun();
        setStatus({ visible: false });
        showError(event.cancelled ? 'Đã huỷ.' : `Không tách được: ${event.error}`);
        refreshCacheInfo().then(render);
    }
});

function finishRun() {
    state.running = false;
    $('cancel').disabled = false;
    render();
}

$('openFolder').addEventListener('click', () => {
    if (state.lastResult) api.showItem(state.lastResult.outputPath);
});

// ---- first run: download / import the model ----
const setup = { busy: false };
function showSetup(needed) {
    document.querySelector('.app').classList.toggle('needs-model', needed);
    $('setup').classList.toggle('hidden', !needed);
}
function setupBusy(busy) {
    setup.busy = busy;
    $('modelDownload').classList.toggle('hidden', busy);
    $('modelCancel').classList.toggle('hidden', !busy);
    $('modelCancel').disabled = false;
    $('modelImport').disabled = busy;
    $('setupProgress').classList.toggle('hidden', !busy);
}
function setupError(message) {
    $('setupError').textContent = message || '';
    $('setupError').classList.toggle('hidden', !message);
}
async function modelReady() {
    await refreshCacheInfo();
    showSetup(false);
    render();
}
api.onModelProgress(({ received, total, seconds }) => {
    const percent = total ? Math.min(100, (received / total) * 100) : 0;
    $('setupFill').style.width = `${percent}%`;
    const speed = seconds > 0.5 ? received / seconds : 0;
    $('setupStatus').textContent = `Đang tải… ${fmtBytes(received)} / ${fmtBytes(total)} (${Math.round(percent)}%)`;
    const left = speed > 0 && total > received ? (total - received) / speed : null;
    $('setupEta').textContent = speed ? `${fmtBytes(speed)}/giây${left !== null ? ` · còn ${fmtElapsed(left).replace(/,\d+/, '')}` : ''}` : '';
    if (received >= total) $('setupStatus').textContent = 'Đang kiểm tra model…';
});
$('modelDownload').addEventListener('click', async () => {
    setupError('');
    setupBusy(true);
    $('setupFill').style.width = '0%';
    $('setupStatus').textContent = 'Đang kết nối…';
    $('setupEta').textContent = '';
    const res = await api.downloadModel();
    setupBusy(false);
    if (res.ok) await modelReady();
    else {
        setupError(res.error);
        $('modelDownload').textContent = 'Tải lại';
    }
});
$('modelCancel').addEventListener('click', () => {
    $('modelCancel').disabled = true;
    api.cancelModelDownload();
});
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

(async () => {
    await refreshCacheInfo();
    const info = state.info;
    $('version').textContent = info ? `v${info.version}` : '';
    if (info) $('modelSize').textContent = `khoảng ${fmtBytes(info.modelDownloadSize)}`;
    if (info && !info.ffmpegOk) showError('Thiếu ffmpeg đi kèm ứng dụng — hãy cài lại.');
    showSetup(!!info && !info.models.demucs);
    render();
})();
