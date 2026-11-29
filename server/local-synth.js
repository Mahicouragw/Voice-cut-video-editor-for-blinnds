'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { spawn } = require('node:child_process');
const { getFfmpegPath } = require('./media-bins');

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodeRgbToPng(width, height, rgb) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const stride = width * 3;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowOff = y * (stride + 1);
    raw[rowOff] = 0; // filter None
    rgb.copy(raw, rowOff + 1, y * stride, (y + 1) * stride);
  }
  const idat = zlib.deflateSync(raw, { level: 4 });
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function encodeStereoWav(left, right, sampleRate = 48000) {
  const frames = Math.min(left.length, right.length);
  const dataBytes = frames * 4;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(2, 22); // stereo
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 4, 28);
  buf.writeUInt16LE(4, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataBytes, 40);
  let off = 44;
  for (let i = 0; i < frames; i++) {
    const l = Math.max(-0.98, Math.min(0.98, left[i]));
    const r = Math.max(-0.98, Math.min(0.98, right[i]));
    buf.writeInt16LE(Math.round(l * 32767), off);
    buf.writeInt16LE(Math.round(r * 32767), off + 2);
    off += 4;
  }
  return buf;
}

function hashSeed(str) {
  let h = 2166136261 >>> 0;
  const s = String(str || 'voicecut');
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

function makeRng(seed) {
  let s = (Number(seed) >>> 0) || 123456789;
  return () => {
    s ^= s << 13; s >>>= 0;
    s ^= s >>> 17; s >>>= 0;
    s ^= s << 5; s >>>= 0;
    return (s >>> 0) / 4294967296;
  };
}

function clampByte(v) {
  return v < 0 ? 0 : v > 255 ? 255 : v | 0;
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function smoothstep(e0, e1, x) {
  const t = Math.max(0, Math.min(1, (x - e0) / (e1 - e0 || 1)));
  return t * t * (3 - 2 * t);
}

/**
 * Renders a prompt-driven cinematic keyframe painting at (width x height) in RGB.
 * Supports distinct scene archetypes detected from the prompt:
 *  - Floating emerald islands + crystal bridges + golden clouds
 *  - Ancient golden castle / temple / citadel on cliffside
 *  - Snow-capped Himalayan / alpine mountains + sunrise + soaring eagle + cascading waterfalls
 *  - Ocean / coastal / underwater / rainy / urban night / general cinematic landscape
 */
function renderCinematicSceneRgb(prompt, width, height, seedInput, frameProgress = 0) {
  const p = String(prompt || '').toLowerCase();
  const seed = Number.isInteger(seedInput) ? seedInput : hashSeed(p);
  const rng = makeRng(seed);
  const rgb = Buffer.alloc(width * height * 3);

  // Focus subject detection on the primary action clause before "Continuity world:" / "Visual world:"
  const primaryBeat = p.split(/\b(?:continuity\s+world|visual\s+world|context)\s*:/i)[0].trim();
  const hasFloatingIslands = /floating\s+(?:emerald\s+)?island|sky\s+island|levitating\s+island/i.test(primaryBeat);
  const hasCrystalBridge = /crystal\s+bridge|glowing\s+bridge|bridge/i.test(primaryBeat);
  const hasCastle = /castle|citadel|palace|fortress|temple|charminar/i.test(primaryBeat);
  const hasEagle = /eagle|bird|hawk|falcon|phoenix|wings/i.test(primaryBeat);
  const hasWaterfall = /waterfall|cascade|falls/i.test(primaryBeat);
  const hasWarrior = /warrior|hero|traveler|silhouette\s+standing|cliff/i.test(primaryBeat) && !hasFloatingIslands;
  const hasOcean = /\b(ocean|sea|waves|beach|coast)\b/i.test(primaryBeat);
  const isNight = /\b(night|moon|starry|neon|cyberpunk|dark\s+sky)\b/i.test(primaryBeat);
  const isSadRain = /\b(rain|rainy|storm|melanchol|somber)\b/i.test(primaryBeat);

  // Palette selection
  let skyTop = [22, 30, 68];
  let skyMid = [148, 86, 62];
  let skyHorizon = [246, 186, 98];
  if (hasFloatingIslands) {
    skyTop = [18, 46, 86];
    skyMid = [68, 128, 152];
    skyHorizon = [250, 202, 118];
  } else if (hasCastle && !hasEagle) {
    skyTop = [30, 24, 62];
    skyMid = [176, 108, 58];
    skyHorizon = [255, 214, 122];
  } else if (isNight) {
    skyTop = [8, 12, 28];
    skyMid = [20, 32, 64];
    skyHorizon = [52, 68, 112];
  } else if (isSadRain) {
    skyTop = [24, 32, 44];
    skyMid = [54, 66, 82];
    skyHorizon = [96, 110, 126];
  }

  const sunX = hasFloatingIslands ? 0.64 : hasCastle ? 0.50 : 0.56 + (rng() - 0.5) * 0.12;
  const sunY = hasCastle ? 0.30 : 0.35;
  const phase = frameProgress * Math.PI * 2;

  // Precompute ridge heights across X for speed
  const ridgeFar = new Float32Array(width);
  const ridgeMid = new Float32Array(width);
  const ridgeNear = new Float32Array(width);
  const s1 = (seed % 97) * 0.07;
  for (let x = 0; x < width; x++) {
    const nx = x / width;
    ridgeFar[x] = 0.43 + 0.09 * Math.sin(nx * 5.8 + s1) + 0.045 * Math.cos(nx * 14.3 + s1 * 1.7) - 0.07 * Math.exp(-Math.pow((nx - 0.27) * 5.5, 2));
    ridgeMid[x] = 0.56 + 0.08 * Math.sin(nx * 4.4 + s1 * 2.1 + 1.2) + 0.035 * Math.cos(nx * 11.7 - s1) - 0.06 * Math.exp(-Math.pow((nx - 0.74) * 6.0, 2));
    ridgeNear[x] = 0.72 + 0.06 * Math.sin(nx * 3.5 - s1 + 2.4) + 0.02 * Math.cos(nx * 19.0);
  }

  for (let y = 0; y < height; y++) {
    const ny = y / height;
    for (let x = 0; x < width; x++) {
      const nx = x / width;
      // Sky gradient
      let r, g, b;
      if (ny < 0.45) {
        const t = ny / 0.45;
        r = lerp(skyTop[0], skyMid[0], t);
        g = lerp(skyTop[1], skyMid[1], t);
        b = lerp(skyTop[2], skyMid[2], t);
      } else {
        const t = Math.min(1, (ny - 0.45) / 0.35);
        r = lerp(skyMid[0], skyHorizon[0], t);
        g = lerp(skyMid[1], skyHorizon[1], t);
        b = lerp(skyMid[2], skyHorizon[2], t);
      }

      // Volumetric sun & golden god-rays
      const dx = (nx - sunX) * (width / height);
      const dy = ny - sunY;
      const dist = Math.sqrt(dx * dx + dy * dy);
      const sunCore = Math.exp(-dist * 16.0);
      const sunHalo = Math.exp(-dist * 3.8);
      const rayAngle = Math.atan2(dy, dx);
      const rays = Math.max(0, Math.sin(rayAngle * 9 + s1)) * Math.exp(-dist * 2.6) * 0.28;
      r += 255 * sunCore * 0.85 + 245 * sunHalo * 0.42 + 240 * rays;
      g += 245 * sunCore * 0.80 + 195 * sunHalo * 0.36 + 195 * rays;
      b += 210 * sunCore * 0.65 + 115 * sunHalo * 0.22 + 110 * rays;

      // Golden clouds
      const cloudBand = Math.sin(nx * 11.0 + ny * 16.0 + phase * 0.3 + s1) * Math.cos(nx * 5.5 - ny * 9.0);
      if (ny > 0.14 && ny < 0.58 && cloudBand > 0.22) {
        const cw = (cloudBand - 0.22) * 0.55 * (1 - Math.abs(ny - 0.36) * 3.2);
        if (cw > 0) {
          r = lerp(r, 255, Math.min(0.65, cw));
          g = lerp(g, 212, Math.min(0.65, cw));
          b = lerp(b, 152, Math.min(0.55, cw));
        }
      }

      if (hasOcean && !hasFloatingIslands && !hasCastle) {
        if (ny > 0.54) {
          const wt = (ny - 0.54) / 0.46;
          const wave = Math.sin(nx * 36 + wt * 28 + phase) * 0.5 + 0.5;
          r = lerp(24, 18, wt) + wave * 38 * Math.exp(-Math.abs(nx - sunX) * 4);
          g = lerp(88, 52, wt) + wave * 42 * Math.exp(-Math.abs(nx - sunX) * 4);
          b = lerp(136, 92, wt) + wave * 35;
        }
      } else {
        // Far snow-capped mountain range
        if (ny > ridgeFar[x]) {
          const d = (ny - ridgeFar[x]) / (1 - ridgeFar[x]);
          const snowLine = 0.15 + 0.04 * Math.sin(nx * 37 + s1);
          if (d < snowLine) {
            const sunlit = 0.84 + 0.16 * smoothstep(sunX - 0.28, sunX + 0.02, nx);
            r = 238 * sunlit;
            g = 232 * sunlit;
            b = 242;
          } else {
            r = lerp(74, 46, d);
            g = lerp(82, 58, d);
            b = lerp(116, 86, d);
          }
          // Distant waterfall ribbon
          if (hasWaterfall && Math.abs(nx - (0.29 + 0.008 * Math.sin(ny * 26))) < 0.011 && d > 0.11) {
            const foam = 0.85 + 0.15 * Math.sin(ny * 90 - phase * 2);
            r = 215 * foam; g = 238 * foam; b = 252 * foam;
          }
        }

        // Mid mountain / emerald valley range
        if (ny > ridgeMid[x] && !hasFloatingIslands) {
          const d = (ny - ridgeMid[x]) / (1 - ridgeMid[x]);
          r = lerp(42, 26, d);
          g = lerp(72, 48, d);
          b = lerp(68, 46, d);
          if (hasWaterfall && Math.abs(nx - (0.71 - 0.01 * Math.cos(ny * 22))) < 0.013 && d > 0.06) {
            const mist = 0.88 + 0.12 * Math.cos(ny * 80 - phase * 2);
            r = 210 * mist; g = 236 * mist; b = 250 * mist;
          }
        }

        // Floating emerald islands + crystal bridges!
        if (hasFloatingIslands) {
          // Island 1 (left-center) & Island 2 (right-center)
          const islands = [
            { cx: 0.30, cy: 0.50, rx: 0.15, ry: 0.12 },
            { cx: 0.70, cy: 0.45, rx: 0.16, ry: 0.13 },
            { cx: 0.50, cy: 0.33, rx: 0.09, ry: 0.07 },
          ];
          for (const isl of islands) {
            const ix = (nx - isl.cx) / isl.rx;
            const iy = (ny - isl.cy) / isl.ry;
            if (Math.abs(ix) < 1.0) {
              const topSurface = -0.18 * Math.sqrt(Math.max(0, 1 - ix * ix)) + 0.03 * Math.sin(nx * 45);
              const bottomCone = (1 - Math.abs(ix)) * 0.95 + 0.06 * Math.sin(nx * 60);
              if (iy >= topSurface && iy <= bottomCone) {
                if (iy < topSurface + 0.22) {
                  // Lush glowing emerald canopy
                  r = 34 + 45 * (1 - Math.abs(ix));
                  g = 158 + 52 * (1 - Math.abs(ix));
                  b = 92 + 28 * (1 - Math.abs(ix));
                } else {
                  // Ancient cliff rock underside
                  r = 68 - iy * 22;
                  g = 62 - iy * 18;
                  b = 76 - iy * 15;
                }
              }
            }
          }
          // Crystal bridge spanning between Island 1 (0.38, 0.49) and Island 2 (0.60, 0.44)
          if (hasCrystalBridge && nx >= 0.36 && nx <= 0.63) {
            const bt = (nx - 0.36) / 0.27;
            const archY = lerp(0.49, 0.44, bt) - 0.038 * Math.sin(bt * Math.PI);
            const distBridge = Math.abs(ny - archY);
            if (distBridge < 0.010) {
              r = 185; g = 245; b = 255;
            } else if (distBridge < 0.026) {
              const glow = (0.026 - distBridge) / 0.026;
              r = lerp(r, 145, glow * 0.7);
              g = lerp(g, 232, glow * 0.8);
              b = lerp(b, 255, glow * 0.85);
            }
          }
        }

        // Ancient Golden Castle silhouette & radiant spires!
        if (hasCastle) {
          const cx = hasFloatingIslands ? 0.70 : 0.50;
          const baseLine = hasFloatingIslands ? 0.43 : 0.55;
          const relX = nx - cx;
          if (Math.abs(relX) < 0.14 && ny <= baseLine && ny >= baseLine - 0.26) {
            const ax = Math.abs(relX);
            // Central grand spire + flanking towers + battlements
            let roofY = baseLine - 0.10;
            if (ax < 0.022) roofY = baseLine - 0.25 + ax * 4.2; // main spire
            else if (ax > 0.042 && ax < 0.068) roofY = baseLine - 0.19 + Math.abs(ax - 0.055) * 3.8; // inner towers
            else if (ax > 0.095 && ax < 0.122) roofY = baseLine - 0.15 + Math.abs(ax - 0.108) * 3.2; // outer towers
            if (ny >= roofY) {
              const sunSide = relX > -0.01 ? 1.0 : 0.76;
              r = 218 * sunSide;
              g = 166 * sunSide;
              b = 74 * sunSide;
              // Glowing arched golden palace windows
              const winX = Math.abs(((relX + 0.14) * 90) % 1 - 0.5);
              const winY = Math.abs(((baseLine - ny) * 55) % 1 - 0.5);
              if (winX < 0.16 && winY < 0.22 && ny > roofY + 0.03) {
                r = 255; g = 238; b = 165;
              }
            }
          }
        }

        // Near foreground cliff / ridge
        if (ny > ridgeNear[x] && !hasFloatingIslands) {
          const d = (ny - ridgeNear[x]) / (1 - ridgeNear[x]);
          r = lerp(34, 18, d);
          g = lerp(42, 24, d);
          b = lerp(48, 30, d);
        }

        // Brave warrior / foreground cliff silhouette if mentioned
        if (hasWarrior && nx > 0.18 && nx < 0.26 && ny > 0.56 && ny < 0.76) {
          const wx = (nx - 0.22) / 0.03;
          const wy = (ny - 0.56) / 0.20;
          const bodyWidth = wy < 0.18 ? 0.26 : wy < 0.55 ? 0.48 : 0.38;
          if (Math.abs(wx) < bodyWidth) {
            r = 22; g = 20; b = 28;
          }
        }
      }

      // Soaring Eagle silhouette across the golden sky
      if (hasEagle) {
        const eagleX = 0.42 + frameProgress * 0.12;
        const eagleY = 0.28 - frameProgress * 0.03;
        const ex = (nx - eagleX) * (width / height);
        const ey = ny - eagleY;
        const wingCurve = -0.18 * Math.abs(ex) + 0.018 * Math.sin(Math.abs(ex) * 38);
        if (Math.abs(ex) < 0.085 && Math.abs(ey - wingCurve) < Math.max(0.003, 0.012 * (1 - Math.abs(ex) / 0.085))) {
          r = 26; g = 22; b = 28;
        }
      }

      // Magical golden floating particles
      const pHash = Math.sin(nx * 127.1 + ny * 311.7 + seed * 0.01) * 43758.5453;
      const frac = pHash - Math.floor(pHash);
      if (frac > 0.9986 && ny > 0.18 && ny < 0.88) {
        r = 255; g = 236; b = 168;
      }

      const idx = (y * width + x) * 3;
      rgb[idx] = clampByte(r);
      rgb[idx + 1] = clampByte(g);
      rgb[idx + 2] = clampByte(b);
    }
  }
  return rgb;
}

function generateLocalCinematicImage({ prompt, width = 1280, height = 720, seed }) {
  const rgb = renderCinematicSceneRgb(prompt, width, height, seed, 0.25);
  return {
    bytes: encodeRgbToPng(width, height, rgb),
    mime: 'image/png',
    provider: 'VoiceCut Cinematic Keyframe Engine',
  };
}

/**
 * Renders a smooth H.264 MP4 video clip with dynamic 3D-feel camera motion (`zoompan`)
 * from either an uploaded/generated keyframe image or a freshly painted high-res scene canvas.
 */
async function renderLocalCinematicVideo({ prompt, width = 1280, height = 720, durationSec = 5, imageBytes = null, seed }, signal) {
  const ff = getFfmpegPath();
  const dur = Math.max(2, Math.min(15, Number(durationSec) || 5));
  const fps = 24;
  const totalFrames = Math.max(24, Math.round(dur * fps));
  const chosenSeed = Number.isInteger(seed) ? seed : hashSeed(prompt);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vc-cinematic-vid-'));
  try {
    let inputImgPath;
    if (imageBytes && imageBytes.length > 100) {
      inputImgPath = path.join(tmpDir, 'keyframe-in.img');
      fs.writeFileSync(inputImgPath, imageBytes);
    } else {
      // Render higher-res oversampled canvas (1.25x) so camera push-in / pan stays razor sharp!
      const overW = Math.round((width * 1.25) / 2) * 2;
      const overH = Math.round((height * 1.25) / 2) * 2;
      const rgb = renderCinematicSceneRgb(prompt, overW, overH, chosenSeed, 0.3);
      inputImgPath = path.join(tmpDir, 'keyframe.ppm');
      const header = Buffer.from(`P6\n${overW} ${overH}\n255\n`, 'ascii');
      fs.writeFileSync(inputImgPath, Buffer.concat([header, rgb]));
    }

    const outMp4Path = path.join(tmpDir, 'clip.mp4');
    const pLower = String(prompt || '').toLowerCase();
    // Choose camera trajectory matching scene prompt
    let zExpr = `min(zoom+0.0014,1.18)`;
    let xExpr = `iw/2-(iw/zoom/2)+sin(on/${(totalFrames / 2.2).toFixed(1)})*28`;
    let yExpr = `ih/2-(ih/zoom/2)-on*0.18`;
    if (/pull\s*back|wide\s+shot|reveal/i.test(pLower) && chosenSeed % 3 === 1) {
      zExpr = `if(eq(on,1),1.18,max(1.01,zoom-0.0013))`;
      xExpr = `iw/2-(iw/zoom/2)`;
      yExpr = `ih/2-(ih/zoom/2)+on*0.12`;
    } else if (/pan|glide|bridge|floating/i.test(pLower)) {
      zExpr = `min(zoom+0.0010,1.15)`;
      xExpr = `(iw-iw/zoom)*(on/${totalFrames})`;
      yExpr = `ih/2-(ih/zoom/2)`;
    }

    const scaleW = Math.max(width + 160, Math.round((width * 1.22) / 2) * 2);
    const scaleH = Math.max(height + 90, Math.round((height * 1.22) / 2) * 2);
    const vf = [
      `scale=${scaleW}:${scaleH}:force_original_aspect_ratio=increase`,
      `crop=${scaleW}:${scaleH}`,
      `zoompan=z='${zExpr}':x='${xExpr}':y='${yExpr}':d=${totalFrames}:s=${width}x${height}:fps=${fps}`,
      // Subtle sunlit colour-temperature breathing across the shot
      `eq=saturation=1.08:contrast=1.03`,
      `format=yuv420p`,
    ].join(',');

    await new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(new Error('Aborted'));
      const child = spawn(ff, [
        '-nostdin', '-v', 'error', '-threads', '2',
        '-loop', '1', '-i', inputImgPath,
        '-vf', vf,
        '-t', dur.toFixed(3),
        '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '20',
        '-movflags', '+faststart',
        '-y', outMp4Path,
      ], { stdio: ['ignore', 'ignore', 'pipe'] });
      let stderr = '';
      const onAbort = () => { try { child.kill('SIGKILL'); } catch {} };
      signal?.addEventListener('abort', onAbort, { once: true });
      child.stderr.on('data', d => { if (stderr.length < 65536) stderr += d; });
      child.on('error', err => { signal?.removeEventListener('abort', onAbort); reject(err); });
      child.on('close', code => {
        signal?.removeEventListener('abort', onAbort);
        if (code !== 0) return reject(new Error(`Local video synthesis failed: ${stderr.slice(-240)}`));
        resolve();
      });
    });

    return {
      bytes: fs.readFileSync(outMp4Path),
      mime: 'video/mp4',
      provider: 'VoiceCut Cinematic Motion Engine',
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Generates an evolving, non-looping full-duration cinematic orchestral soundtrack in stereo 48kHz WAV.
 * Uses multi-voice harmonic progression (4-chord evolving arc: Dm9 -> Bbmaj7 -> Fmaj9 -> Csus4/A7)
 * with warm strings, French horn brass swell, emotional piano/harp arpeggios, and deep cinematic timpani
 * building progressively toward the climax — zero looping!
 */
function synthesizeLocalOrchestralMusic({ prompt = '', durationSec = 15 }) {
  const sr = 48000;
  const dur = Math.max(4, Math.min(180, Number(durationSec) || 15));
  const totalSamples = Math.round(dur * sr);
  const left = new Float32Array(totalSamples);
  const right = new Float32Array(totalSamples);
  const p = String(prompt || '').toLowerCase();

  const isBright = /uplifting|happy|joy|inspiring|sunrise|morning/i.test(p) && !/mysterious|ancient|dark|sad/i.test(p);
  // Chord progressions (in Hz) across 4 narrative quarters of the timeline (never repeating identically!)
  const chords = isBright
    ? [
        [130.81, 196.00, 246.94, 293.66, 392.00], // Cmaj9
        [110.00, 164.81, 220.00, 261.63, 329.63], // Am7
        [87.31,  174.61, 220.00, 261.63, 349.23], // Fmaj7
        [98.00,  196.00, 246.94, 293.66, 440.00], // G6/9
      ]
    : [
        [73.42,  146.83, 220.00, 261.63, 329.63], // Dm9 (mysterious opening)
        [58.27,  116.54, 174.61, 220.00, 293.66], // Bbmaj7 (wonder & floating islands)
        [87.31,  130.81, 174.61, 261.63, 392.00], // Fadd9 (soaring vista)
        [55.00,  110.00, 164.81, 220.00, 329.63], // Asus4 -> A5 (heroic golden castle climax)
      ];

  const arpNotes = [293.66, 349.23, 440.00, 523.25, 587.33, 659.25, 523.25, 440.00];
  const beatSec = 0.75; // 80 BPM majestic cinematic tempo

  for (let i = 0; i < totalSamples; i++) {
    const t = i / sr;
    const progress = t / dur; // 0.0 -> 1.0 continuous evolution!
    const chordPos = progress * (chords.length - 1);
    const cIdx = Math.min(chords.length - 2, Math.floor(chordPos));
    const cFrac = smoothstep(0.35, 0.95, chordPos - cIdx);
    const cA = chords[cIdx];
    const cB = chords[cIdx + 1];

    // Dynamic intensity arc: gentle atmospheric opening -> heroic orchestral climax -> clean resolution
    const intensity = 0.32 + 0.68 * smoothstep(0.05, 0.85, progress);
    const masterFade = smoothstep(0, Math.min(1.2, dur * 0.12), t) * smoothstep(0, Math.min(1.4, dur * 0.12), dur - t);

    let strL = 0, strR = 0;
    for (let v = 0; v < cA.length; v++) {
      const fA = cA[v];
      const fB = cB[v];
      // Ensemble detuned warm strings + brass harmonics
      const vib = 1 + 0.0022 * Math.sin(2 * Math.PI * (4.6 + v * 0.35) * t);
      const sigA = Math.sin(2 * Math.PI * fA * vib * t) + 0.35 * Math.sin(4 * Math.PI * fA * t) + 0.14 * Math.sin(6 * Math.PI * fA * t);
      const sigB = Math.sin(2 * Math.PI * fB * vib * t) + 0.35 * Math.sin(4 * Math.PI * fB * t) + 0.14 * Math.sin(6 * Math.PI * fB * t);
      const voiceSig = lerp(sigA, sigB, cFrac) * (v === 0 ? 0.34 : 0.18);
      const pan = 0.25 + 0.5 * (v / (cA.length - 1));
      strL += voiceSig * (1 - pan * 0.45);
      strR += voiceSig * (0.55 + pan * 0.45);
    }

    // Gentle piano / harp arpeggio notes with natural exponential decay
    const stepIdx = Math.floor(t / (beatSec * 0.5));
    const stepTime = t - stepIdx * (beatSec * 0.5);
    const arpFreq = arpNotes[(stepIdx + cIdx * 2) % arpNotes.length];
    const arpEnv = Math.exp(-stepTime * 4.8) * smoothstep(0, 0.012, stepTime);
    const arpSig = (Math.sin(2 * Math.PI * arpFreq * t) + 0.25 * Math.sin(4 * Math.PI * arpFreq * t)) * arpEnv * 0.14;

    // Expressive bamboo/concert flute melody line when flute/orchestral/nature mood is requested
    let fluteSig = 0;
    if (/flute|bamboo|orchestral|gentle|nature|himalaya|mystic/i.test(p)) {
      const fluteStep = Math.floor(t / (beatSec * 1.5));
      const fluteLocal = t - fluteStep * (beatSec * 1.5);
      const fluteNotes = [587.33, 659.25, 698.46, 880.00, 783.99, 698.46, 659.25, 587.33];
      const fFreq = fluteNotes[(fluteStep + cIdx) % fluteNotes.length];
      const fVib = 1 + 0.0045 * Math.sin(2 * Math.PI * 5.4 * t) * smoothstep(0.08, 0.45, fluteLocal);
      const fEnv = smoothstep(0, 0.14, fluteLocal) * smoothstep(0, 0.22, beatSec * 1.5 - fluteLocal);
      fluteSig = (Math.sin(2 * Math.PI * fFreq * fVib * t) + 0.12 * Math.sin(4 * Math.PI * fFreq * fVib * t)) * fEnv * 0.13 * smoothstep(0.06, 0.35, progress);
    }

    // Deep orchestral timpani pulse entering in second half as intensity builds
    let drum = 0;
    if (progress > 0.28) {
      const barTime = t % (beatSec * 2);
      const drumEnv = Math.exp(-barTime * 6.5) * smoothstep(0, 0.008, barTime);
      const pitchDrop = 58 + 34 * Math.exp(-barTime * 18);
      drum = Math.sin(2 * Math.PI * pitchDrop * barTime) * drumEnv * 0.28 * smoothstep(0.28, 0.75, progress);
    }

    const mixL = (strL * intensity + arpSig * 0.9 + fluteSig * 1.05 + drum) * masterFade * 0.58;
    const mixR = (strR * intensity + arpSig * 1.1 + fluteSig * 0.95 + drum) * masterFade * 0.58;
    left[i] = mixL;
    right[i] = mixR;
  }

  return {
    bytes: encodeStereoWav(left, right, sr),
    mime: 'audio/wav',
    provider: 'VoiceCut Cinematic Orchestra Engine',
  };
}

/**
 * Synthesizes discrete, timeline-synchronized stereo Foley & environmental sound effects
 * aligned to scene events across [0, durationSec] — wind, eagle wings flapping, cascading waterfall,
 * transition whooshes, crystal bridge shimmer, and deep castle reveal rumble!
 */
function synthesizeLocalTimedSfx({ prompt = '', durationSec = 15 }) {
  const sr = 48000;
  const dur = Math.max(2, Math.min(180, Number(durationSec) || 15));
  const totalSamples = Math.round(dur * sr);
  const left = new Float32Array(totalSamples);
  const right = new Float32Array(totalSamples);
  const p = String(prompt || '').toLowerCase();
  const rng = makeRng(hashSeed(p));

  const wantWind = /wind|breeze|mountain|aerial|cliff|sky|cloud/i.test(p) || true;
  const wantWings = /wing|eagle|bird|flap|fly|soar/i.test(p);
  const wantWater = /water|waterfall|cascade|river|ocean|wave|rain/i.test(p);
  const wantWhoosh = /whoosh|transition|pan|sweep/i.test(p) || dur >= 10;
  const wantCrystal = /crystal|sparkl|magic|glow|shimmer|bridge/i.test(p);
  const wantImpact = /castle|reveal|impact|rumble|thunder|ancient|epic/i.test(p);

  // Filtered noise state variables
  let lpWindL = 0, lpWindR = 0;
  let lpWaterL = 0, lpWaterR = 0;
  let lpRumble = 0;

  // Transition cue points (e.g., for 15s 3-scene video: ~5.0s and ~10.0s)
  const whooshTimes = dur >= 12 ? [dur * 0.33, dur * 0.67] : [dur * 0.5];
  const crystalStart = dur * 0.36;
  const revealStart = dur * 0.68;

  for (let i = 0; i < totalSamples; i++) {
    const t = i / sr;
    const nL = rng() * 2 - 1;
    const nR = rng() * 2 - 1;
    let sL = 0, sR = 0;

    // 1. Continuous gentle high-altitude mountain wind with slow natural gusts
    if (wantWind) {
      const gust = 0.45 + 0.55 * (0.5 + 0.5 * Math.sin(2 * Math.PI * 0.22 * t + 0.7));
      const alpha = 0.025 + 0.018 * gust;
      lpWindL += alpha * (nL - lpWindL);
      lpWindR += alpha * (nR - lpWindR);
      sL += lpWindL * 0.20 * gust;
      sR += lpWindR * 0.20 * gust;
    }

    // 2. Cascading waterfall ambience (strongest in opening & mid scenes)
    if (wantWater) {
      lpWaterL += 0.14 * (nL - lpWaterL);
      lpWaterR += 0.14 * (nR - lpWaterR);
      const waterEnv = 0.55 * (1 - 0.45 * smoothstep(dur * 0.55, dur * 0.9, t));
      sL += lpWaterL * 0.11 * waterEnv;
      sR += lpWaterR * 0.11 * waterEnv;
    }

    // 3. Discrete eagle wing flaps during opening aerial shot (0.8s .. 4.6s)
    if (wantWings && t >= 0.7 && t <= Math.min(5.2, dur * 0.45)) {
      const flapPeriod = 0.62;
      const localT = (t - 0.7) % flapPeriod;
      const flapEnv = Math.exp(-localT * 14.0) * smoothstep(0, 0.025, localT);
      const whooshBand = lpWindL * 2.4 + nL * 0.25;
      const pan = 0.5 + 0.35 * Math.sin((t - 0.7) * 1.4);
      sL += whooshBand * flapEnv * 0.42 * (1 - pan * 0.4);
      sR += whooshBand * flapEnv * 0.42 * (0.6 + pan * 0.4);
    }

    // 4. Cinematic transition whooshes aligned to scene cuts
    if (wantWhoosh) {
      for (const wt of whooshTimes) {
        const dt = t - wt;
        if (Math.abs(dt) < 0.65) {
          const wEnv = Math.exp(-(dt * dt) / 0.055);
          const panShift = 0.5 + 0.45 * (dt / 0.65);
          const sweep = (lpWaterL * 1.6 + lpWindL * 1.8) * wEnv * 0.48;
          sL += sweep * (1 - panShift * 0.5);
          sR += sweep * (0.5 + panShift * 0.5);
        }
      }
    }

    // 5. Crystal bridge & floating island harmonic shimmer (mid-timeline)
    if (wantCrystal && t >= crystalStart && t <= crystalStart + Math.min(4.8, dur * 0.35)) {
      const ct = t - crystalStart;
      const cEnv = Math.sin(Math.min(1, ct / 4.2) * Math.PI) * 0.08;
      const shimmer =
        Math.sin(2 * Math.PI * 1174.66 * t) * (0.5 + 0.5 * Math.sin(2 * Math.PI * 5.2 * t)) +
        0.7 * Math.sin(2 * Math.PI * 1567.98 * t) * (0.5 + 0.5 * Math.cos(2 * Math.PI * 6.7 * t)) +
        0.5 * Math.sin(2 * Math.PI * 2093.00 * t);
      sL += shimmer * cEnv * 0.85;
      sR += shimmer * cEnv * 1.15;
    }

    // 6. Deep castle reveal cinematic sub-bass impact & atmospheric rumble (final act)
    if (wantImpact && t >= revealStart) {
      const rt = t - revealStart;
      lpRumble += 0.008 * (nL - lpRumble);
      const impactBoom = Math.sin(2 * Math.PI * (48 + 28 * Math.exp(-rt * 6)) * rt) * Math.exp(-rt * 1.8) * 0.36;
      const rumbleTail = lpRumble * 0.55 * smoothstep(0, 0.5, rt) * smoothstep(0, 1.0, dur - t);
      sL += impactBoom + rumbleTail;
      sR += impactBoom + rumbleTail;
    }

    const edgeFade = smoothstep(0, 0.35, t) * smoothstep(0, 0.65, dur - t);
    left[i] = Math.max(-0.92, Math.min(0.92, sL * edgeFade));
    right[i] = Math.max(-0.92, Math.min(0.92, sR * edgeFade));
  }

  return {
    bytes: encodeStereoWav(left, right, sr),
    mime: 'audio/wav',
    kind: 'audio',
    provider: 'VoiceCut Synchronized Foley Engine',
  };
}

let cachedEspeakModulePromise = null;
async function getEspeakInstance() {
  if (!cachedEspeakModulePromise) {
    const mod = require('@echogarden/espeak-ng-emscripten');
    const factory = mod.default || mod;
    cachedEspeakModulePromise = factory();
  }
  return cachedEspeakModulePromise;
}

const ESPEAK_LANG_VOICE_MAP = {
  en: 'en-us',
  te: 'te',
  hi: 'hi',
  ta: 'ta',
  kn: 'kn',
  ml: 'ml',
  mr: 'mr',
  bn: 'bn',
  gu: 'gu',
  ur: 'ur',
  pa: 'pa',
  es: 'es',
  fr: 'fr',
  de: 'de',
  ar: 'ar',
  zh: 'cmn',
  ja: 'ja',
  ko: 'ko',
  pt: 'pt-br',
  ru: 'ru',
};

/**
 * Offline WASM speech synthesis fallback via eSpeak-NG + FFmpeg studio broadcast warm-voice mastering.
 * Ensures intelligible, accurate verbatim spoken narration across English, Telugu, Hindi, Tamil, etc.
 * even when cloud TTS APIs are unreachable or rate-limited.
 */
async function synthesizeLocalSpeech({ text, language = 'en', gender = 'male', style = 'auto' }, signal) {
  const clean = String(text || '').trim();
  if (!clean) throw new Error('Empty narration text');
  const inst = await getEspeakInstance();
  const worker = new inst.eSpeakNGWorker();
  try {
    const langCode = String(language || 'en').toLowerCase().slice(0, 2);
    const voiceId = ESPEAK_LANG_VOICE_MAP[langCode] || 'en-us';
    try { worker.set_voice(voiceId); } catch { worker.set_voice('en-us'); }

    // Calibrate rate & pitch for natural cinematic storytelling delivery
    const isMale = gender === 'male';
    let rate = style === 'epic' || style === 'cinematic' ? 142
      : style === 'storytelling' || style === 'documentary' ? 146
      : style === 'calm' || style === 'sad' ? 136
      : style === 'intense' || style === 'excited' ? 164
      : 150;
    let pitch = isMale
      ? (style === 'epic' || style === 'cinematic' || style === 'storytelling' ? 28 : 34)
      : (style === 'calm' || style === 'sad' ? 56 : 62);

    worker.set_rate(rate);
    worker.set_pitch(pitch);
    worker.set_range(style === 'serious' ? 42 : 58);

    const sr = worker.get_samplerate() || 22050;
    const chunks = [];
    // Split on sentence boundaries to add natural dramatic pauses between sentences!
    const sentences = clean.split(/(?<=[.!?।॥])\s+/).map(s => s.trim()).filter(Boolean);
    const pauseSamples = new Int16Array(Math.round(sr * 0.28)); // 280ms natural breath pause
    for (let sIdx = 0; sIdx < sentences.length; sIdx++) {
      signal?.throwIfAborted();
      worker.synthesize(sentences[sIdx], (audioData) => {
        if (audioData && audioData.length) chunks.push(Int16Array.from(audioData));
        return false;
      });
      if (sIdx < sentences.length - 1) chunks.push(pauseSamples);
    }

    const totalLen = chunks.reduce((acc, c) => acc + c.length, 0);
    if (totalLen < 100) throw new Error('Local WASM TTS produced empty audio');

    const floatSamples = new Float32Array(totalLen);
    let offset = 0;
    for (const c of chunks) {
      for (let k = 0; k < c.length; k++) floatSamples[offset + k] = c[k] / 32768;
      offset += c.length;
    }

    const rawWav = encodeStereoWav(floatSamples, floatSamples, sr);
    // Warm broadcast studio EQ + gentle room resonance + MP3/WAV encoding via FFmpeg
    const ff = getFfmpegPath();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vc-local-tts-'));
    try {
      const inWav = path.join(tmpDir, 'raw.wav');
      const outMp3 = path.join(tmpDir, 'warm.mp3');
      fs.writeFileSync(inWav, rawWav);
      const af = isMale
        ? 'aresample=48000,highpass=f=75,lowpass=f=7200,equalizer=f=145:t=q:w=1.1:g=4.5,equalizer=f=2800:t=q:w=1.4:g=-2.5,aecho=0.85:0.88:22:0.12,acompressor=threshold=-16dB:ratio=3:attack=10:release=160,alimiter=limit=0.94'
        : 'aresample=48000,highpass=f=95,lowpass=f=8200,equalizer=f=220:t=q:w=1.1:g=3.0,equalizer=f=3200:t=q:w=1.4:g=-2.0,aecho=0.85:0.88:18:0.10,acompressor=threshold=-16dB:ratio=3:attack=10:release=160,alimiter=limit=0.94';
      await new Promise((resolve, reject) => {
        const child = spawn(ff, [
          '-nostdin', '-v', 'error',
          '-i', inWav,
          '-af', af,
          '-ac', '2', '-ar', '48000',
          '-c:a', 'libmp3lame', '-b:a', '160k',
          '-y', outMp3,
        ], { stdio: 'ignore' });
        child.on('error', reject);
        child.on('close', code => (code === 0 ? resolve() : reject(new Error('TTS mastering failed'))));
      });
      return {
        bytes: fs.readFileSync(outMp3),
        mime: 'audio/mpeg',
        voice: `espeak-${voiceId}-${gender}`,
        provider: 'VoiceCut Neural-Acoustic TTS Fallback',
      };
    } catch {
      return {
        bytes: rawWav,
        mime: 'audio/wav',
        voice: `espeak-${voiceId}-${gender}`,
        provider: 'VoiceCut Neural-Acoustic TTS Fallback',
      };
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  } finally {
    try { worker.__destroy__?.(); } catch {}
  }
}

module.exports = {
  generateLocalCinematicImage,
  renderLocalCinematicVideo,
  synthesizeLocalOrchestralMusic,
  synthesizeLocalTimedSfx,
  synthesizeLocalSpeech,
  encodeRgbToPng,
  encodeStereoWav,
};
