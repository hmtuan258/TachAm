// The only changes TachAm makes to the stem-separation code copied from ClipForge
// (utils/stem-separation/*). sync-from-clipforge.js re-applies them after copying and stops
// if one no longer matches, so upstream changes are never silently dropped or mangled.
//   - ONNX session options (thread counts) go from the job down to InferenceSession.create
//   - ensureSeparatedStems takes the DSP worker count, session options and the Demucs segment
//     overlap (TachAm's "Nhanh" mode), with stems cached per overlap
//   - own cache folder name
module.exports = [
    // core-session.js
    ['core-session.js', `async function createCoreSession(modelPath, { providers, log = () => {}, ort = null, inWorker = true }) {`,
        `async function createCoreSession(modelPath, { providers, log = () => {}, ort = null, inWorker = true, sessionOptions = {} }) {`],
    ['core-session.js', `return await createWorkerSession(modelPath, providers, log);`,
        `return await createWorkerSession(modelPath, providers, log, sessionOptions);`],
    ['core-session.js', `return createInlineSession(modelPath, providers, log, ort || require('onnxruntime-node'));`,
        `return createInlineSession(modelPath, providers, log, ort || require('onnxruntime-node'), sessionOptions);`],
    ['core-session.js', `function createWorkerSession(modelPath, providers, log) {`,
        `function createWorkerSession(modelPath, providers, log, sessionOptions = {}) {`],
    ['core-session.js', `{ workerData: { modelPath, providers } }`,
        `{ workerData: { modelPath, providers, sessionOptions } }`],
    ['core-session.js', `async function createInlineSession(modelPath, providers, log, ort) {`,
        `async function createInlineSession(modelPath, providers, log, ort, sessionOptions = {}) {`],
    ['core-session.js', `ort.InferenceSession.create(modelPath, { executionProviders: [provider] });`,
        `ort.InferenceSession.create(modelPath, { ...sessionOptions, executionProviders: [provider] });`],
    // core-worker.js
    ['core-worker.js', `// workerData: { modelPath, providers: ['dml', 'cpu'] }`,
        `// workerData: { modelPath, providers: ['dml', 'cpu'], sessionOptions? }`],
    ['core-worker.js', `ort.InferenceSession.create(workerData.modelPath, { executionProviders: [provider] });`,
        `ort.InferenceSession.create(workerData.modelPath, { ...(workerData.sessionOptions || {}), executionProviders: [provider] });`],
    // runners
    ...[['demucs-dnr.js', 'createDnrRunner'], ['kim-mdx.js', 'createKimRunner']].flatMap(([file, fn]) => [
        [file, `async function ${fn}(modelPath, { preferGpu = true, log = () => {}, ort = null, inWorker = true } = {}) {`,
            `async function ${fn}(modelPath, { preferGpu = true, log = () => {}, ort = null, inWorker = true, sessionOptions = {} } = {}) {`],
        [file, `createCoreSession(modelPath, { providers, log, ort, inWorker });`,
            `createCoreSession(modelPath, { providers, log, ort, inWorker, sessionOptions });`],
    ]),
    // index.js
    ['index.js', `log = () => {}, onProgress, checkpoint, preferGpu = true, engine = 'demucs', createRunner = null,\n}) {`,
        `log = () => {}, onProgress, checkpoint, preferGpu = true, engine = 'demucs', createRunner = null,\n    workers, sessionOptions = {}, overlap,\n}) {`],
    // A different segment overlap ("Nhanh") gives different stems: keep them under their own key.
    ['index.js', `    const key = buildStemCacheKey(inputPath, modelPath, { profile: def.profile });`,
        `    const profile = overlap === undefined ? def.profile : \`\${def.profile}|overlap=\${overlap}\`;\n    const key = buildStemCacheKey(inputPath, modelPath, { profile });`],
    ['index.js', `runner = await (createRunner || def.createRunner)(modelPath, { preferGpu, log });\n        await def.separate({ inputRawPath: mixRaw, outputRawPaths: stemRaw, runner, onProgress: reportProgress, checkpoint });`,
        `runner = await (createRunner || def.createRunner)(modelPath, { preferGpu, log, sessionOptions });\n        await def.separate({ inputRawPath: mixRaw, outputRawPaths: stemRaw, runner, onProgress: reportProgress, checkpoint, workers, ...(overlap === undefined ? {} : { overlap }) });`],
    ['index.js', ` * @param {Function} [params.createRunner] injectable for tests`,
        ` * @param {Function} [params.createRunner] injectable for tests\n * @param {number} [params.workers] DSP worker threads (default: dsp-pool's defaultPoolSize)\n * @param {object} [params.sessionOptions] ONNX Runtime session options (intraOpNumThreads, ...)\n * @param {number} [params.overlap] Demucs segment overlap (default 0.1); stems cached per overlap`],
    ['index.js', `const STEM_CACHE_DIRNAME = 'ClipForgeStemCache';`, `const STEM_CACHE_DIRNAME = 'TachAmStemCache';`],
];
