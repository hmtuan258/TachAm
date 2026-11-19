// Cancelable process runner (from ClipForge main/stem-separation-worker.js): several ffmpeg
// processes can run at once; cancel() kills all of them and makes later runs fail.
const { spawn } = require('child_process');

const CANCELLED = 'Stem separation cancelled.';

function createCommandRunner() {
    let cancelled = false;
    const active = new Set();
    const run = (command, args) => new Promise((resolve, reject) => {
        if (cancelled) {
            reject(new Error(CANCELLED));
            return;
        }
        const child = spawn(command, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
        active.add(child);
        let stderr = '';
        child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
        child.on('error', (error) => {
            active.delete(child);
            reject(error);
        });
        child.on('close', (code) => {
            active.delete(child);
            if (cancelled) reject(new Error(CANCELLED));
            else if (code === 0) resolve();
            else reject(new Error(`${command.split(/[\\/]/).pop()} exited with code ${code}: ${stderr.trim().split('\n').slice(-1)[0] || ''}`));
        });
    });
    return {
        run,
        cancel() {
            cancelled = true;
            active.forEach((child) => { try { child.kill(); } catch (_) { } });
        },
        isCancelled: () => cancelled,
        checkpoint: () => {
            if (cancelled) throw new Error(CANCELLED);
        },
    };
}

const isCancelError = (error) => String((error && error.message) || error).includes(CANCELLED);

module.exports = { CANCELLED, createCommandRunner, isCancelError };
