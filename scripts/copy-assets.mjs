import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const publicDir = path.join(rootDir, 'public');
const srcDir = path.join(rootDir, 'src');

function copyDirRecursive(src, dest) {
  if (!fs.existsSync(src)) return false;
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, destPath);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
  return true;
}

// 1. Copy @tldraw/assets into public/tldraw-assets & resolve exact assetUrls JSON
const tldrawAssetsSrc = path.join(rootDir, 'node_modules', '@tldraw', 'assets');
const tldrawAssetsDest = path.join(publicDir, 'tldraw-assets');
for (const folder of ['embed-icons', 'fonts', 'icons', 'translations']) {
  if (copyDirRecursive(path.join(tldrawAssetsSrc, folder), path.join(tldrawAssetsDest, folder))) {
    console.log(`[copy-assets] Copied @tldraw/assets/${folder}`);
  }
}

let resolvedAssetUrls = null;
try {
  const selfHosted = await import('@tldraw/assets/selfHosted');
  const fn = selfHosted.getAssetUrls || selfHosted.getAssetUrlsByImport;
  if (typeof fn === 'function') {
    resolvedAssetUrls = fn({ baseUrl: '/tldraw-assets' });
    console.log('[copy-assets] Resolved tldraw selfHosted assetUrls via @tldraw/assets/selfHosted');
  }
} catch (err) {
  console.warn('[copy-assets] Fallback assetUrls scan:', err.message);
}

if (!resolvedAssetUrls) {
  // Build map directly from copied files if helper signature differs
  const translations = {};
  const transDir = path.join(tldrawAssetsDest, 'translations');
  if (fs.existsSync(transDir)) {
    for (const f of fs.readdirSync(transDir)) {
      if (f.endsWith('.json')) {
        translations[f.replace(/\.json$/, '')] = `/tldraw-assets/translations/${f}`;
      }
    }
  }
  resolvedAssetUrls = Object.keys(translations).length ? { translations } : {};
}

fs.mkdirSync(srcDir, { recursive: true });
fs.writeFileSync(
  path.join(srcDir, 'tldrawAssetUrls.json'),
  JSON.stringify(resolvedAssetUrls, null, 2),
  'utf8'
);

// 2. Copy @excalidraw/excalidraw assets (fonts & zh-CN locales)
const excalidrawAssetsSrc = path.join(
  rootDir,
  'node_modules',
  '@excalidraw',
  'excalidraw',
  'dist',
  'excalidraw-assets'
);
const excalidrawAssetsDest = path.join(publicDir, 'excalidraw-assets');
if (copyDirRecursive(excalidrawAssetsSrc, excalidrawAssetsDest)) {
  console.log('[copy-assets] Copied @excalidraw/excalidraw/dist/excalidraw-assets');
}

// 3. Generate crisp PNG icons for iPadOS "Add to Home Screen"
function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function generateAppIconPng(size) {
  const raw = Buffer.alloc(size * (size * 4 + 1));
  const cx = size / 2;
  const cy = size / 2;

  function distToSegment(px, py, ax, ay, bx, by) {
    const dx = bx - ax;
    const dy = by - ay;
    const l2 = dx * dx + dy * dy;
    if (l2 === 0) return Math.hypot(px - ax, py - ay);
    let t = ((px - ax) * dx + (py - ay) * dy) / l2;
    t = Math.max(0, Math.min(1, t));
    return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
  }

  for (let y = 0; y < size; y++) {
    const rowOffset = y * (size * 4 + 1);
    raw[rowOffset] = 0;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const v = y / size;
      let r = 248, g = 247, b = 244;

      const pad = 0.13 * size;
      const rad = 0.16 * size;
      const qx = Math.max(0, Math.abs(x - cx) - (size / 2 - pad - rad));
      const qy = Math.max(0, Math.abs(y - cy) - (size / 2 - pad - rad));
      const cardDist = Math.hypot(qx, qy) - rad;
      if (cardDist < 0) {
        r = 255; g = 255; b = 255;
        const gridStep = size * 0.12;
        const gx = ((x - cx) % gridStep + gridStep) % gridStep;
        const gy = ((y - cy) % gridStep + gridStep) % gridStep;
        if (Math.hypot(gx - gridStep / 2, gy - gridStep / 2) < size * 0.008) {
          r = 220; g = 217; b = 210;
        }
      } else if (cardDist < size * 0.012) {
        r = 224; g = 221; b = 213;
      }

      const waveY = 0.66 - 0.06 * Math.sin((u - 0.25) * 9.0);
      if (u >= 0.24 && u <= 0.66) {
        const dWave = Math.abs(v - waveY) * size;
        const strokeW = size * 0.026;
        if (dWave < strokeW) {
          const alpha = Math.max(0, Math.min(1, (strokeW - dWave) / (size * 0.008)));
          r = Math.round(r * (1 - alpha) + 37 * alpha);
          g = Math.round(g * (1 - alpha) + 99 * alpha);
          b = Math.round(b * (1 - alpha) + 235 * alpha);
        }
      }

      const dBody = distToSegment(x, y, 0.45 * size, 0.55 * size, 0.74 * size, 0.26 * size);
      const bodyRadius = size * 0.048;
      if (dBody < bodyRadius) {
        const alpha = Math.max(0, Math.min(1, (bodyRadius - dBody) / (size * 0.008)));
        r = Math.round(r * (1 - alpha) + 28 * alpha);
        g = Math.round(g * (1 - alpha) + 27 * alpha);
        b = Math.round(b * (1 - alpha) + 25 * alpha);
      }

      const dTip = distToSegment(x, y, 0.38 * size, 0.62 * size, 0.44 * size, 0.56 * size);
      const tipRadius = size * 0.024;
      if (dTip < tipRadius) {
        const alpha = Math.max(0, Math.min(1, (tipRadius - dTip) / (size * 0.008)));
        r = Math.round(r * (1 - alpha) + 37 * alpha);
        g = Math.round(g * (1 - alpha) + 99 * alpha);
        b = Math.round(b * (1 - alpha) + 235 * alpha);
      }

      const pxOffset = rowOffset + 1 + x * 4;
      raw[pxOffset] = r;
      raw[pxOffset + 1] = g;
      raw[pxOffset + 2] = b;
      raw[pxOffset + 3] = 255;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;

  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

fs.mkdirSync(publicDir, { recursive: true });
for (const [filename, size] of [
  ['apple-touch-icon.png', 180],
  ['icon-192.png', 192],
  ['icon-512.png', 512],
]) {
  fs.writeFileSync(path.join(publicDir, filename), generateAppIconPng(size));
}
console.log('[copy-assets] Generated PWA & Apple Touch PNG icons');
