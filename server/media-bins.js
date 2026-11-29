'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

let resolvedFfmpeg = null;
let resolvedFfprobe = null;

function prependToPath(filePath) {
  if (!filePath || !path.isAbsolute(filePath)) return;
  const dir = path.dirname(filePath);
  const sep = process.platform === 'win32' ? ';' : ':';
  const parts = String(process.env.PATH || '').split(sep).filter(Boolean);
  if (!parts.includes(dir)) {
    process.env.PATH = [dir, ...parts].join(sep);
  }
}

function ensureExecutable(binPath) {
  if (!binPath || typeof binPath !== 'string') return false;
  try {
    if (!fs.existsSync(binPath)) return false;
    try {
      fs.accessSync(binPath, fs.constants.X_OK);
    } catch {
      fs.chmodSync(binPath, 0o755);
    }
    return true;
  } catch {
    return false;
  }
}

function commandWorks(cmd, arg = '-version') {
  try {
    const res = spawnSync(cmd, [arg], { timeout: 5000, stdio: 'ignore' });
    return res.status === 0;
  } catch {
    return false;
  }
}

function getFfmpegPath() {
  if (process.env.FFMPEG_PATH) return process.env.FFMPEG_PATH;
  if (resolvedFfmpeg) return resolvedFfmpeg;
  if (commandWorks('ffmpeg')) {
    resolvedFfmpeg = 'ffmpeg';
    return resolvedFfmpeg;
  }
  try {
    const mod = require('ffmpeg-static-electron-v5');
    const p = typeof mod === 'string' ? mod : mod?.path;
    if (ensureExecutable(p) && commandWorks(p)) {
      resolvedFfmpeg = p;
      prependToPath(p);
      return resolvedFfmpeg;
    }
  } catch {}
  try {
    const mod = require('@ffmpeg-installer/ffmpeg');
    const p = typeof mod === 'string' ? mod : mod?.path;
    if (ensureExecutable(p) && commandWorks(p)) {
      resolvedFfmpeg = p;
      prependToPath(p);
      return resolvedFfmpeg;
    }
  } catch {}
  resolvedFfmpeg = 'ffmpeg';
  return resolvedFfmpeg;
}

function getFfprobePath() {
  if (process.env.FFPROBE_PATH) return process.env.FFPROBE_PATH;
  if (resolvedFfprobe) return resolvedFfprobe;
  if (commandWorks('ffprobe')) {
    resolvedFfprobe = 'ffprobe';
    return resolvedFfprobe;
  }
  try {
    const mod = require('@ffprobe-installer/ffprobe');
    const p = typeof mod === 'string' ? mod : mod?.path;
    if (ensureExecutable(p) && commandWorks(p)) {
      resolvedFfprobe = p;
      prependToPath(p);
      return resolvedFfprobe;
    }
  } catch {}
  resolvedFfprobe = 'ffprobe';
  return resolvedFfprobe;
}

// Eagerly resolve on require so process.env.PATH includes bundled ffmpeg/ffprobe directories
getFfmpegPath();
getFfprobePath();

module.exports = { getFfmpegPath, getFfprobePath };
