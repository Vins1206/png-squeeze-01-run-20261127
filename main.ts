// png-squeeze v3 — smallest lossless PNG for drawn screenshots (make.fun).
//
// Pipeline: decode the stored RGBA screenshot, reduce its representation
// (palette / grey / grey+alpha / RGB / RGBA / tRNS-key), pick the best
// per-row PNG filter by screening (fixed, min-abs-residual, fewest byte
// pairs, brute-force per-row deflate trials), then deflate the winner with
// the smaller of Node zlib level 9 and a custom greedy LZ77 (chain 4096,
// scan-end prune, lazy evaluation) encoded with optimal length-limited
// Huffman codes and block splitting. Deterministic, Node stdlib only.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { deflateSync, inflateSync } from 'node:zlib';

// ---------- CRC32 ----------
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c >>> 0;
}
function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

// ---------- PNG decode (bit depth 8, non-interlaced) ----------
function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

type Decoded = { width: number; height: number; rgba: Uint8Array };

function decodePng(bytes: Uint8Array): Decoded {
  if (bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47) throw new Error('not a PNG');
  let pos = 8;
  let width = 0;
  let height = 0;
  let colourType = 6;
  let bitDepth = 8;
  let interlace = 0;
  let plte: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  while (pos + 8 <= bytes.length) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset + pos, 8);
    const len = dv.getUint32(0);
    const type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
    const data = bytes.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      const idv = new DataView(data.buffer, data.byteOffset, data.length);
      width = idv.getUint32(0);
      height = idv.getUint32(4);
      bitDepth = data[8];
      colourType = data[9];
      interlace = data[12];
    } else if (type === 'PLTE') {
      plte = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    pos += 12 + len;
  }
  if (bitDepth !== 8 || interlace !== 0) throw new Error('unsupported PNG (bit depth / interlace)');
  const total = idat.reduce((a, b) => a + b.length, 0);
  const z = new Uint8Array(total);
  let off = 0;
  for (const part of idat) {
    z.set(part, off);
    off += part.length;
  }
  const raw = inflateSync(z);
  const channels = colourType === 0 ? 1 : colourType === 2 ? 3 : colourType === 3 ? 1 : colourType === 4 ? 2 : 4;
  const stride = width * channels;
  const rgba = new Uint8Array(width * height * 4);
  let rp = 0;
  let prevRow: Uint8Array | null = null;
  for (let y = 0; y < height; y++) {
    const filter = raw[rp++];
    const curRaw = raw.subarray(rp, rp + stride);
    rp += stride;
    // Unfilter into a fresh channel row; the previous row's channel bytes
    // (not the expanded RGBA) are what the filters reference.
    const curRow = new Uint8Array(stride);
    const bpp = channels;
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? curRow[i - bpp] : 0;
      const b = prevRow ? prevRow[i] : 0;
      const c = prevRow && i >= bpp ? prevRow[i - bpp] : 0;
      let v = curRaw[i];
      if (filter === 1) v = (v + a) & 255;
      else if (filter === 2) v = (v + b) & 255;
      else if (filter === 3) v = (v + ((a + b) >> 1)) & 255;
      else if (filter === 4) v = (v + paeth(a, b, c)) & 255;
      curRow[i] = v;
    }
    const expanded = new Uint8Array(width * 4);
    for (let x = 0; x < width; x++) {
      const s = x * channels;
      const d = x * 4;
      if (colourType === 0) {
        expanded[d] = expanded[d + 1] = expanded[d + 2] = curRow[s];
        expanded[d + 3] = 255;
      } else if (colourType === 2) {
        expanded[d] = curRow[s];
        expanded[d + 1] = curRow[s + 1];
        expanded[d + 2] = curRow[s + 2];
        expanded[d + 3] = 255;
      } else if (colourType === 3) {
        const idx = curRow[s] * 3;
        expanded[d] = plte ? plte[idx] : 0;
        expanded[d + 1] = plte ? plte[idx + 1] : 0;
        expanded[d + 2] = plte ? plte[idx + 2] : 0;
        expanded[d + 3] = trns && curRow[s] < trns.length ? trns[curRow[s]] : 255;
      } else if (colourType === 4) {
        expanded[d] = expanded[d + 1] = expanded[d + 2] = curRow[s];
        expanded[d + 3] = curRow[s + 1];
      } else {
        expanded[d] = curRow[s];
        expanded[d + 1] = curRow[s + 1];
        expanded[d + 2] = curRow[s + 2];
        expanded[d + 3] = curRow[s + 3];
      }
    }
    rgba.set(expanded, y * width * 4);
    prevRow = curRow;
  }
  return { width, height, rgba };
}

// ---------- analysis ----------
type Analysis = { opaque: boolean; grey: boolean; binaryAlpha: boolean; colours: Map<number, number>; transparentColours: Set<number> };

function analyse(rgba: Uint8Array): Analysis {
  let opaque = true;
  let grey = true;
  let binaryAlpha = true;
  const colours = new Map<number, number>();
  const transparentColours = new Set<number>();
  for (let i = 0; i < rgba.length; i += 4) {
    const r = rgba[i];
    const g = rgba[i + 1];
    const b = rgba[i + 2];
    const a = rgba[i + 3];
    if (a !== 255) {
      opaque = false;
      if (a === 0) transparentColours.add((r << 16) | (g << 8) | b);
      else binaryAlpha = false;
    }
    if (r !== g || g !== b) grey = false;
    if (colours.size <= 256) {
      const word = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
      colours.set(word, (colours.get(word) ?? 0) + 1);
    }
  }
  return { opaque, grey, binaryAlpha, colours, transparentColours };
}

// ---------- sample extraction ----------
function samplesOf(rgba: Uint8Array, colourType: number, palette?: Map<number, number>): Uint8Array {
  const n = rgba.length / 4;
  if (colourType === 0) {
    const out = new Uint8Array(n);
    for (let i = 0; i < n; i++) out[i] = rgba[i * 4];
    return out;
  }
  if (colourType === 2) {
    const out = new Uint8Array(n * 3);
    for (let i = 0; i < n; i++) {
      out[i * 3] = rgba[i * 4];
      out[i * 3 + 1] = rgba[i * 4 + 1];
      out[i * 3 + 2] = rgba[i * 4 + 2];
    }
    return out;
  }
  if (colourType === 3) {
    const out = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      const word = ((rgba[i * 4] << 24) | (rgba[i * 4 + 1] << 16) | (rgba[i * 4 + 2] << 8) | rgba[i * 4 + 3]) >>> 0;
      out[i] = palette!.get(word)!;
    }
    return out;
  }
  if (colourType === 4) {
    const out = new Uint8Array(n * 2);
    for (let i = 0; i < n; i++) {
      out[i * 2] = rgba[i * 4];
      out[i * 2 + 1] = rgba[i * 4 + 3];
    }
    return out;
  }
  return Uint8Array.from(rgba);
}

// ---------- forms ----------
type FilterChoice = number | 'minsum' | 'pairs' | 'brute';
type Form = {
  colourType: number;
  bpp: number;
  samples: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
  filters: FilterChoice[];
};

function paletteForm(rgba: Uint8Array, colours: Map<number, number>, order: 'count' | 'luma'): Form {
  const entries = [...colours.entries()];
  if (order === 'count') {
    entries.sort((a, b) => b[1] - a[1] || a[0] - b[0]);
  } else {
    const luma = (w: number) => 0.299 * ((w >>> 24) & 255) + 0.587 * ((w >>> 16) & 255) + 0.114 * ((w >>> 8) & 255);
    entries.sort((a, b) => luma(a[0]) - luma(b[0]) || a[0] - b[0]);
  }
  const indexOf = new Map<number, number>();
  const plte = new Uint8Array(entries.length * 3);
  const alpha = new Uint8Array(entries.length);
  entries.forEach(([word], i) => {
    indexOf.set(word, i);
    plte[i * 3] = (word >>> 24) & 255;
    plte[i * 3 + 1] = (word >>> 16) & 255;
    plte[i * 3 + 2] = (word >>> 8) & 255;
    alpha[i] = word & 255;
  });
  let trns: Uint8Array | null = null;
  let last = entries.length;
  while (last > 0 && alpha[last - 1] === 255) last--;
  if (last > 0) trns = alpha.subarray(0, last);
  const samples = samplesOf(rgba, 3, indexOf);
  return { colourType: 3, bpp: 1, samples, plte, trns, filters: [0, 'minsum', 'pairs', 'brute'] };
}

function formsOf(rgba: Uint8Array, a: Analysis): Form[] {
  const forms: Form[] = [];
  if (a.colours.size <= 256) {
    forms.push(paletteForm(rgba, a.colours, 'count'));
    forms.push(paletteForm(rgba, a.colours, 'luma'));
  }
  const push = (ct: number, trns: Uint8Array | null) => {
    const bpp = ct === 0 ? 1 : ct === 2 ? 3 : ct === 4 ? 2 : 4;
    forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: [0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute'] });
  };
  if (a.grey) {
    // Bare grey drops alpha, so it is only valid when fully opaque.
    if (a.opaque) push(0, null);
    if (!a.opaque) push(4, null);
    // Single transparent grey value -> grey + tRNS key, valid only when
    // alpha is binary (every pixel 0 or 255).
    if (!a.opaque && a.binaryAlpha && a.transparentColours.size === 1) {
      const v = [...a.transparentColours][0] >> 16;
      const trns = new Uint8Array(2);
      trns[0] = 0;
      trns[1] = v;
      push(0, trns);
    }
  } else if (a.opaque) {
    push(2, null);
  } else {
    push(6, null);
    // Single transparent RGB colour -> RGB + tRNS key, valid only when
    // alpha is binary (every pixel 0 or 255).
    if (a.binaryAlpha && a.transparentColours.size === 1) {
      const rgb = [...a.transparentColours][0];
      const trns = new Uint8Array(6);
      trns[0] = 0;
      trns[1] = (rgb >> 16) & 255;
      trns[2] = 0;
      trns[3] = (rgb >> 8) & 255;
      trns[4] = 0;
      trns[5] = rgb & 255;
      push(2, trns);
    }
  }
  return forms;
}

// ---------- filters ----------
function filterRow(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  for (let i = 0; i < cur.length; i++) {
    const a = i >= bpp ? cur[i - bpp] : 0;
    const b = prev ? prev[i] : 0;
    const c = prev && i >= bpp ? prev[i - bpp] : 0;
    let v = cur[i];
    if (type === 1) v = (v - a) & 255;
    else if (type === 2) v = (v - b) & 255;
    else if (type === 3) v = (v - ((a + b) >> 1)) & 255;
    else if (type === 4) v = (v - paeth(a, b, c)) & 255;
    out[i] = v;
  }
}
function signedSum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}
function pairsOf(row: Uint8Array, seen: Uint32Array, stamp: number): number {
  let count = 0;
  let prev = -1;
  for (let i = 0; i < row.length; i++) {
    const key = (prev << 8) | row[i];
    if (prev >= 0 && seen[key] !== stamp) {
      seen[key] = stamp;
      count++;
    }
    prev = row[i];
  }
  return count;
}
function bruteCost(row: Uint8Array, before: Uint8Array): number {
  return deflateSync(row, before.length === 0 ? { level: 4, memLevel: 9 } : { level: 4, memLevel: 9, dictionary: before }).length;
}

function filtered(samples: Uint8Array, width: number, height: number, bpp: number, choice: FilterChoice): Uint8Array {
  const stride = width * bpp;
  const out = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      out[at] = choice;
      filterRow(choice, cur, prev, bpp, out.subarray(at + 1, at + 1 + stride));
      continue;
    }
    if (choice === 'brute') {
      const before = out.subarray(Math.max(0, at - 32768), at);
      let type = 0;
      let best = Infinity;
      for (let t = 0; t < 5; t++) {
        filterRow(t, cur, prev, bpp, trial[t]);
        const row = new Uint8Array(stride + 1);
        row[0] = t;
        row.set(trial[t], 1);
        const cost = bruteCost(row, before);
        if (cost < best) {
          best = cost;
          type = t;
        }
      }
      out[at] = type;
      out.set(trial[type], at + 1);
      continue;
    }
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t]);
      const cost = choice === 'minsum' ? signedSum(trial[t]) : pairsOf(trial[t], seen, ++stamp);
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    out[at] = type;
    out.set(trial[type], at + 1);
  }
  return out;
}

// ---------- custom DEFLATE: greedy LZ77 + optimal Huffman ----------
// Token: literal [sym,0,0,0]; match [257+lenSym, distSym, lenExtra, lenExtraBits, distExtra, distExtraBits]
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const FIXED_LL_BITS = new Uint8Array(288);
for (let i = 0; i < 288; i++) FIXED_LL_BITS[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;

function lenSym(len: number): number {
  let lo = 0;
  let hi = 28;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (LEN_BASE[mid] <= len) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}
function distSym(dist: number): number {
  let lo = 0;
  let hi = 29;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (DIST_BASE[mid] <= dist) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** Greedy/lazy LZ77. Chain 4096, no early exit on match length (the
 *  early exit was the bug that made matches short), scan-end prune: a
 *  chain candidate that differs at byte bestLen cannot beat bestLen, so
 *  it is skipped without a full match-length call. */
function greedyTokens(data: Uint8Array): number[][] {
  const n = data.length;
  const u32 = new Uint32Array(data.buffer, data.byteOffset, data.length >>> 2);
  const head = new Int32Array(32768).fill(-1);
  const prev = new Int32Array(n);
  const chainLimit = 4096;
  const hashAt = (i: number): number => Math.imul((data[i] << 16) ^ (data[i + 1] << 8) ^ data[i + 2], 2654435761) >>> 17;
  const matchLen = (p: number, i: number, maxLen: number): number => {
    let l = 0;
    const lim = Math.min(maxLen, n - i);
    while (l + 4 <= lim) {
      if ((p + l) % 4 === 0 && (i + l) % 4 === 0) {
        if (u32[(p + l) >> 2] !== u32[(i + l) >> 2]) break;
        l += 4;
      } else {
        if (data[p + l] !== data[i + l]) break;
        l++;
      }
    }
    while (l < lim && data[p + l] === data[i + l]) l++;
    return l;
  };
  const longest = (i: number): [number, number] => {
    if (i + 3 > n) return [0, 0];
    const h = hashAt(i);
    let p = head[h];
    let count = 0;
    let bestLen = 0;
    let bestDist = 0;
    while (p >= 0 && count < chainLimit && i - p <= 32768) {
      count++;
      if (bestLen > 0 && i + bestLen < n && data[p + bestLen] !== data[i + bestLen]) {
        p = prev[p];
        continue;
      }
      const l = matchLen(p, i, 258);
      if (l > bestLen) {
        bestLen = l;
        bestDist = i - p;
        if (l >= 258) break;
      }
      p = prev[p];
    }
    return [bestLen, bestDist];
  };
  const insert = (i: number): void => {
    if (i + 3 > n) return;
    const h = hashAt(i);
    prev[i] = head[h];
    head[h] = i;
  };
  const tokens: number[][] = [];
  let i = 0;
  while (i < n) {
    if (i + 3 > n) {
      tokens.push([data[i], 0, 0, 0]);
      i++;
      continue;
    }
    const [len, dist] = longest(i);
    if (len >= 3) {
      // Insert i before judging i+1: a match at i+1 may legitimately use
      // position i as its source (distance-1 runs).
      insert(i);
      const [len2] = longest(i + 1);
      if (len2 > len) {
        tokens.push([data[i], 0, 0, 0]);
        i++;
        continue;
      }
      const ls = lenSym(len);
      const ds = distSym(dist);
      tokens.push([257 + ls, ds, len - LEN_BASE[ls], LEN_EXTRA[ls], dist - DIST_BASE[ds], DIST_EXTRA[ds]]);
      for (let k = i + 1; k < i + len; k++) insert(k);
      i += len;
    } else {
      tokens.push([data[i], 0, 0, 0]);
      insert(i);
      i++;
    }
  }
  return tokens;
}

// ---- length-limited Huffman code lengths (heap + zlib overflow fix) ----
function codeLengths(freqs: Uint32Array, maxLen: number): Uint8Array {
  const n = freqs.length;
  const lens = new Uint8Array(n);
  const used: number[] = [];
  for (let i = 0; i < n; i++) if (freqs[i] > 0) used.push(i);
  if (used.length === 0) return lens;
  if (used.length === 1) {
    lens[used[0]] = 1;
    return lens;
  }
  const freq = new Float64Array(2 * n);
  const left = new Int32Array(2 * n).fill(-1);
  const right = new Int32Array(2 * n).fill(-1);
  const depth = new Int32Array(2 * n);
  for (let i = 0; i < n; i++) freq[i] = freqs[i];
  const h: number[] = [];
  const hLess = (a: number, b: number): boolean => freq[a] < freq[b] || (freq[a] === freq[b] && a < b);
  const hPush = (v: number): void => {
    h.push(v);
    let i = h.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!hLess(h[i], h[p])) break;
      [h[i], h[p]] = [h[p], h[i]];
      i = p;
    }
  };
  const hPop = (): number => {
    const top = h[0];
    const last = h.pop()!;
    if (h.length > 0) {
      h[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < h.length && hLess(h[l], h[m])) m = l;
        if (r < h.length && hLess(h[r], h[m])) m = r;
        if (m === i) break;
        [h[i], h[m]] = [h[m], h[i]];
        i = m;
      }
    }
    return top;
  };
  for (const s of used) hPush(s);
  let next = n;
  while (h.length > 1) {
    const a = hPop();
    const b = hPop();
    freq[next] = freq[a] + freq[b];
    left[next] = a;
    right[next] = b;
    depth[next] = Math.max(depth[a], depth[b]) + 1;
    hPush(next);
    next++;
  }
  const root = hPop();
  const blCount = new Int32Array(maxLen + 2);
  let overflow = 0;
  const rawLen = new Int32Array(n);
  const stack: [number, number][] = [[root, 0]];
  while (stack.length > 0) {
    const [node, d] = stack.pop()!;
    if (node < n) {
      let len = d;
      if (len > maxLen) {
        len = maxLen;
        overflow++;
      }
      if (len === 0) len = 1;
      rawLen[node] = len;
      blCount[len]++;
    } else {
      stack.push([left[node], d + 1]);
      stack.push([right[node], d + 1]);
    }
  }
  while (overflow > 0) {
    let bits = maxLen - 1;
    while (bits > 0 && blCount[bits] === 0) bits--;
    blCount[bits]--;
    blCount[bits + 1] += 2;
    blCount[maxLen]--;
    overflow -= 2;
  }
  const byFreq = used.slice().sort((a, b) => freqs[b] - freqs[a] || a - b);
  let idx = 0;
  for (let len = 1; len <= maxLen; len++) {
    for (let k = 0; k < blCount[len]; k++) {
      if (idx < byFreq.length) lens[byFreq[idx++]] = len;
    }
  }
  while (idx < byFreq.length) lens[byFreq[idx++]] = maxLen;
  return lens;
}

function canonicalCodes(lens: Uint8Array): { codes: Uint16Array; max: number } {
  const max = Math.max(0, ...lens);
  const blCount = new Uint16Array(max + 1);
  for (const l of lens) if (l) blCount[l]++;
  const nextCode = new Uint16Array(max + 2);
  let code = 0;
  for (let bits = 1; bits <= max; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Uint16Array(lens.length);
  for (let i = 0; i < lens.length; i++) if (lens[i]) codes[i] = nextCode[lens[i]]++;
  return { codes, max };
}
function reverseBits(code: number, len: number): number {
  let r = 0;
  for (let i = 0; i < len; i++) {
    r = (r << 1) | (code & 1);
    code >>= 1;
  }
  return r;
}

class BitWriter {
  buf: Uint8Array;
  pos = 0;
  bitbuf = 0;
  bitcnt = 0;
  constructor(cap: number) {
    this.buf = new Uint8Array(cap);
  }
  bits(value: number, len: number): void {
    this.bitbuf |= (value << this.bitcnt) >>> 0;
    this.bitcnt += len;
    while (this.bitcnt >= 8) {
      this.buf[this.pos++] = this.bitbuf & 255;
      this.bitbuf >>>= 8;
      this.bitcnt -= 8;
    }
  }
  finish(): Uint8Array {
    if (this.bitcnt > 0) {
      this.buf[this.pos++] = this.bitbuf & 255;
      this.bitbuf = 0;
      this.bitcnt = 0;
    }
    return this.buf.subarray(0, this.pos);
  }
}

function adler32(bytes: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
const FIXED_D_LENS = new Uint8Array(30).fill(5);

function clRle(allLens: Uint8Array): [number, number, number][] {
  const items: [number, number, number][] = [];
  let i = 0;
  while (i < allLens.length) {
    const v = allLens[i];
    let run = 1;
    while (i + run < allLens.length && allLens[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) {
        const take = Math.min(r, 138);
        items.push([18, take - 11, 7]);
        r -= take;
      }
      while (r >= 3) {
        const take = Math.min(r, 10);
        items.push([17, take - 3, 3]);
        r -= take;
      }
      while (r > 0) {
        items.push([0, 0, 0]);
        r--;
      }
    } else {
      items.push([v, 0, 0]);
      let r = run - 1;
      while (r >= 3) {
        const take = Math.min(r, 6);
        items.push([16, take - 3, 2]);
        r -= take;
      }
      while (r > 0) {
        items.push([v, 0, 0]);
        r--;
      }
    }
    i += run;
  }
  return items;
}

type DynInfo = {
  llLens: Uint8Array;
  dLens: Uint8Array;
  clLens: Uint8Array;
  hlit: number;
  hdist: number;
  hclen: number;
  items: [number, number, number][];
  llCodes: Uint16Array;
  dCodes: Uint16Array;
  clCodes: Uint16Array;
  dynBits: number;
  fixBits: number;
};

function dynamicInfo(tokens: number[][]): DynInfo {
  const llFreq = new Uint32Array(288);
  const dFreq = new Uint32Array(30);
  let extraBits = 0;
  for (const t of tokens) {
    llFreq[t[0]]++;
    if (t.length > 4) {
      dFreq[t[1]]++;
      extraBits += t[3] + t[5];
    }
  }
  llFreq[256] = 1;
  const llLens = codeLengths(llFreq, 15);
  const dLens = codeLengths(dFreq, 15);
  let hlit = 286;
  while (hlit > 257 && llLens[hlit - 1] === 0) hlit--;
  hlit = Math.max(257, hlit);
  let hdist = 30;
  while (hdist > 1 && dLens[hdist - 1] === 0) hdist--;
  const allLens = new Uint8Array(hlit + hdist);
  allLens.set(llLens.subarray(0, hlit), 0);
  allLens.set(dLens.subarray(0, hdist), hlit);
  const items = clRle(allLens);
  const clFreq = new Uint32Array(19);
  for (const [s] of items) clFreq[s]++;
  const clLens = codeLengths(clFreq, 7);
  let hclen = 19;
  while (hclen > 4 && clLens[CL_ORDER[hclen - 1]] === 0) hclen--;
  let dynTokenBits = extraBits;
  let fixTokenBits = extraBits;
  for (let s = 0; s < 288; s++) {
    dynTokenBits += llFreq[s] * llLens[s];
    fixTokenBits += llFreq[s] * FIXED_LL_BITS[s];
  }
  for (let s = 0; s < 30; s++) {
    dynTokenBits += dFreq[s] * dLens[s];
    fixTokenBits += dFreq[s] * 5;
  }
  let headerBits = 3 + 14 + 3 * hclen;
  for (const [s, , eb] of items) headerBits += clLens[s] + eb;
  return {
    llLens,
    dLens,
    clLens,
    hlit,
    hdist,
    hclen,
    items,
    llCodes: canonicalCodes(llLens).codes,
    dCodes: canonicalCodes(dLens).codes,
    clCodes: canonicalCodes(clLens).codes,
    dynBits: headerBits + dynTokenBits,
    fixBits: 3 + fixTokenBits,
  };
}

function writeDynamic(w: BitWriter, tokens: number[][], info: DynInfo, bfinal: boolean): void {
  w.bits(bfinal ? 1 : 0, 1);
  w.bits(2, 2);
  w.bits(info.hlit - 257, 5);
  w.bits(info.hdist - 1, 5);
  w.bits(info.hclen - 4, 4);
  for (let i = 0; i < info.hclen; i++) w.bits(info.clLens[CL_ORDER[i]], 3);
  for (const [s, v, eb] of info.items) {
    w.bits(reverseBits(info.clCodes[s], info.clLens[s]), info.clLens[s]);
    if (eb) w.bits(v, eb);
  }
  for (const t of tokens) {
    w.bits(reverseBits(info.llCodes[t[0]], info.llLens[t[0]]), info.llLens[t[0]]);
    if (t.length > 4) {
      w.bits(t[2], t[3]);
      w.bits(reverseBits(info.dCodes[t[1]], info.dLens[t[1]]), info.dLens[t[1]]);
      w.bits(t[4], t[5]);
    }
  }
  w.bits(reverseBits(info.llCodes[256], info.llLens[256]), info.llLens[256]);
}

function writeFixed(w: BitWriter, tokens: number[][], bfinal: boolean): void {
  const llCodes = canonicalCodes(FIXED_LL_BITS).codes;
  const dCodes = canonicalCodes(FIXED_D_LENS).codes;
  w.bits(bfinal ? 1 : 0, 1);
  w.bits(1, 2);
  for (const t of tokens) {
    w.bits(reverseBits(llCodes[t[0]], FIXED_LL_BITS[t[0]]), FIXED_LL_BITS[t[0]]);
    if (t.length > 4) {
      w.bits(t[2], t[3]);
      w.bits(reverseBits(dCodes[t[1]], 5), 5);
      w.bits(t[4], t[5]);
    }
  }
  w.bits(reverseBits(llCodes[256], FIXED_LL_BITS[256]), FIXED_LL_BITS[256]);
}

function encodeBlockInto(w: BitWriter, tokens: number[][], bfinal: boolean): void {
  const info = dynamicInfo(tokens);
  if (info.dynBits <= info.fixBits) writeDynamic(w, tokens, info, bfinal);
  else writeFixed(w, tokens, bfinal);
}

function tokenLen(t: number[]): number {
  return t.length === 4 ? 1 : LEN_BASE[t[0] - 257] + t[2];
}

function zlibWrap(deflate: Uint8Array, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(2 + deflate.length + 4);
  out[0] = 0x78;
  out[1] = 0x9c;
  out.set(deflate, 2);
  const ad = adler32(data);
  out[2 + deflate.length] = (ad >>> 24) & 255;
  out[3 + deflate.length] = (ad >>> 16) & 255;
  out[4 + deflate.length] = (ad >>> 8) & 255;
  out[5 + deflate.length] = ad & 255;
  return out;
}

/** Encode tokens split into nBlocks contiguous blocks by raw position. */
function encodeBlocked(tokens: number[][], data: Uint8Array, nBlocks: number): Uint8Array {
  if (nBlocks <= 1) {
    const w = new BitWriter(tokens.length * 3 + 4096);
    encodeBlockInto(w, tokens, true);
    return zlibWrap(w.finish(), data);
  }
  const total = data.length;
  const bounds: number[] = [];
  let acc = 0;
  let bi = 1;
  for (let i = 0; i < tokens.length; i++) {
    acc += tokenLen(tokens[i]);
    while (bi < nBlocks && acc >= Math.floor((total * bi) / nBlocks)) {
      bounds.push(i + 1);
      bi++;
    }
  }
  const slices: number[][][] = [];
  let start = 0;
  for (let b = 0; b < nBlocks; b++) {
    const end = b < bounds.length ? bounds[b] : tokens.length;
    if (end > start) slices.push(tokens.slice(start, end));
    start = end;
  }
  const w = new BitWriter(tokens.length * 3 + 4096);
  slices.forEach((s, idx) => encodeBlockInto(w, s, idx === slices.length - 1));
  return zlibWrap(w.finish(), data);
}

/** Custom deflate: greedy tokens, best of 1/4/8 blocks. */
function myDeflate(data: Uint8Array): Uint8Array {
  const tokens = greedyTokens(data);
  let best: Uint8Array | null = null;
  for (const nb of [1, 4, 8]) {
    const enc = encodeBlocked(tokens, data, nb);
    if (best === null || enc.length < best.length) best = enc;
  }
  return best!;
}

function zlibBest(data: Uint8Array): Uint8Array {
  const a = deflateSync(data, { level: 9, memLevel: 9 });
  const b = deflateSync(data, { level: 9, memLevel: 9, strategy: 1 });
  return a.length <= b.length ? a : b;
}

// ---------- PNG write ----------
function writePng(width: number, height: number, form: Form, zlibStream: Uint8Array): Uint8Array {
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, width);
  dv.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = form.colourType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const parts: Uint8Array[] = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
  ];
  if (form.colourType === 3 && form.plte) parts.push(chunk('PLTE', form.plte));
  if (form.trns) parts.push(chunk('tRNS', form.trns));
  parts.push(chunk('IDAT', zlibStream));
  parts.push(chunk('IEND', new Uint8Array(0)));
  const total = parts.reduce((a, b) => a + b.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

// ---------- compress one image ----------
function compress(width: number, height: number, rgba: Uint8Array): Uint8Array {
  const a = analyse(rgba);
  const forms = formsOf(rgba, a);
  let bestForm: Form | null = null;
  let bestFiltered: Uint8Array | null = null;
  let bestSize = Infinity;
  for (const form of forms) {
    for (const choice of form.filters) {
      const f = filtered(form.samples, width, height, form.bpp, choice);
      const size = deflateSync(f, { level: 6, memLevel: 9 }).length;
      if (size < bestSize) {
        bestSize = size;
        bestForm = form;
        bestFiltered = f;
      }
    }
  }
  const data = bestFiltered!;
  const z = zlibBest(data);
  const m = myDeflate(data);
  const stream = z.length <= m.length ? z : m;
  return writePng(width, height, bestForm!, stream);
}

// ---------- main ----------
const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(INPUT_DIR).sort()) {
  const inPath = INPUT_DIR + '/' + id + '/image.png';
  const { width, height, rgba } = decodePng(readFileSync(inPath));
  const out = compress(width, height, rgba);
  mkdirSync(OUTPUT_DIR + '/' + id, { recursive: true });
  writeFileSync(OUTPUT_DIR + '/' + id + '/image.png', out);
}
