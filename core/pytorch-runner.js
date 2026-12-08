// Spawns core/pytorch-worker.py and exposes the same { provider, runCore, release } contract
// as createDnrRunner so Demucs DnR separation shares STFT/iSTFT, cache, and export logic.
const path = require('path');
const { spawn } = require('child_process');

/**
 * Byte queue over a list of chunks: stdout arrives in ~64 KB pieces while one reply is ~46 MB,
 * so re-concatenating the whole buffer per chunk would copy gigabytes per segment.
 */
function createByteQueue() {
    const chunks = [];
    let head = 0; // read offset into chunks[0]
    let length = 0;
    const peekUInt32LE = (at) => {
        const bytes = Buffer.allocUnsafe(4);
        copyInto(bytes, at, 4);
        return bytes.readUInt32LE(0);
    };
    // Copies `n` bytes starting `skip` bytes into the queue, without consuming them.
    function copyInto(target, skip, n) {
        let written = 0;
        let pos = head + skip;
        for (let i = 0; i < chunks.length && written < n; i++) {
            const chunk = chunks[i];
            if (pos >= chunk.length) { pos -= chunk.length; continue; }
            const count = Math.min(chunk.length - pos, n - written);
            chunk.copy(target, written, pos, pos + count);
            written += count;
            pos = 0;
        }
    }
    function consume(n) {
        length -= n;
        let remaining = n;
        while (remaining > 0) {
            const available = chunks[0].length - head;
            if (remaining < available) { head += remaining; return; }
            remaining -= available;
            chunks.shift();
            head = 0;
        }
    }
    return {
        get length() { return length; },
        push(chunk) { if (chunk.length) { chunks.push(chunk); length += chunk.length; } },
        peekUInt32LE,
        /** Removes and returns the next `n` bytes as one Buffer (a single copy). */
        take(n) {
            const out = Buffer.from(new ArrayBuffer(n)); // own, aligned buffer for Float32Array views
            copyInto(out, 0, n);
            consume(n);
            return out;
        },
        /** Index of `byte` from the read position, or -1. */
        indexOf(byte) {
            let base = 0;
            for (let i = 0; i < chunks.length; i++) {
                const start = i === 0 ? head : 0;
                const at = chunks[i].indexOf(byte, start);
                if (at !== -1) return base + at - start;
                base += chunks[i].length - start;
            }
            return -1;
        },
    };
}

/**
 * Python cannot read inside app.asar: the packaged build unpacks the worker script to
 * app.asar.unpacked (package.json asarUnpack), so point there. Works with \ and / separators.
 */
function workerScriptPath(dir = __dirname) {
    const parts = path.join(dir, 'pytorch-worker.py').split(/[\\/]/);
    const i = parts.indexOf('app.asar');
    if (i !== -1) parts[i] = 'app.asar.unpacked';
    return parts.join(path.sep);
}

const toFloat32 =(buf) => new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);

function createPyTorchDnrRunner(modelPath, { pythonPath, log = () => {} } = {}) {
    if (!pythonPath) {
        return Promise.reject(new Error('Chưa cài đặt PyTorch CUDA. Vào Cài đặt để tải PyTorch CUDA trước.'));
    }

    return new Promise((resolve, reject) => {
        const workerScript = workerScriptPath();
        const child = spawn(pythonPath, [workerScript, modelPath], {
            windowsHide: true,
            stdio: ['pipe', 'pipe', 'pipe'],
        });

        let ready = false;
        let exited = null;
        let stderr = '';
        const stdout = createByteQueue();
        // Requests are written in order and the worker answers in order, so replies match FIFO.
        // Several segments may be queued in the pipe: the worker reads the next one as soon as it
        // has sent a reply, so the GPU never waits on this process.
        const pending = [];

        const failAll = (err) => {
            while (pending.length > 0) pending.shift().reject(err);
        };

        child.stderr.on('data', (chunk) => {
            stderr = (stderr + chunk.toString()).slice(-8000);
        });

        child.on('error', (err) => {
            exited = err;
            failAll(err);
            if (!ready) reject(err);
        });

        child.on('exit', (code) => {
            const err = new Error(`PyTorch CUDA worker exited (${code}): ${stderr.trim().split('\n').slice(-1)[0] || ''}`);
            exited = err;
            failAll(err);
            if (!ready) reject(err);
        });
        child.stdin.on('error', () => {}); // reported through 'exit'

        const runCore = (mix, mag) => new Promise((res, rej) => {
            if (exited) { rej(exited); return; }
            pending.push({ resolve: res, reject: rej });
            const hdr = Buffer.allocUnsafe(8);
            hdr.writeUInt32LE(mix.byteLength, 0);
            hdr.writeUInt32LE(mag.byteLength, 4);
            child.stdin.write(hdr);
            child.stdin.write(Buffer.from(mix.buffer, mix.byteOffset, mix.byteLength));
            child.stdin.write(Buffer.from(mag.buffer, mag.byteOffset, mag.byteLength));
        });

        const release = async () => {
            try { child.stdin.end(Buffer.alloc(8, 0)); } catch (_) {}
            const timer = setTimeout(() => {
                try { child.kill(); } catch (_) {}
            }, 1500);
            if (timer.unref) timer.unref();
        };

        child.stdout.on('data', (chunk) => {
            stdout.push(chunk);

            if (!ready) {
                const nl = stdout.indexOf(10);
                if (nl === -1) return;
                const line = stdout.take(nl + 1).toString('utf8').trim();
                if (!line.startsWith('READY|')) return;
                const [, provider, gpuName] = line.split('|');
                ready = true;
                log(`Stem separation runtime: PyTorch CUDA (${gpuName || provider})`);
                resolve({ provider: 'cuda', runCore, release });
            }

            while (pending.length > 0 && stdout.length >= 8) {
                const specLen = stdout.peekUInt32LE(0);
                const timeLen = stdout.peekUInt32LE(4);
                if (stdout.length < 8 + specLen + timeLen) break;
                stdout.take(8);
                const spec = toFloat32(stdout.take(specLen));
                const time = toFloat32(stdout.take(timeLen));
                pending.shift().resolve({ spec, time });
            }
        });
    });
}

module.exports = { createPyTorchDnrRunner, createByteQueue, workerScriptPath };
