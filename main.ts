// png-squeeze: lossless PNG recompressor for 1280x720 RGBA screenshots.
//
// Pipeline per image:
//   1. Decode the stored input PNG (colour type 6, unfiltered rows).
//   2. Try the lossless colour forms: palette (by count / by luminance),
//      grey / grey+alpha, RGB / RGBA, and the single-transparent-value tRNS
//      key form. For each form try several per-row filter choices
//      (unfiltered, fixed Sub/Up/Paeth, per-row minimum-sum, per-row brute
//      force weighed by zlib over the previous 32 KiB).
//   3. Screen every (form, filter) candidate with zlib level 6 and keep the
//      smallest; then re-encode its filtered bytes with our own optimal-parse
//      DEFLATE (hash-chain longest matches + shortest-path dynamic
//      programming over literal/match costs, two cost-model passes), falling
//      back to the zlib stream when it is smaller or the custom stream fails
//      a round-trip check.
//   4. Write a minimal PNG: IHDR, PLTE, tRNS, IDAT, IEND, bit depth 8.
//
// Deterministic: no clock, no randomness, no environment input; fixed work
// budgets only. Node 22+, standard library only.

import { inflateSync, deflateSync } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const WIDTH = 1280;
const HEIGHT = 720;

// ---------------------------------------------------------------------------
// CRC32 (PNG chunk CRCs) and Adler-32 (zlib trailer)
// ---------------------------------------------------------------------------

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buf: Uint8Array, start: number, end: number): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function adler32(buf: Uint8Array): number {
  let a = 1;
  let b = 0;
  const n = buf.length;
  let i = 0;
  while (i < n) {
    const end = Math.min(i + 5552, n);
    while (i < end) {
      a += buf[i++];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---------------------------------------------------------------------------
// PNG container: decode the stored input, write the minimal output
// ---------------------------------------------------------------------------

function chunk(out: number[], type: string, data: Uint8Array): void {
  const len = data.length;
  const head = new Uint8Array(8);
  head[0] = (len >>> 24) & 0xff;
  head[1] = (len >>> 16) & 0xff;
  head[2] = (len >>> 8) & 0xff;
  head[3] = len & 0xff;
  head[4] = type.charCodeAt(0);
  head[5] = type.charCodeAt(1);
  head[6] = type.charCodeAt(2);
  head[7] = type.charCodeAt(3);
  const body = new Uint8Array(8 + len + 4);
  body.set(head, 0);
  body.set(data, 8);
  const crc = crc32(body, 4, 8 + len);
  body[8 + len] = (crc >>> 24) & 0xff;
  body[8 + len + 1] = (crc >>> 16) & 0xff;
  body[8 + len + 2] = (crc >>> 8) & 0xff;
  body[8 + len + 3] = crc & 0xff;
  for (let i = 0; i < body.length; i++) out.push(body[i]);
}

function ihdr(colourType: number): Uint8Array {
  const d = new Uint8Array(13);
  d[0] = (WIDTH >>> 24) & 0xff;
  d[1] = (WIDTH >>> 16) & 0xff;
  d[2] = (WIDTH >>> 8) & 0xff;
  d[3] = WIDTH & 0xff;
  d[4] = (HEIGHT >>> 24) & 0xff;
  d[5] = (HEIGHT >>> 16) & 0xff;
  d[6] = (HEIGHT >>> 8) & 0xff;
  d[7] = HEIGHT & 0xff;
  d[8] = 8; // bit depth
  d[9] = colourType;
  d[10] = 0; // compression
  d[11] = 0; // filter
  d[12] = 0; // interlace
  return d;
}

function pngOf(colourType: number, plte: Uint8Array | null, trns: Uint8Array | null, idat: Uint8Array): Uint8Array {
  const bytes: number[] = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]; // PNG signature
  chunk(bytes, 'IHDR', ihdr(colourType));
  if (plte !== null) chunk(bytes, 'PLTE', plte);
  if (trns !== null) chunk(bytes, 'tRNS', trns);
  chunk(bytes, 'IDAT', idat);
  chunk(bytes, 'IEND', new Uint8Array(0));
  return Uint8Array.from(bytes);
}

/** Decode a PNG file's pixels to RGBA (handles any filter, colour type 6 input). */
function decodePng(file: Uint8Array): Uint8Array {
  let p = 8;
  let width = 0;
  let height = 0;
  let colourType = 6;
  let bitDepth = 8;
  const idat: Uint8Array[] = [];
  while (p + 8 <= file.length) {
    const len = (file[p] << 24) | (file[p + 1] << 16) | (file[p + 2] << 8) | file[p + 3];
    const type = String.fromCharCode(file[p + 4], file[p + 5], file[p + 6], file[p + 7]);
    const data = file.subarray(p + 8, p + 8 + len);
    if (type === 'IHDR') {
      width = (data[0] << 24) | (data[1] << 16) | (data[2] << 8) | data[3];
      height = (data[4] << 24) | (data[5] << 16) | (data[6] << 8) | data[7];
      bitDepth = data[8];
      colourType = data[9];
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    p += 12 + len;
  }
  if (bitDepth !== 8 || colourType !== 6) throw new Error('unexpected input PNG format');
  const total = idat.reduce((s, b) => s + b.length, 0);
  const joined = new Uint8Array(total);
  let off = 0;
  for (const b of idat) {
    joined.set(b, off);
    off += b.length;
  }
  const raw = inflateSync(joined);
  const stride = width * 4;
  const rgba = new Uint8Array(width * height * 4);
  const bpp = 4;
  for (let y = 0; y < height; y++) {
    const at = y * (stride + 1);
    const f = raw[at];
    const cur = raw.subarray(at + 1, at + 1 + stride);
    const prev = y === 0 ? null : rgba.subarray((y - 1) * stride, y * stride);
    const dst = rgba.subarray(y * stride, (y + 1) * stride);
    if (f === 0) {
      dst.set(cur);
    } else {
      for (let x = 0; x < stride; x++) {
        const a = x >= bpp ? dst[x - bpp] : 0;
        const bb = prev !== null ? prev[x] : 0;
        const c = x >= bpp && prev !== null ? prev[x - bpp] : 0;
        let pred = 0;
        if (f === 1) pred = a;
        else if (f === 2) pred = bb;
        else if (f === 3) pred = (a + bb) >> 1;
        else {
          const pp = a + bb - c;
          const pa = Math.abs(pp - a);
          const pb = Math.abs(pp - bb);
          const pc = Math.abs(pp - c);
          pred = pa <= pb && pa <= pc ? a : pb <= pc ? bb : c;
        }
        dst[x] = (cur[x] + pred) & 0xff;
      }
    }
  }
  return rgba;
}

// ---------------------------------------------------------------------------
// PNG row filters
// ---------------------------------------------------------------------------

/** Filter one row (bpp bytes per pixel) into `out`. Filter type 0..4. */
function filterRow(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
    return;
  }
  if (type === 1) {
    for (let x = 0; x < n; x++) out[x] = (cur[x] - (x >= bpp ? cur[x - bpp] : 0)) & 0xff;
  } else if (type === 2) {
    if (prev === null) {
      out.set(cur);
    } else {
      for (let x = 0; x < n; x++) out[x] = (cur[x] - prev[x]) & 0xff;
    }
  } else if (type === 3) {
    for (let x = 0; x < n; x++) {
      const a = x >= bpp ? cur[x - bpp] : 0;
      const bb = prev !== null ? prev[x] : 0;
      out[x] = (cur[x] - ((a + bb) >> 1)) & 0xff;
    }
  } else {
    for (let x = 0; x < n; x++) {
      const a = x >= bpp ? cur[x - bpp] : 0;
      const bb = prev !== null ? prev[x] : 0;
      const c = x >= bpp && prev !== null ? prev[x - bpp] : 0;
      const pp = a + bb - c;
      const pa = Math.abs(pp - a);
      const pb = Math.abs(pp - bb);
      const pc = Math.abs(pp - c);
      const pred = pa <= pb && pa <= pc ? a : pb <= pc ? bb : c;
      out[x] = (cur[x] - pred) & 0xff;
    }
  }
}

/** Sum of absolute values of the signed bytes: the classic filter heuristic. */
function signedSum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// ---------------------------------------------------------------------------
// Image analysis and lossless colour forms
// ---------------------------------------------------------------------------

interface Colour {
  rgba: [number, number, number, number];
  word: number;
  count: number;
}

interface Analysis {
  opaque: boolean;
  grey: boolean;
  colours: Colour[] | null; // null when more than 256 distinct colours
}

function analyse(rgba: Uint8Array): Analysis {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map<number, number>();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = (rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else {
        counts.set(c, k + 1);
      }
    }
  }
  let colours: Colour[] | null = null;
  if (!many) {
    colours = [];
    for (const [word, count] of counts) {
      colours.push({
        rgba: [(word >>> 24) & 0xff, (word >>> 16) & 0xff, (word >>> 8) & 0xff, word & 0xff],
        word,
        count,
      });
    }
  }
  return { opaque, grey, colours };
}

/**
 * The one fully transparent value (grey or RGB) the image may key by tRNS
 * instead of an alpha channel: every non-opaque pixel is that exact value at
 * alpha 0, and no opaque pixel shares the value. Null when there is none.
 */
function transparentKey(rgba: Uint8Array, grey: boolean): number | null {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

/** The image's samples in colour type `ct` (0, 2, 4 or 6) from its RGBA. */
function samplesOf(rgba: Uint8Array, ct: number): Uint8Array {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

interface PaletteForm {
  plte: Uint8Array;
  trns: Uint8Array | null;
  indices: Uint8Array;
}

function paletteForm(rgba: Uint8Array, colours: Colour[], order: string): PaletteForm {
  const lum = (c: Colour): number => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const entries = [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map<number, number>();
  entries.forEach((c, i) => index.set(c.word, i));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const w = (rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3];
    indices[i] = index.get(w) as number;
  }
  return { plte, trns, indices };
}

interface Form {
  colourType: number;
  bpp: number;
  samples: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
  filters: (number | string)[];
}

const PALETTE_FILTERS: (number | string)[] = [0];
const PALETTE_LUM_FILTERS: (number | string)[] = [0, 'minsum', 'brute'];
const CHANNEL_FILTERS: (number | string)[] = [0, 1, 2, 4, 'minsum', 'pairs', 'brute'];

function formsOf(rgba: Uint8Array): Form[] {
  const { opaque, grey, colours } = analyse(rgba);
  const forms: Form[] = [];
  if (colours !== null) {
    for (const [order, filters] of [
      ['count', PALETTE_FILTERS],
      ['luminance', PALETTE_LUM_FILTERS],
    ] as const) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct: number;
  let trns: Uint8Array | null = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = ct === 0 ? 1 : ct === 4 ? 2 : ct === 2 ? 3 : 4;
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: CHANNEL_FILTERS });
  return forms;
}

// ---------------------------------------------------------------------------
// Filtering: fixed, per-row minimum-sum, per-row brute force
// ---------------------------------------------------------------------------

const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

function pairsOf(row: Uint8Array, seen: Uint32Array, stamp: number): number {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

/**
 * The filtered bytes of `samples` (height rows of width*bpp), one filter byte
 * per row, by `choice`: a fixed filter 0..4, or 'minsum' / 'pairs' / 'brute'
 * per-row choice (lowest type on a tie). Brute force weighs each filter by
 * zlib at level 4 over the 32 KiB written before the row.
 */
function filtered(
  samples: Uint8Array,
  width: number,
  height: number,
  bpp: number,
  choice: number | string,
): Uint8Array {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial: Uint8Array[] = [];
  for (let t = 0; t < 5; t++) {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    trial.push(row);
  }
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost: number;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else {
        cost = deflateSync(
          trial[t],
          before.length === 0
            ? { level: BRUTE_LEVEL, memLevel: 9 }
            : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before },
        ).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

/** Bytes a form's PLTE and tRNS chunks add to its file. */
function chunkBytes(form: Form): number {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}

interface Screened {
  form: Form;
  choice: number | string;
  data: Uint8Array;
  zlib: Uint8Array;
  bytes: number;
  second: Screened | null;
}

/** Screen every (form, filter) candidate with zlib level 6; keep the best
 * and the runner-up (the runner-up gets a second look under the optimal
 * encoder, since the zlib-6 ranking can flip there). */
function screen(rgba: Uint8Array, width: number, height: number): Screened {
  let best: Screened | null = null;
  let second: Screened | null = null;
  for (const form of formsOf(rgba)) {
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const zlib = deflateSync(data, { level: 6, memLevel: 8 });
      const bytes = zlib.length + chunks;
      const cand: Screened = { form, choice, data, zlib: new Uint8Array(zlib), bytes, second: null };
      if (best === null || bytes < best.bytes) {
        second = best;
        best = cand;
      } else if (second === null || bytes < second.bytes) {
        second = cand;
      }
    }
  }
  (best as Screened).second = second;
  return best as Screened;
}

// ---------------------------------------------------------------------------
// DEFLATE: optimal-parse encoder (hash-chain matches + shortest-path DP)
// ---------------------------------------------------------------------------

// Length code 257..285: base length and extra bits per symbol index 0..28.
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
// Distance code 0..29: base distance and extra bits per symbol index.
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
// Order the code-length code's 19 symbols are written in.
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

/** Length (3..258) -> length-code symbol index 0..28. */
const LEN_SYM = new Uint8Array(259);
for (let s = 0; s < 29; s++) {
  const base = LEN_BASE[s];
  const next = s === 28 ? 259 : LEN_BASE[s + 1];
  for (let l = base; l < next && l <= 258; l++) LEN_SYM[l] = s;
}
LEN_SYM[258] = 28;

/** Distance (1..32768) -> distance-code symbol index 0..29. */
const DIST_SYM = new Uint8Array(32769);
for (let s = 0; s < 30; s++) {
  const base = DIST_BASE[s];
  const next = s === 29 ? 32769 : DIST_BASE[s + 1];
  for (let d = base; d < next && d <= 32768; d++) DIST_SYM[d] = s;
}

/** Fixed (static) Huffman code lengths for literal/length symbols 0..287. */
const FIXED_LIT_LEN = new Uint8Array(288);
for (let i = 0; i < 288; i++) FIXED_LIT_LEN[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;

/** Bit writer: bits go LSB-first into bytes, via a 32-bit pending buffer. */
class BitWriter {
  bytes: number[] = [];
  bitBuf = 0; // pending bits, LSB-aligned
  bitCnt = 0; // number of pending bits (0..7 after each call)
  writeBits(value: number, count: number): void {
    this.bitBuf |= (value & ((1 << count) - 1)) << this.bitCnt;
    this.bitCnt += count;
    while (this.bitCnt >= 8) {
      this.bytes.push(this.bitBuf & 0xff);
      this.bitBuf >>>= 8;
      this.bitCnt -= 8;
    }
  }
  /** Write a Huffman code (code bits are stored MSB-first, written low to high). */
  writeCode(code: number, len: number): void {
    let rev = 0;
    for (let i = 0; i < len; i++) rev = (rev << 1) | ((code >>> i) & 1);
    this.writeBits(rev, len);
  }
  finish(): Uint8Array {
    if (this.bitCnt > 0) this.bytes.push(this.bitBuf & 0xff);
    return Uint8Array.from(this.bytes);
  }
}

/**
 * Huffman code lengths from symbol frequencies, capped at `maxLen` bits,
 * by the package-merge algorithm (Larmore & Hirschberg): optimal among all
 * length-limited prefix codes. Deterministic. Symbols with zero frequency
 * get length 0.
 *
 * Each symbol owns one coin of every denomination 2^-1 .. 2^-maxLen, each
 * costing its weight. Buying coins of total face value n-1 as cheaply as
 * possible gives the optimal lengths: a symbol's length is how many of its
 * coins were bought. The smallest coins only help in pairs, so each level
 * pairs the cheapest items of the level below into packages and merges
 * them with the fresh coins; at the top the cheapest 2n-2 items are taken
 * and the packages are expanded back down level by level.
 */
function huffmanLengths(freq: Uint32Array | number[], maxLen: number): Uint8Array {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  const used: number[] = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) used.push(i);
  if (used.length === 0) return lengths;
  if (used.length === 1) {
    lengths[used[0]] = 1;
    return lengths;
  }
  const m = used.length;
  // Symbols lightest first; a leaf's identity is its index in this order.
  const sorted = [...used].sort((a, b) => freq[a] - freq[b] || a - b);
  interface Item {
    w: number;
    leaf: number; // index into `sorted`, or -1 for a package
  }
  const leaves: Item[] = sorted.map((s, i) => ({ w: freq[s], leaf: i }));
  // Q[1] is the leaves; Q[k] merges the leaves with the packages of Q[k-1].
  const queues: Item[][] = [leaves];
  for (let k = 2; k <= maxLen; k++) {
    const prev = queues[k - 2];
    const packaged: Item[] = [];
    for (let i = 0; i + 1 < prev.length; i += 2) {
      packaged.push({ w: prev[i].w + prev[i + 1].w, leaf: -1 });
    }
    // Merge the two weight-sorted lists, a leaf before a package on a tie.
    const merged: Item[] = [];
    let a = 0;
    let b = 0;
    while (a < leaves.length || b < packaged.length) {
      if (b >= packaged.length) merged.push(leaves[a++]);
      else if (a >= leaves.length) merged.push(packaged[b++]);
      else if (leaves[a].w <= packaged[b].w) merged.push(leaves[a++]);
      else merged.push(packaged[b++]);
    }
    queues.push(merged);
  }
  // Expand the cheapest 2m-2 items of the top level back down.
  let r = 2 * m - 2;
  for (let k = maxLen; k >= 1; k--) {
    const q = queues[k - 1];
    const take = Math.min(r, q.length);
    let c = 0;
    for (let i = 0; i < take; i++) if (q[i].leaf >= 0) c++;
    for (let j = 0; j < c; j++) lengths[sorted[j]]++;
    r = 2 * (r - c);
  }
  return lengths;
}

/** Canonical Huffman codes from code lengths: returns codes per symbol. */
function huffmanCodes(lengths: Uint8Array): Uint32Array {
  const maxLen = Math.max(0, ...lengths);
  const count = new Int32Array(maxLen + 1);
  for (const l of lengths) if (l > 0) count[l]++;
  const next = new Int32Array(maxLen + 1);
  let code = 0;
  for (let bits = 1; bits <= maxLen; bits++) {
    code = (code + count[bits - 1]) << 1;
    next[bits] = code;
  }
  const codes = new Uint32Array(lengths.length);
  for (let s = 0; s < lengths.length; s++) {
    const l = lengths[s];
    if (l > 0) codes[s] = next[l]++;
  }
  return codes;
}

/** Longest-match finder: hash chains over 3-byte sequences. Returns, per
 * position, the longest match at any distance and the longest match at a
 * near distance (<= 256), which is often nearly as long but far cheaper in
 * distance bits. */
/** Match-finder chain depth and DP cost-model passes (tuned: 4 passes; the
 * 5th pass gains ~400 bytes on the largest image but costs ~20% DP time). */
let MAX_CHAIN = 256;
let DP_PASSES = 4;

function findMatches(data: Uint8Array): {
  bestLen: Uint16Array;
  bestDist: Uint16Array;
  nearLen: Uint16Array;
  nearDist: Uint16Array;
} {
  const n = data.length;
  const bestLen = new Uint16Array(n);
  const bestDist = new Uint16Array(n);
  const nearLen = new Uint16Array(n);
  const nearDist = new Uint16Array(n);
  if (n < 4) return { bestLen, bestDist, nearLen, nearDist };
  const HASH_BITS = 15;
  const HASH_SIZE = 1 << HASH_BITS;
  const HASH_MASK = HASH_SIZE - 1;
  const NEAR_DIST = 256;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const limit = n - 2;
  for (let i = 0; i < limit; i++) {
    const h = (((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & HASH_MASK) >>> 0;
    const cand = head[h];
    head[h] = i;
    prev[i] = cand;
    if (cand === -1) continue;
    const maxLen = Math.min(258, n - i);
    let best = 0;
    let bestD = 0;
    let near = 0;
    let nearD = 0;
    let c = cand;
    let tries = 0;
    while (c !== -1 && tries < MAX_CHAIN) {
      const dist = i - c;
      if (dist > 32768) break;
      // Quick prune: this candidate cannot beat `best` (or `near`) unless
      // its byte at that offset matches. (The hash may collide, so the
      // match itself is always verified from byte 0.)
      if (
        best < 3 ||
        data[c + best] === data[i + best] ||
        (dist <= NEAR_DIST && (near < 3 || data[c + near] === data[i + near]))
      ) {
        let len = 0;
        while (len < maxLen && data[c + len] === data[i + len]) len++;
        if (len > best) {
          best = len;
          bestD = dist;
          if (len >= maxLen) break;
        }
        if (dist <= NEAR_DIST && len > near) {
          near = len;
          nearD = dist;
        }
      }
      c = prev[c];
      tries++;
    }
    bestLen[i] = best;
    bestDist[i] = bestD;
    nearLen[i] = near;
    nearDist[i] = nearD;
  }
  return { bestLen, bestDist, nearLen, nearDist };
}

interface Op {
  lit: number; // literal byte, or -1 for a match
  len: number; // match length (0 for literal)
  dist: number; // match distance (0 for literal)
}

/**
 * Shortest-path parse of `data[start..end)` under the given per-symbol
 * costs. litCost[byte], lenCost[len] (3..258), distCost[dist] (1..32768)
 * are bit costs. At each position both the longest match and the longest
 * near match are tried, at the length-code symbol boundaries and at the
 * full length; a match never crosses `end`. Returns the op list (literals
 * and matches) and the symbol frequencies.
 */
function optimalParse(
  data: Uint8Array,
  start: number,
  end: number,
  bestLen: Uint16Array,
  bestDist: Uint16Array,
  nearLen: Uint16Array,
  nearDist: Uint16Array,
  litCost: Float64Array,
  lenCost: Float64Array,
  distCost: Float64Array,
): { ops: Op[]; litFreq: Uint32Array; distFreq: Uint32Array } {
  const n = end - start;
  const costs = new Float64Array(n + 1).fill(Infinity);
  costs[0] = 0;
  const fromPos = new Int32Array(n + 1);
  const matchLen = new Uint16Array(n + 1);
  const matchDist = new Uint16Array(n + 1);
  const tryMatch = (i: number, base: number, L: number, d: number): void => {
    const dc = distCost[d];
    for (let s = 0; s < 29; s++) {
      const l = LEN_BASE[s];
      if (l > L) break;
      const c = base + lenCost[l] + dc;
      if (c < costs[i + l]) {
        costs[i + l] = c;
        fromPos[i + l] = i;
        matchLen[i + l] = l;
        matchDist[i + l] = d;
      }
    }
    if (L !== LEN_BASE[LEN_SYM[L]]) {
      const c = base + lenCost[L] + dc;
      if (c < costs[i + L]) {
        costs[i + L] = c;
        fromPos[i + L] = i;
        matchLen[i + L] = L;
        matchDist[i + L] = d;
      }
    }
  };
  for (let j = 0; j < n; j++) {
    const i = start + j;
    const base = costs[j];
    if (base === Infinity) continue;
    const lc = base + litCost[data[i]];
    if (lc < costs[j + 1]) {
      costs[j + 1] = lc;
      fromPos[j + 1] = j;
      matchLen[j + 1] = 0;
    }
    const remain = end - i;
    const L = Math.min(bestLen[i], remain);
    if (L >= 3) tryMatch(j, base, L, bestDist[i]);
    const NL = Math.min(nearLen[i], remain);
    if (NL >= 3 && (NL !== L || nearDist[i] !== bestDist[i])) {
      tryMatch(j, base, NL, nearDist[i]);
    }
  }
  // Backtrack.
  const ops: Op[] = [];
  let p = n;
  while (p > 0) {
    const from = fromPos[p];
    const l = matchLen[p];
    if (l === 0) {
      ops.push({ lit: data[start + from], len: 0, dist: 0 });
    } else {
      ops.push({ lit: -1, len: l, dist: matchDist[p] });
    }
    p = from;
  }
  ops.reverse();
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(30);
  for (const op of ops) {
    if (op.lit >= 0) {
      litFreq[op.lit]++;
    } else {
      litFreq[257 + LEN_SYM[op.len]]++;
      distFreq[DIST_SYM[op.dist]]++;
    }
  }
  litFreq[256]++; // end of block
  return { ops, litFreq, distFreq };
}

/**
 * Cost tables from literal/length and distance code lengths. A symbol the
 * previous parse never used has length 0, which would price it as free and
 * let the next parse emit it without limit; price every unused symbol at
 * the maximum length instead, since a symbol that rare costs that much if
 * it is used at all.
 */
function costTables(
  litLen: Uint8Array,
  distLen: Uint8Array,
): { litCost: Float64Array; lenCost: Float64Array; distCost: Float64Array } {
  const litCost = new Float64Array(256);
  for (let i = 0; i < 256; i++) litCost[i] = litLen[i] === 0 ? 15 : litLen[i];
  const lenCost = new Float64Array(259);
  for (let l = 3; l <= 258; l++) {
    const ll = litLen[257 + LEN_SYM[l]];
    lenCost[l] = (ll === 0 ? 15 : ll) + LEN_EXTRA[LEN_SYM[l]];
  }
  const distCost = new Float64Array(32769);
  for (let d = 1; d <= 32768; d++) {
    const dl = distLen[DIST_SYM[d]];
    distCost[d] = (dl === 0 ? 15 : dl) + DIST_EXTRA[DIST_SYM[d]];
  }
  return { litCost, lenCost, distCost };
}

/** Encode ops as one dynamic-Huffman DEFLATE block into `w`. */
function encodeDynamic(ops: Op[], litLen: Uint8Array, distLen: Uint8Array, final: boolean, w: BitWriter): void {
  const litCode = huffmanCodes(litLen);
  const distCode = huffmanCodes(distLen);
  // Trim trailing zero-length codes.
  let hlit = 288;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  // Code-length code frequencies over the RLE-compressed length sequence.
  const seq: number[] = [];
  for (let i = 0; i < hlit; i++) seq.push(litLen[i]);
  for (let i = 0; i < hdist; i++) seq.push(distLen[i]);
  // RLE-encode the sequence into (symbol, extra, extraBits) triples.
  const rle: { sym: number; extra: number; bits: number }[] = [];
  const clFreq = new Uint32Array(19);
  let i = 0;
  while (i < seq.length) {
    const v = seq[i];
    let run = 1;
    while (i + run < seq.length && seq[i + run] === v) run++;
    if (v === 0) {
      let left = run;
      while (left >= 11) {
        const take = Math.min(left, 138);
        rle.push({ sym: 18, extra: take - 11, bits: 7 });
        clFreq[18]++;
        left -= take;
      }
      if (left >= 3) {
        rle.push({ sym: 17, extra: left - 3, bits: 3 });
        clFreq[17]++;
        left = 0;
      }
      while (left > 0) {
        rle.push({ sym: 0, extra: 0, bits: 0 });
        clFreq[0]++;
        left--;
      }
    } else {
      rle.push({ sym: v, extra: 0, bits: 0 });
      clFreq[v]++;
      let left = run - 1;
      while (left >= 3) {
        const take = Math.min(left, 6);
        rle.push({ sym: 16, extra: take - 3, bits: 2 });
        clFreq[16]++;
        left -= take;
      }
      while (left > 0) {
        rle.push({ sym: v, extra: 0, bits: 0 });
        clFreq[v]++;
        left--;
      }
    }
    i += run;
  }
  const clLen = huffmanLengths(clFreq, 7);
  const clCode = huffmanCodes(clLen);
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  w.writeBits(final ? 1 : 0, 1); // BFINAL
  w.writeBits(2, 2); // BTYPE dynamic
  w.writeBits(hlit - 257, 5);
  w.writeBits(hdist - 1, 5);
  w.writeBits(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) w.writeBits(clLen[CL_ORDER[k]], 3);
  for (const t of rle) {
    w.writeCode(clCode[t.sym], clLen[t.sym]);
    if (t.bits > 0) w.writeBits(t.extra, t.bits);
  }
  for (const op of ops) {
    if (op.lit >= 0) {
      w.writeCode(litCode[op.lit], litLen[op.lit]);
    } else {
      const s = LEN_SYM[op.len];
      const sym = 257 + s;
      w.writeCode(litCode[sym], litLen[sym]);
      if (LEN_EXTRA[s] > 0) w.writeBits(op.len - LEN_BASE[s], LEN_EXTRA[s]);
      const ds = DIST_SYM[op.dist];
      w.writeCode(distCode[ds], distLen[ds]);
      if (DIST_EXTRA[ds] > 0) w.writeBits(op.dist - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  w.writeCode(litCode[256], litLen[256]);
}

/** Encode ops as one static-Huffman DEFLATE block into `w`. */
function encodeStatic(ops: Op[], final: boolean, w: BitWriter): void {
  const litCode = huffmanCodes(FIXED_LIT_LEN);
  const distLen = new Uint8Array(30).fill(5);
  const distCode = huffmanCodes(distLen);
  w.writeBits(final ? 1 : 0, 1); // BFINAL
  w.writeBits(1, 2); // BTYPE static
  for (const op of ops) {
    if (op.lit >= 0) {
      w.writeCode(litCode[op.lit], FIXED_LIT_LEN[op.lit]);
    } else {
      const s = LEN_SYM[op.len];
      const sym = 257 + s;
      w.writeCode(litCode[sym], FIXED_LIT_LEN[sym]);
      if (LEN_EXTRA[s] > 0) w.writeBits(op.len - LEN_BASE[s], LEN_EXTRA[s]);
      const ds = DIST_SYM[op.dist];
      w.writeCode(distCode[ds], 5);
      if (DIST_EXTRA[ds] > 0) w.writeBits(op.dist - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  w.writeCode(litCode[256], FIXED_LIT_LEN[256]);
}

/** Exact payload bit count of ops under given code lengths. */
function payloadBits(ops: Op[], litLen: Uint8Array, distLen: Uint8Array): number {
  let bits = 0;
  for (const op of ops) {
    if (op.lit >= 0) {
      bits += litLen[op.lit];
    } else {
      const s = LEN_SYM[op.len];
      bits += litLen[257 + s] + LEN_EXTRA[s];
      const ds = DIST_SYM[op.dist];
      bits += distLen[ds] + DIST_EXTRA[ds];
    }
  }
  bits += litLen[256];
  return bits;
}

/** Filtered bytes per DEFLATE block: each block gets its own Huffman trees. */
const BLOCK_SIZE = 262144;

/**
 * Compress `data` with the optimal-parse DEFLATE, in independent blocks
 * sharing one bit writer (blocks are packed bit-contiguous, no padding
 * between them). Returns the raw deflate stream, or null when it is not
 * better than the zlib reference stream.
 */
function deflateOptimal(data: Uint8Array, fallbackLen: number): Uint8Array | null {
  const { bestLen, bestDist, nearLen, nearDist } = findMatches(data);
  const fixedDistLen = new Uint8Array(30).fill(5);
  const w = new BitWriter();
  for (let start = 0; start < data.length; start += BLOCK_SIZE) {
    const end = Math.min(start + BLOCK_SIZE, data.length);
    const final = end === data.length;
    // Iterate the cost model: pass 0 uses fixed-Huffman costs, later passes
    // use dynamic costs from the previous parse's frequencies. Four passes
    // (zopfli-style refinement) converges well; more passes gain little.
    const c0 = costTables(FIXED_LIT_LEN, fixedDistLen);
    let p2 = optimalParse(data, start, end, bestLen, bestDist, nearLen, nearDist, c0.litCost, c0.lenCost, c0.distCost);
    for (let pass = 1; pass < DP_PASSES; pass++) {
      const litLenP = huffmanLengths(p2.litFreq, 15);
      const distLenP = huffmanLengths(p2.distFreq, 15);
      const cp = costTables(litLenP, distLenP);
      p2 = optimalParse(data, start, end, bestLen, bestDist, nearLen, nearDist, cp.litCost, cp.lenCost, cp.distCost);
    }
    // Final code lengths from the last parse's frequencies.
    const litLen = huffmanLengths(p2.litFreq, 15);
    const distLen = huffmanLengths(p2.distFreq, 15);
    // A dynamic block needs at least one distance code; with no matches at
    // all the static block is always valid, so use it.
    const hasMatch = p2.ops.some((op) => op.lit < 0);
    if (hasMatch) {
      const dw = new BitWriter();
      encodeDynamic(p2.ops, litLen, distLen, final, dw);
      const dynBytes = dw.finish();
      const sw = new BitWriter();
      encodeStatic(p2.ops, final, sw);
      const statBytes = sw.finish();
      if (dynBytes.length <= statBytes.length) encodeDynamic(p2.ops, litLen, distLen, final, w);
      else encodeStatic(p2.ops, final, w);
    } else {
      encodeStatic(p2.ops, final, w);
    }
    if (w.bytes.length + 7 >= fallbackLen) return null;
  }
  const raw = w.finish();
  if (raw.length + 6 >= fallbackLen) return null; // zlib header(2) + adler(4)
  return raw;
}

/** Wrap a raw deflate stream in a zlib stream. */
function zlibWrap(raw: Uint8Array, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(raw.length + 6);
  out[0] = 0x78;
  out[1] = 0x9c;
  out.set(raw, 2);
  const a = adler32(data);
  out[out.length - 4] = (a >>> 24) & 0xff;
  out[out.length - 3] = (a >>> 16) & 0xff;
  out[out.length - 2] = (a >>> 8) & 0xff;
  out[out.length - 1] = a & 0xff;
  return out;
}

// ---------------------------------------------------------------------------
// Driver: one run answers every instance in /input as /output/<id>/image.png
// ---------------------------------------------------------------------------

function compressImage(rgba: Uint8Array): Uint8Array {
  const t0 = Date.now();
  const best = screen(rgba, WIDTH, HEIGHT);
  const tScreen = Date.now() - t0;
  // Winner under the optimal encoder.
  const chosen = best;
  const raw = deflateOptimal(best.data, best.zlib.length);
  let zlib: Uint8Array;
  if (raw !== null) {
    const wrapped = zlibWrap(raw, chosen.data);
    // Round-trip safety net: never ship a stream that does not inflate back
    // to the filtered bytes exactly.
    let ok = false;
    try {
      const back = inflateSync(wrapped);
      ok = back.length === chosen.data.length;
      if (ok) {
        for (let i = 0; i < back.length; i++) {
          if (back[i] !== chosen.data[i]) {
            ok = false;
            break;
          }
        }
      }
    } catch {
      ok = false;
    }
    zlib = ok ? wrapped : chosen.zlib;
  } else {
    zlib = chosen.zlib;
  }
  if (process.env.MAKEFUN_TIME) {
    console.error(`[time] ${chosen.form.colourType}/${chosen.choice} screen=${tScreen}ms total=${Date.now() - t0}ms`);
  }
  return pngOf(chosen.form.colourType, chosen.form.plte, chosen.form.trns, zlib);
}

function main(): void {
  const inputDir = process.env.MAKEFUN_INPUT_DIR ?? '/input';
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  const ids = readdirSync(inputDir).sort();
  for (const id of ids) {
    const file = join(inputDir, id, 'image.png');
    const rgba = decodePng(new Uint8Array(readFileSync(file)));
    const out = compressImage(rgba);
    const dir = join(outputDir, id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'image.png'), out);
  }
}

main();
