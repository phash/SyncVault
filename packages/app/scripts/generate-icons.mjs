#!/usr/bin/env node
// ---------------------------------------------------------------------------
// SyncVault — Icon Generator
// Generates placeholder PNG + ICO files for electron-builder.
// Uses only Node.js built-ins (no external deps needed).
//
// Usage: node scripts/generate-icons.mjs
// Output: build/icon.png (256x256), build/icon.ico
// ---------------------------------------------------------------------------

import { deflateSync } from 'zlib';
import { writeFileSync, mkdirSync, statSync, existsSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const BUILD_DIR = join(__dirname, '..', 'build');
const ASSETS_DIR_EARLY = join(__dirname, '..', 'assets');

// ---------------------------------------------------------------------------
// Early-exit cache check — skip if all outputs are newer than this script
// ---------------------------------------------------------------------------

function shouldSkip() {
  const scriptMtime = statSync(fileURLToPath(import.meta.url)).mtimeMs;
  const outputs = [
    join(BUILD_DIR, 'icon.png'),
    join(BUILD_DIR, 'icon.ico'),
    join(BUILD_DIR, 'icon-16.png'),
    join(ASSETS_DIR_EARLY, 'tray-idle.png'),
    join(ASSETS_DIR_EARLY, 'tray-running.png'),
    join(ASSETS_DIR_EARLY, 'tray-error.png'),
  ];
  for (const out of outputs) {
    if (!existsSync(out)) return false;
    if (statSync(out).mtimeMs < scriptMtime) return false;
  }
  return true;
}

if (shouldSkip()) {
  console.log('[generate-icons] All outputs up to date, skipping.');
  process.exit(0);
}

// ---------------------------------------------------------------------------
// CRC32 (required by PNG format)
// ---------------------------------------------------------------------------

const CRC32_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

// ---------------------------------------------------------------------------
// PNG chunk builder
// ---------------------------------------------------------------------------

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.allocUnsafe(4);
  lenBuf.writeUInt32BE(data.length);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.allocUnsafe(4);
  crcBuf.writeUInt32BE(crc32(crcInput));
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

// ---------------------------------------------------------------------------
// PNG generator — RGB (24-bit), no alpha
// ---------------------------------------------------------------------------

function createPNG(width, height, drawPixel) {
  // Build raw scanlines with filter byte 0 (None) prepended to each row
  const rows = [];
  for (let y = 0; y < height; y++) {
    const row = Buffer.allocUnsafe(1 + width * 3);
    row[0] = 0; // filter: None
    for (let x = 0; x < width; x++) {
      const [r, g, b] = drawPixel(x, y);
      row[1 + x * 3] = r;
      row[1 + x * 3 + 1] = g;
      row[1 + x * 3 + 2] = b;
    }
    rows.push(row);
  }

  const rawData = Buffer.concat(rows);
  const compressed = deflateSync(rawData, { level: 9 });

  // IHDR: width(4) height(4) bitDepth(1) colorType(1=2→RGB) compression(1) filter(1) interlace(1)
  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;  // bit depth
  ihdr[9] = 2;  // color type: RGB
  ihdr[10] = 0; // compression: deflate
  ihdr[11] = 0; // filter: adaptive
  ihdr[12] = 0; // interlace: none

  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), // PNG signature
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---------------------------------------------------------------------------
// SyncVault icon design
// Dark navy background + blue sync-arrows ring + center dot
// ---------------------------------------------------------------------------

// Color palette
const BG = [18, 37, 62];          // #12253e — dark navy
const RING = [74, 158, 255];      // #4a9eff — bright blue
const INNER = [30, 64, 128];      // #1e4080 — mid blue

function distance(x1, y1, x2, y2) {
  return Math.sqrt((x2 - x1) ** 2 + (y2 - y1) ** 2);
}

/** Distance from point (px,py) to line segment (x1,y1)-(x2,y2) */
function distToSegment(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1, dy = y2 - y1;
  const len2 = dx * dx + dy * dy;
  if (len2 === 0) return distance(px, py, x1, y1);
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / len2));
  return distance(px, py, x1 + t * dx, y1 + t * dy);
}

/** Draw a solid filled circle */
function inCircle(x, y, cx, cy, r) {
  return distance(x, y, cx, cy) <= r;
}

/** Draw an arc ring (annulus between r1 and r2, angle range in radians) */
function inArc(x, y, cx, cy, r1, r2, startAngle, endAngle) {
  const d = distance(x, y, cx, cy);
  if (d < r1 || d > r2) return false;
  let angle = Math.atan2(y - cy, x - cx);
  // Normalize to [0, 2π]
  if (angle < 0) angle += 2 * Math.PI;
  let start = startAngle < 0 ? startAngle + 2 * Math.PI : startAngle;
  let end = endAngle < 0 ? endAngle + 2 * Math.PI : endAngle;
  if (start <= end) return angle >= start && angle <= end;
  return angle >= start || angle <= end;
}

/** Draw arrowhead as a triangle */
function inTriangle(x, y, ax, ay, bx, by, cx, cy) {
  // Barycentric method
  const v0x = cx - ax, v0y = cy - ay;
  const v1x = bx - ax, v1y = by - ay;
  const v2x = x - ax, v2y = y - ay;
  const dot00 = v0x * v0x + v0y * v0y;
  const dot01 = v0x * v1x + v0y * v1y;
  const dot02 = v0x * v2x + v0y * v2y;
  const dot11 = v1x * v1x + v1y * v1y;
  const dot12 = v1x * v2x + v1y * v2y;
  const inv = 1 / (dot00 * dot11 - dot01 * dot01);
  const u = (dot11 * dot02 - dot01 * dot12) * inv;
  const v = (dot00 * dot12 - dot01 * dot02) * inv;
  return u >= 0 && v >= 0 && u + v <= 1;
}

function drawIconPixel(x, y) {
  const cx = 128, cy = 128;
  const W = 256, H = 256;

  // Rounded background (corner radius 40)
  const cr = 40;
  const inBg =
    x >= cr && x < W - cr ||
    y >= cr && y < H - cr ||
    (inCircle(x, y, cr, cr, cr) ||
     inCircle(x, y, W - cr, cr, cr) ||
     inCircle(x, y, cr, H - cr, cr) ||
     inCircle(x, y, W - cr, H - cr, cr));

  if (!inBg) return [255, 255, 255]; // outside icon → white (unused in ICO)

  // Outer ring (r=88, width=10) — full circle
  if (inArc(x, y, cx, cy, 83, 93, 0, 2 * Math.PI)) return RING;

  // Inner ring (r=68, width=6) — full circle
  if (inArc(x, y, cx, cy, 65, 71, 0, 2 * Math.PI)) return INNER;

  // Sync arc TOP — blue arc from 200° to 340° (in radians)
  const topStart = (200 * Math.PI) / 180;
  const topEnd = (340 * Math.PI) / 180;
  if (inArc(x, y, cx, cy, 56, 80, topStart, topEnd)) return RING;

  // Sync arc BOTTOM — blue arc from 20° to 160°
  const botStart = (20 * Math.PI) / 180;
  const botEnd = (160 * Math.PI) / 180;
  if (inArc(x, y, cx, cy, 56, 80, botStart, botEnd)) return RING;

  // Arrow head TOP — at the end of the top arc (~340° = right side)
  // Point at ~340°, arrow pointing clockwise
  const topTipX = cx + Math.cos((340 * Math.PI) / 180) * 68;
  const topTipY = cy + Math.sin((340 * Math.PI) / 180) * 68;
  if (inTriangle(x, y, topTipX, topTipY, topTipX - 20, topTipY - 16, topTipX + 4, topTipY - 28)) return RING;

  // Arrow head BOTTOM — at the end of the bottom arc (~160°)
  const botTipX = cx + Math.cos((160 * Math.PI) / 180) * 68;
  const botTipY = cy + Math.sin((160 * Math.PI) / 180) * 68;
  if (inTriangle(x, y, botTipX, botTipY, botTipX + 20, botTipY + 16, botTipX - 4, botTipY + 28)) return RING;

  // Center dot (r=12)
  if (inCircle(x, y, cx, cy, 12)) return RING;

  return BG;
}

// ---------------------------------------------------------------------------
// ICO generator (single image, embedded PNG — Vista+ compatible)
// ---------------------------------------------------------------------------

function createICO(pngData) {
  // ICO header: reserved(2) + type(2=1→ICO) + count(2)
  const header = Buffer.from([0, 0, 1, 0, 1, 0]);

  // Directory entry (16 bytes):
  //   width(1=0→256) height(1=0→256) colorCount(1=0) reserved(1=0)
  //   planes(2=1) bitCount(2=32) size(4) offset(4=6+16=22)
  const entry = Buffer.allocUnsafe(16);
  entry[0] = 0;  // width: 0 means 256
  entry[1] = 0;  // height: 0 means 256
  entry[2] = 0;  // color count: 0 = true color
  entry[3] = 0;  // reserved
  entry.writeUInt16LE(1, 4);   // planes
  entry.writeUInt16LE(32, 6);  // bit count
  entry.writeUInt32LE(pngData.length, 8);  // size of image data
  entry.writeUInt32LE(22, 12); // offset: header(6) + entry(16)

  return Buffer.concat([header, entry, pngData]);
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

mkdirSync(BUILD_DIR, { recursive: true });

console.log('Generating 256×256 PNG icon…');
const png256 = createPNG(256, 256, drawIconPixel);
writeFileSync(join(BUILD_DIR, 'icon.png'), png256);
console.log(`  ✓ build/icon.png (${png256.length} bytes)`);

console.log('Generating ICO (embedded PNG)…');
const ico = createICO(png256);
writeFileSync(join(BUILD_DIR, 'icon.ico'), ico);
console.log(`  ✓ build/icon.ico (${ico.length} bytes)`);

// Also write a 16×16 small icon using a simple scaled-down version
// (For NSIS installer header — just a simple solid-color small icon)
console.log('Generating 16×16 PNG icon…');
const png16 = createPNG(16, 16, (x, y) => {
  const cx = 8, cy = 8;
  if (inCircle(x, y, cx, cy, 7)) {
    if (inArc(x, y, cx, cy, 4, 7, 0, 2 * Math.PI)) return RING;
    if (inCircle(x, y, cx, cy, 2)) return RING;
    return BG;
  }
  return [255, 255, 255];
});
writeFileSync(join(BUILD_DIR, 'icon-16.png'), png16);
console.log(`  ✓ build/icon-16.png (${png16.length} bytes)`);

// ---------------------------------------------------------------------------
// Tray icons (16×16) — idle (blue), running (green), error (red)
// ---------------------------------------------------------------------------

const ASSETS_DIR = join(__dirname, '..', 'assets');
mkdirSync(ASSETS_DIR, { recursive: true });

const TRAY_COLORS = {
  idle:    [74, 158, 255],   // #4a9eff — blue
  running: [76, 175, 80],    // #4caf50 — green
  error:   [244, 67, 54],    // #f44336 — red
};

for (const [status, color] of Object.entries(TRAY_COLORS)) {
  const trayPng = createPNG(16, 16, (x, y) => {
    const cx = 8, cy = 8;
    if (inCircle(x, y, cx, cy, 7)) {
      if (inArc(x, y, cx, cy, 4, 7, 0, 2 * Math.PI)) return color;
      if (inCircle(x, y, cx, cy, 2)) return color;
      return BG;
    }
    return [0, 0, 0]; // transparent-ish black outside
  });
  writeFileSync(join(ASSETS_DIR, `tray-${status}.png`), trayPng);
  console.log(`  ✓ assets/tray-${status}.png (${trayPng.length} bytes)`);
}

console.log('\nIcon generation complete.');
