/**
 * 由 build/appicon.png 生成本项目所需的三个平台图标：
 *   build/icon.png   (Linux, 512x512)
 *   build/icon.ico   (Windows, 16..256)
 *   build/icon.icns  (macOS, 16..1024)
 *
 * 无需任何外部依赖，纯 Node.js 实现（手写 PNG 解码 / 缩放与 PNG / ICO / ICNS 编码）。
 * 源图要求：8bit、非隔行、颜色类型为灰度 / 真彩 / 带 Alpha 真彩的 PNG。
 * 用法: node tools/gen-icons.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const BUILD_DIR = path.join(__dirname, '..', 'build');
const SOURCE = path.join(BUILD_DIR, 'appicon.png');

/* ---------- CRC32 ---------- */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/* ---------- PNG 编码 ---------- */
function crcChunk(type, data) {
  const t = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crcBuf]);
}

function encodePNG(w, h, rgba) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;

  const stride = w * 4;
  const raw = Buffer.alloc((stride + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (stride + 1)] = 0;
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([sig, crcChunk('IHDR', ihdr), crcChunk('IDAT', idat), crcChunk('IEND', Buffer.alloc(0))]);
}

/* ---------- PNG 解码（8bit 非隔行，灰度 / 真彩 / 带 Alpha 真彩） ---------- */
function decodePNG(buf) {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < sig.length; i++) {
    if (buf[i] !== sig[i]) throw new Error('appicon.png 不是合法的 PNG 文件');
  }

  let offset = 8;
  let width = 0, height = 0, bitDepth = 0, colorType = 0, interlace = 0;
  const idat = [];

  while (offset < buf.length) {
    const len = buf.readUInt32BE(offset);
    const type = buf.toString('ascii', offset + 4, offset + 8);
    const data = buf.subarray(offset + 8, offset + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    offset += 12 + len;
  }

  if (bitDepth !== 8) throw new Error(`appicon.png 位深必须为 8，当前为 ${bitDepth}`);
  if (interlace !== 0) throw new Error('appicon.png 不支持隔行（Adam7）编码');
  const channels = { 0: 1, 2: 3, 4: 2, 6: 4 }[colorType];
  if (!channels) throw new Error(`appicon.png 颜色类型 ${colorType} 不受支持`);

  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const out = Buffer.alloc(stride * height);

  let pos = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[pos++];
    const rowStart = y * stride;
    for (let x = 0; x < stride; x++) {
      const rawByte = raw[pos + x];
      const a = x >= channels ? out[rowStart + x - channels] : 0;
      const b = y > 0 ? out[rowStart - stride + x] : 0;
      const c = x >= channels && y > 0 ? out[rowStart - stride + x - channels] : 0;
      let val;
      switch (filter) {
        case 0: val = rawByte; break;
        case 1: val = rawByte + a; break;
        case 2: val = rawByte + b; break;
        case 3: val = rawByte + ((a + b) >> 1); break;
        case 4: {
          const p = a + b - c;
          const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
          val = rawByte + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
          break;
        }
        default: throw new Error(`未知的 PNG 行滤波类型: ${filter}`);
      }
      out[rowStart + x] = val & 0xff;
    }
    pos += stride;
  }

  // 统一转成 RGBA
  const rgba = Buffer.alloc(width * height * 4);
  for (let i = 0, p = 0; i < width * height; i++, p += channels) {
    let r, g, b, a;
    if (channels === 1) { r = g = b = out[p]; a = 255; }
    else if (channels === 2) { r = g = b = out[p]; a = out[p + 1]; }
    else if (channels === 3) { r = out[p]; g = out[p + 1]; b = out[p + 2]; a = 255; }
    else { r = out[p]; g = out[p + 1]; b = out[p + 2]; a = out[p + 3]; }
    const q = i * 4;
    rgba[q] = r; rgba[q + 1] = g; rgba[q + 2] = b; rgba[q + 3] = a;
  }
  return { width, height, rgba };
}

/* ---------- 面积平均缩放（预乘 Alpha，边缘更干净） ---------- */
function resize(src, size) {
  const { width: sw, height: sh, rgba } = src;
  if (sw === size && sh === size) return Buffer.from(rgba);

  const out = Buffer.alloc(size * size * 4);
  const scaleX = sw / size;
  const scaleY = sh / size;

  for (let dy = 0; dy < size; dy++) {
    const y0 = Math.floor(dy * scaleY);
    const y1 = Math.max(y0 + 1, Math.min(sh, Math.ceil((dy + 1) * scaleY)));
    for (let dx = 0; dx < size; dx++) {
      const x0 = Math.floor(dx * scaleX);
      const x1 = Math.max(x0 + 1, Math.min(sw, Math.ceil((dx + 1) * scaleX)));

      let r = 0, g = 0, b = 0, a = 0, n = 0;
      for (let y = y0; y < y1; y++) {
        let idx = (y * sw + x0) * 4;
        for (let x = x0; x < x1; x++, idx += 4) {
          const av = rgba[idx + 3];
          r += rgba[idx] * av;
          g += rgba[idx + 1] * av;
          b += rgba[idx + 2] * av;
          a += av;
          n++;
        }
      }
      const di = (dy * size + dx) * 4;
      if (a === 0) {
        out[di] = 0; out[di + 1] = 0; out[di + 2] = 0; out[di + 3] = 0;
      } else {
        out[di] = Math.round(r / a);
        out[di + 1] = Math.round(g / a);
        out[di + 2] = Math.round(b / a);
        out[di + 3] = Math.round(a / n);
      }
    }
  }
  return out;
}

/* ---------- ICO 编码（标准 BMP 多尺寸，兼容所有解析器） ---------- */
function pngToBmp32(size, rgba) {
  const stride = ((size * 4) + 3) & ~3;
  const padding = stride - size * 4;
  const hPad = Buffer.alloc(padding);
  const bmp = Buffer.alloc(stride * size);
  for (let y = 0; y < size; y++) {
    const srcRow = y * size * 4;
    const dstRow = (size - 1 - y) * stride;
    for (let x = 0; x < size; x++) {
      const si = srcRow + x * 4;
      const di = dstRow + x * 4;
      bmp[di]     = rgba[si + 2];
      bmp[di + 1] = rgba[si + 1];
      bmp[di + 2] = rgba[si];
      bmp[di + 3] = rgba[si + 3];
    }
    if (padding > 0) hPad.copy(bmp, dstRow + size * 4);
  }
  return bmp;
}

function encodeICO(src) {
  const sizes = [16, 32, 48, 64, 128, 256];
  const parts = [Buffer.alloc(6)];
  parts.push(Buffer.alloc(16 * sizes.length));
  const entries = [];

  let cursor = 6 + 16 * sizes.length;
  for (const s of sizes) {
    const bmp = pngToBmp32(s, resize(src, s));
    const ih = Buffer.alloc(40);
    ih.writeUInt32LE(40, 0);
    ih.writeUInt32LE(s, 4);
    ih.writeUInt32LE(s, 8);
    ih.writeUInt16LE(1, 12);
    ih.writeUInt16LE(32, 14);
    ih.writeUInt32LE(0, 16);
    ih.writeUInt32LE(bmp.length, 20);

    const dataOffset = cursor;
    const dataByteSize = ih.length + bmp.length;
    entries.push({ width: s, height: s, planes: 1, bitCount: 32, dataByteSize, dataOffset });
    cursor += dataByteSize;
    parts.push(ih, bmp);
  }

  parts[0].writeUInt16LE(0, 0);
  parts[0].writeUInt16LE(1, 2);
  parts[0].writeUInt16LE(entries.length, 4);

  const dirBuf = parts[1];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const o = i * 16;
    dirBuf[o] = e.width >= 256 ? 0 : e.width;
    dirBuf[o + 1] = e.height >= 256 ? 0 : e.height;
    dirBuf[o + 2] = 0;
    dirBuf[o + 3] = 0;
    dirBuf.writeUInt16LE(e.planes, o + 4);
    dirBuf.writeUInt16LE(e.bitCount, o + 6);
    dirBuf.writeUInt32LE(e.dataByteSize, o + 8);
    dirBuf.writeUInt32LE(e.dataOffset, o + 12);
  }
  return Buffer.concat(parts);
}

/* ---------- ICNS 编码 ---------- */
function encodeICNS(pngs) {
  const chunks = [];
  const entries = new Map();
  for (const { type, buf } of pngs) {
    if (entries.has(type)) continue;
    const total = 8 + buf.length;
    const c = Buffer.alloc(total);
    const tag = type.charCodeAt(0) << 24 | type.charCodeAt(1) << 16 |
                type.charCodeAt(2) << 8  | type.charCodeAt(3);
    c.writeUInt32BE(tag, 0);
    c.writeUInt32BE(total, 4);
    buf.copy(c, 8);
    chunks.push(c);
    entries.set(type, total);
  }
  const totalSize = 8 + chunks.reduce((s, c) => s + c.length, 0);
  const header = Buffer.alloc(8);
  header.write('icns', 0, 'ascii');
  header.writeUInt32BE(totalSize, 4);
  return Buffer.concat([header, ...chunks]);
}

// [像素尺寸, ICNS 类型标签]，覆盖 16..1024 及全部 @2x 变体
const ICNS_TYPES = [
  [16, 'icp4'], [32, 'icp5'], [32, 'ic11'], [64, 'ic12'],
  [128, 'ic07'], [256, 'ic08'], [256, 'ic13'],
  [512, 'ic09'], [512, 'ic14'], [1024, 'ic10'],
];

function makeICNS(src) {
  const pngs = [];
  const seen = new Set();
  for (const [size, type] of ICNS_TYPES) {
    if (seen.has(type)) continue;
    seen.add(type);
    pngs.push({ type, buf: encodePNG(size, size, resize(src, size)) });
  }
  return encodeICNS(pngs);
}

/* ---------- 主入口 ---------- */
function ensureDir(p) {
  if (!fs.existsSync(p)) fs.mkdirSync(p, { recursive: true });
}

function main() {
  ensureDir(BUILD_DIR);

  if (!fs.existsSync(SOURCE)) {
    console.error(`✗ 未找到源图: ${SOURCE}`);
    process.exit(1);
  }

  const src = decodePNG(fs.readFileSync(SOURCE));
  console.log(`源图: ${path.relative(process.cwd(), SOURCE)} (${src.width}x${src.height})`);

  fs.writeFileSync(path.join(BUILD_DIR, 'icon.png'), encodePNG(512, 512, resize(src, 512)));
  console.log('✓ build/icon.png  (512x512, Linux)');

  fs.writeFileSync(path.join(BUILD_DIR, 'icon.ico'), encodeICO(src));
  console.log('✓ build/icon.ico  (BMP 多尺寸 16-256, Windows)');

  fs.writeFileSync(path.join(BUILD_DIR, 'icon.icns'), makeICNS(src));
  console.log('✓ build/icon.icns (16..1024, macOS)');

  console.log('\n全部图标生成完成，输出目录：', BUILD_DIR);
}

main();
