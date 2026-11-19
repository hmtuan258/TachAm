const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// Bump when the concat encode settings change so old cached files are not reused.
const BG_MUSIC_CONCAT_PROFILE = 'concat-aac-192k-v1';
const BG_MUSIC_CACHE_DIRNAME = 'ClipForgeBgMusicCache';
const DEFAULT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_MAX_BYTES = 1024 * 1024 * 1024;
const STALE_TEMP_MS = 60 * 60 * 1000;

function resolveBgMusicCacheDir(baseTempDir) {
  return path.join(baseTempDir, BG_MUSIC_CACHE_DIRNAME);
}

/**
 * Cache key for a concatenated background track: ordered source paths plus each
 * file's size and mtime (so editing or replacing an mp3 invalidates the entry),
 * plus the encode profile.
 */
function buildBgMusicCacheKey(trackPaths, statFn = fs.statSync) {
  const tracks = trackPaths.map((trackPath) => {
    const stat = statFn(trackPath);
    return { path: path.resolve(trackPath), size: stat.size, mtimeMs: Math.round(stat.mtimeMs) };
  });
  return crypto
    .createHash('sha1')
    .update(JSON.stringify({ profile: BG_MUSIC_CONCAT_PROFILE, tracks }))
    .digest('hex');
}

function buildBgMusicConcatArgs(trackPaths, outputPath) {
  const args = ['-y'];
  for (const trackPath of trackPaths) {
    args.push('-i', trackPath.replace(/\\/g, '/'));
  }
  const inputs = trackPaths.map((_, idx) => `[${idx}:a]`).join('');
  args.push(
    '-filter_complex', `${inputs}concat=n=${trackPaths.length}:v=0:a=1[outa]`,
    '-map', '[outa]', '-c:a', 'aac', '-b:a', '192k',
    outputPath
  );
  return args;
}

function getBgMusicCachePaths(cacheDir, key, taskId) {
  return {
    finalPath: path.join(cacheDir, `${key}.m4a`),
    // Encode to a per-task temp name and rename when complete, so a cancelled or
    // concurrent render never leaves or reads a half-written cache entry.
    tempPath: path.join(cacheDir, `${key}.tmp-${String(taskId || 'task').replace(/[^A-Za-z0-9_-]/g, '_')}.m4a`),
  };
}

/**
 * Removes stale temp files, entries older than maxAgeMs, then the oldest entries until
 * the cache fits in maxBytes. Never removes keepPath. Errors are ignored (best effort).
 */
function pruneBgMusicCache(cacheDir, {
  now = Date.now(),
  maxAgeMs = DEFAULT_MAX_AGE_MS,
  maxBytes = DEFAULT_MAX_BYTES,
  keepPath = null,
} = {}) {
  let entries = [];
  try {
    entries = fs.readdirSync(cacheDir).map((name) => {
      const fullPath = path.join(cacheDir, name);
      try {
        const stat = fs.statSync(fullPath);
        return stat.isFile() ? { fullPath, name, size: stat.size, mtimeMs: stat.mtimeMs } : null;
      } catch {
        return null;
      }
    }).filter(Boolean);
  } catch {
    return { removed: [] };
  }

  const keep = keepPath ? path.resolve(keepPath) : null;
  const removed = [];
  const remove = (entry) => {
    try {
      fs.unlinkSync(entry.fullPath);
      removed.push(entry.name);
      return true;
    } catch {
      return false;
    }
  };

  const remaining = [];
  for (const entry of entries) {
    if (keep && path.resolve(entry.fullPath) === keep) {
      remaining.push(entry);
      continue;
    }
    const age = now - entry.mtimeMs;
    const isTemp = entry.name.includes('.tmp-');
    if ((isTemp && age > STALE_TEMP_MS) || (!isTemp && age > maxAgeMs)) {
      if (remove(entry)) continue;
    }
    remaining.push(entry);
  }

  let total = remaining.reduce((sum, entry) => sum + entry.size, 0);
  const oldestFirst = remaining
    .filter((entry) => !(keep && path.resolve(entry.fullPath) === keep) && !entry.name.includes('.tmp-'))
    .sort((a, b) => a.mtimeMs - b.mtimeMs);
  for (const entry of oldestFirst) {
    if (total <= maxBytes) break;
    if (remove(entry)) total -= entry.size;
  }

  return { removed };
}

module.exports = {
  BG_MUSIC_CONCAT_PROFILE,
  resolveBgMusicCacheDir,
  buildBgMusicCacheKey,
  buildBgMusicConcatArgs,
  getBgMusicCachePaths,
  pruneBgMusicCache,
};
