// Identity network through separateRawStereoFile at several overlaps: the "music" output must
// reproduce the input whatever the overlap (checks the overlap-add, not the model).
const fs = require('fs'); const os = require('os'); const path = require('path');
const dnr = require('../../core/stem-separation/demucs-dnr');
const SEG = dnr.DNR_SEGMENT_SAMPLES, PLANE = 4 * 2048 * 374;
const core = async (mix, mag) => { const spec = new Float32Array(3 * PLANE); spec.set(mag, 0); return { spec, time: new Float32Array(3 * 2 * SEG) }; };
(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-'));
  const n = Math.round(SEG * 3.5); const f = new Float32Array(n * 2);
  for (let i = 0; i < n; i++) { f[2 * i] = 0.3 * Math.sin(i * 0.031) + 0.1 * Math.sin(i * 0.17); f[2 * i + 1] = f[2 * i]; }
  fs.writeFileSync(path.join(dir, 'm.f32'), Buffer.from(f.buffer));
  for (const overlap of [0, 0.02, 0.05, 0.1]) {
    const outs = { music: path.join(dir, 'a'), sfx: path.join(dir, 'b'), speech: path.join(dir, 'c') };
    await dnr.separateRawStereoFile({ inputRawPath: path.join(dir, 'm.f32'), outputRawPaths: outs, runCore: core, overlap, workers: 0 });
    const o = new Float32Array(fs.readFileSync(outs.music).buffer.slice(0));
    let p = 0, e = 0; for (let i = 8192; i < n - 8192; i++) { p += f[2 * i] ** 2; e += (f[2 * i] - o[2 * i]) ** 2; }
    console.log(JSON.stringify({ overlap, segments: dnr.segmentOffsets(n, overlap).length, identitySnrDb: +(10 * Math.log10(p / e)).toFixed(1) }));
  }
  fs.rmSync(dir, { recursive: true, force: true });
})();
