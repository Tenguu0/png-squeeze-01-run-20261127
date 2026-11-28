// png-squeeze-01-run-20261127 entry: squeeze 1280x720 RGBA screenshots into the
// smallest lossless PNG. Pipeline per image:
//   1. Decode the stored input PNG (general PNG decode: inflate + unfilter).
//   2. Try colour-type reductions (palette <=256 colours, grey, grey+alpha, RGB,
//      RGBA, tRNS-keyed grey/RGB) and per-row filters (fixed 0/1/2/4, min-sum,
//      fewest-distinct-pairs), screened by zlib level 6, smallest wins (the kit
//      scale screen, without its brute-force pass: measured ~0.7% for ~25% of
//      the wall budget, and the optimal-parse deflate recovers most of it).
//   3. Deflate the winner's filtered data with a custom optimal-parsing deflate
//      (hash-chain lazy match search over the whole stream, shortest-path
//      parse per 256 KiB chunk with fixed Huffman costs, length-limited
//      dynamic Huffman per block), falling back to Node zlib level 9 whenever
//      it is smaller (deterministic: the choice is by byte size, never by
//      the clock).
// Deterministic: fixed work budgets everywhere; no clock, environment or random
// input is read. Only Node built-ins are used.
import { inflateSync, deflateSync, constants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------- PNG codec
const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));
function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}
function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}
function decodePng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = SIGNATURE.length;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), bitDepth: data[8], colourType: data[9] };
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  const { width, height, bitDepth, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3]; lut[e * 4 + 1] = palette[e * 3 + 1]; lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = lut[e * 4]; rgba[d + 1] = lut[e * 4 + 1]; rgba[d + 2] = lut[e * 4 + 2]; rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { width, height, bitDepth, colourType, rgba };
}

// ---------------------------------------------------------------- filters
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}
const BRUTE_CONTEXT = 32768;
function filtered(samples, width, height, bpp, choice, raw = new Uint8Array(height * (width * bpp + 1))) {
  const stride = width * bpp;
  const trial = Array.from({ length: 5 }, (_, t) => {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    return row;
  });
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
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') {
        stamp++;
        let n = 0;
        const row = trial[t].subarray(1);
        for (let i = 1; i < row.length; i++) {
          const pair = (row[i - 1] << 8) | row[i];
          if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
        }
        cost = n;
      } else {
        cost = deflateSync(trial[t], before.length === 0 ? { level: 4, memLevel: 9 } : { level: 4, memLevel: 9, dictionary: before }).length;
      }
      if (cost < best) { best = cost; type = t; }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---------------------------------------------------------------- forms
function wordsOf(rgba) {
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  return new Uint32Array(at.buffer, at.byteOffset, at.length >>> 2);
}
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  const colours = many ? null : [...counts.keys()].map((c) => {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
  });
  return { opaque, grey, colours };
}
function transparentKey(rgba, grey) {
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
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}
function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}
function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const [order, filters] of [['count', [0]], ['luminance', [0, 'minsum', 'brute']]]) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: [0, 1, 2, 4, 'minsum', 'pairs', 'brute'] });
  return forms;
}
const chunkBytes = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
const SCREEN = Object.freeze({ level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY });

// Screen all forms x cheap filter choices with zlib level 6; return the winner.
// Brute-force per-row filter search is deliberately not run: on the practice
// set it buys ~0.7% for ~25% of the 60 s wall budget, and the optimal-parse
// deflate below recovers most of the difference.
function screenCheap(rgba, width, height) {
  let best = null;
  let spare = null;
  for (const form of formsOf(rgba)) {
    const size = height * (width * form.bpp + 1);
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      if (choice === 'brute') continue;
      const data = filtered(form.samples, width, height, form.bpp, choice, spare !== null && spare.length === size ? spare : new Uint8Array(size));
      spare = null;
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + chunks;
      if (best === null || bytes < best.bytes) {
        if (best !== null) spare = best.data;
        best = { form, choice, data, bytes };
      } else spare = data;
    }
  }
  return best;
}

// ---------------------------------------------------------------- custom deflate
// Optimal-parsing DEFLATE (zopfli-style, one iteration): hash-chain lazy match
// search over the whole stream (one warm dictionary, so matches may cross the
// Huffman-block boundaries), shortest-path parse per 256 KiB chunk with fixed
// Huffman costs (candidate lengths: the longest length in each length code),
// length-limited dynamic Huffman per block (fixed-Huffman fallback per block).
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
function lenCodeOf(len) {
  let lo = 0, hi = 28;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (LEN_BASE[mid] <= len) lo = mid; else hi = mid - 1; }
  return lo;
}
function distCodeOf(d) {
  let lo = 0, hi = 29;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (DIST_BASE[mid] <= d) lo = mid; else hi = mid - 1; }
  return lo;
}
// Length-limited Huffman lengths: heap-built tree + zlib gen_bitlen overflow fix.
function huffmanLengths(freq, maxLen) {
  const n = freq.length;
  const syms = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  if (syms.length === 0) return new Uint8Array(n);
  if (syms.length === 1) { const o = new Uint8Array(n); o[syms[0]] = 1; return o; }
  const m = syms.length;
  const w = new Float64Array(2 * m);
  const left = new Int32Array(2 * m).fill(-1);
  const right = new Int32Array(2 * m).fill(-1);
  for (let i = 0; i < m; i++) { w[i] = freq[syms[i]]; left[i] = syms[i]; }
  const h = new Int32Array(2 * m);
  let hn = 0;
  const less = (a, b) => w[a] < w[b] || (w[a] === w[b] && a < b);
  const push = (x) => { let i = hn++; h[i] = x; while (i > 0) { const p = (i - 1) >> 1; if (!less(h[i], h[p])) break; const t = h[i]; h[i] = h[p]; h[p] = t; i = p; } };
  const pop = () => { const top = h[0]; h[0] = h[--hn]; let i = 0; for (;;) { const l = i * 2 + 1, r = l + 1; let mm = i; if (l < hn && less(h[l], h[mm])) mm = l; if (r < hn && less(h[r], h[mm])) mm = r; if (mm === i) break; const t = h[i]; h[i] = h[mm]; h[mm] = t; i = mm; } return top; };
  for (let i = 0; i < m; i++) push(i);
  let next = m;
  while (hn > 1) { const a = pop(), b = pop(); w[next] = w[a] + w[b]; left[next] = a; right[next] = b; push(next); next++; }
  const root = pop();
  const trueDepth = new Int32Array(n);
  const stack = [[root, 0]];
  let overflow = 0;
  while (stack.length) {
    const [x, d] = stack.pop();
    if (x < m) { trueDepth[left[x]] = d; if (d > maxLen) overflow++; }
    else { stack.push([left[x], d + 1]); stack.push([right[x], d + 1]); }
  }
  const bl = new Int32Array(maxLen + 1);
  for (const s of syms) bl[Math.min(trueDepth[s], maxLen)]++;
  while (overflow > 0) {
    let bits = maxLen - 1;
    while (bits > 0 && bl[bits] === 0) bits--;
    bl[bits]--; bl[bits + 1] += 2; bl[maxLen]--; overflow -= 2;
  }
  const order = [...syms].sort((a, b) => freq[b] - freq[a] || a - b);
  const lens = new Uint8Array(n);
  let idx = 0;
  for (let bits = 1; bits <= maxLen; bits++) for (let k = 0; k < bl[bits]; k++) lens[order[idx++]] = bits;
  return lens;
}
function codesFromLengths(lens) {
  let maxLen = 0;
  for (let i = 0; i < lens.length; i++) if (lens[i] > maxLen) maxLen = lens[i];
  const bl = new Int32Array(maxLen + 1);
  for (let i = 0; i < lens.length; i++) if (lens[i]) bl[lens[i]]++;
  const next = new Int32Array(maxLen + 1);
  let code = 0;
  for (let b = 1; b <= maxLen; b++) { code = (code + bl[b - 1]) << 1; next[b] = code; }
  const codes = new Uint32Array(lens.length);
  for (let i = 0; i < lens.length; i++) if (lens[i]) codes[i] = next[lens[i]]++;
  return { codes, lens };
}
function revBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) { r = (r << 1) | (code & 1); code >>>= 1; }
  return r;
}
class BitWriter {
  constructor(cap) { this.buf = new Uint8Array(Math.max(cap, 1024)); this.pos = 0; this.bitbuf = 0; this.bitcnt = 0; }
  ensure(n) { if (this.pos + n > this.buf.length) { const nb = new Uint8Array(Math.max(this.buf.length * 2, this.pos + n + 1024)); nb.set(this.buf.subarray(0, this.pos)); this.buf = nb; } }
  bits(code, len) {
    while (len > 0) {
      const take = Math.min(len, 8 - this.bitcnt);
      this.bitbuf |= (code & ((1 << take) - 1)) << this.bitcnt;
      this.bitcnt += take;
      code >>>= take; len -= take;
      if (this.bitcnt === 8) { this.ensure(1); this.buf[this.pos++] = this.bitbuf; this.bitbuf = 0; this.bitcnt = 0; }
    }
  }
  align() { if (this.bitcnt > 0) { this.ensure(1); this.buf[this.pos++] = this.bitbuf; this.bitbuf = 0; this.bitcnt = 0; } }
  bytes() { return this.buf.subarray(0, this.pos); }
}
function adler32(buf) {
  let a = 1, b = 0;
  for (let i = 0; i < buf.length;) {
    const end = Math.min(buf.length, i + 5552);
    for (; i < end; i++) { a += buf[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}
const FIXED_LIT_LEN = new Uint8Array(288);
{ for (let i = 0; i < 144; i++) FIXED_LIT_LEN[i] = 8; for (let i = 144; i < 256; i++) FIXED_LIT_LEN[i] = 9; for (let i = 256; i < 280; i++) FIXED_LIT_LEN[i] = 7; for (let i = 280; i < 288; i++) FIXED_LIT_LEN[i] = 8; }
const FIXED_DIST_LEN = new Uint8Array(30).fill(5);

class Matcher {
  constructor(data) { this.d = data; this.n = data.length; this.head = new Int32Array(32768).fill(-1); this.prev = new Int32Array(this.n); }
  hash(p) { const d = this.d; return (((d[p] << 10) ^ (d[p + 1] << 5) ^ d[p + 2]) & 32767); }
  insert(p) { if (p + 3 > this.n) return; const h = this.hash(p); this.prev[p] = this.head[h]; this.head[h] = p; }
  find(p, maxLen, limit, niceLen = 258) {
    const d = this.d, n = this.n;
    if (p + 3 > n) return [0, 0];
    const maxPossible = Math.min(maxLen, n - p);
    let bestLen = 0, bestDist = 0;
    let cand = this.head[this.hash(p)];
    let chain = 0, lim = limit;
    while (cand !== -1 && chain++ < lim) {
      const dist = p - cand;
      if (dist > 32768) break;
      if (bestLen >= 32) lim = limit >> 2;
      if (bestLen > 0 && d[cand + bestLen] !== d[p + bestLen]) { cand = this.prev[cand]; continue; }
      let l = 0;
      while (l < maxPossible && d[cand + l] === d[p + l]) l++;
      if (l > bestLen) { bestLen = l; bestDist = dist; if (l >= maxPossible || l >= niceLen) break; }
      cand = this.prev[cand];
    }
    return [bestLen, bestDist];
  }
}
function tokenizeLazy(data, chainLimit) {
  const n = data.length;
  const m = new Matcher(data);
  const syms = new Int32Array(n + 16), lens = new Int32Array(n + 16), dists = new Int32Array(n + 16);
  let ntok = 0, p = 0;
  while (p < n) {
    if (p + 3 <= n) {
      const [len1, dist1] = m.find(p, 258, chainLimit);
      if (len1 >= 3) {
        let useMatch = true;
        if (p + 1 + 3 <= n) { const [len2] = m.find(p + 1, 258, chainLimit); if (len2 > len1) useMatch = false; }
        if (useMatch) {
          syms[ntok] = 257 + lenCodeOf(len1); lens[ntok] = len1; dists[ntok] = dist1; ntok++;
          const end = Math.min(p + len1, n);
          for (let q = p; q < end; q++) m.insert(q);
          p = end; continue;
        }
      }
      syms[ntok] = data[p]; lens[ntok] = 0; dists[ntok] = 0; ntok++;
      m.insert(p); p++;
    } else {
      syms[ntok] = data[p]; lens[ntok] = 0; dists[ntok] = 0; ntok++;
      p++;
    }
  }
  return { syms: syms.subarray(0, ntok), lens: lens.subarray(0, ntok), dists: dists.subarray(0, ntok), ntok };
}
function freqsOf(syms, dists, a, b) {
  const litFreq = new Uint32Array(286), distFreq = new Uint32Array(30);
  for (let i = a; i < b; i++) { litFreq[syms[i]]++; if (dists[i] > 0) distFreq[distCodeOf(dists[i])]++; }
  litFreq[256] = 1;
  let litCount = 0; for (let i = 0; i < 286; i++) if (litFreq[i]) litCount++;
  if (litCount < 2) { for (let i = 0; i < 286; i++) if (!litFreq[i]) { litFreq[i] = 1; break; } }
  let distCount = 0; for (let i = 0; i < 30; i++) if (distFreq[i]) distCount++;
  if (distCount === 0) distFreq[0] = 1;
  return { litFreq, distFreq };
}
function makeTransTable(litLens) {
  const table = new Array(259);
  for (let bl = 0; bl <= 258; bl++) {
    const list = [];
    for (let ci = 0; ci < 29; ci++) {
      const base = LEN_BASE[ci];
      if (base > bl) break;
      const upper = ci === 28 ? 258 : LEN_BASE[ci + 1] - 1;
      list.push([Math.min(upper, bl), litLens[257 + ci] + LEN_EXTRA[ci]]);
    }
    table[bl] = list;
  }
  return table;
}
function dpChunk(data, m, lo, hi, litLens, distLens, chainLimit, transTable) {
  const n = hi - lo;
  const bestLen = new Uint16Array(n);
  const bestDist = new Int32Array(n);
  for (let p = 0; p < n; p++) {
    const gp = lo + p;
    if (gp + 3 <= data.length) { const [l, dist] = m.find(gp, 258, chainLimit); bestLen[p] = l; bestDist[p] = dist; }
    m.insert(gp);
  }
  const INF = 1e9;
  const cost = new Int32Array(n + 1).fill(INF);
  const prevPos = new Int32Array(n + 1);
  const prevLen = new Int32Array(n + 1);
  const prevDist = new Int32Array(n + 1);
  cost[0] = 0;
  for (let p = 0; p < n; p++) {
    const c = cost[p];
    if (c === INF) continue;
    const lc = c + (litLens[data[lo + p]] || 999);
    if (lc < cost[p + 1]) { cost[p + 1] = lc; prevPos[p + 1] = p; prevLen[p + 1] = 0; prevDist[p + 1] = 0; }
    const bl = bestLen[p];
    if (bl >= 3) {
      const dist = bestDist[p];
      const dc = distLens[distCodeOf(dist)] + DIST_EXTRA[distCodeOf(dist)];
      const trans = transTable[bl];
      for (let k = 0; k < trans.length; k++) {
        const L = trans[k][0];
        if (p + L > n) break;
        const nc = c + trans[k][1] + dc;
        if (nc < cost[p + L]) { cost[p + L] = nc; prevPos[p + L] = p; prevLen[p + L] = L; prevDist[p + L] = dist; }
      }
    }
  }
  const syms = [], lens = [], dists = [];
  let p = n;
  while (p > 0) {
    const pp = prevPos[p], L = prevLen[p];
    if (L === 0) { syms.push(data[lo + pp]); lens.push(0); dists.push(0); }
    else { syms.push(257 + lenCodeOf(L)); lens.push(L); dists.push(prevDist[p]); }
    p = pp;
  }
  syms.reverse(); lens.reverse(); dists.reverse();
  return { syms: Int32Array.from(syms), lens: Int32Array.from(lens), dists: Int32Array.from(dists), ntok: syms.length };
}
function emitBlock(w, syms, lens, dists, a, b, isLast) {
  const { litFreq, distFreq } = freqsOf(syms, dists, a, b);
  const litLens = huffmanLengths(litFreq, 15);
  const distLens = huffmanLengths(distFreq, 15);
  let dynBits = 7;
  for (let i = a; i < b; i++) { const s = syms[i]; dynBits += litLens[s]; if (s >= 257) dynBits += LEN_EXTRA[s - 257] + DIST_EXTRA[distCodeOf(dists[i])]; }
  let fixBits = 7;
  for (let i = a; i < b; i++) { const s = syms[i]; fixBits += FIXED_LIT_LEN[s]; if (s >= 257) fixBits += LEN_EXTRA[s - 257] + DIST_EXTRA[distCodeOf(dists[i])]; }
  let hlit = 286, hdist = 30;
  while (hlit > 257 && litLens[hlit - 1] === 0) hlit--;
  while (hdist > 1 && distLens[hdist - 1] === 0) hdist--;
  const allLens = [];
  for (let i = 0; i < hlit; i++) allLens.push(litLens[i]);
  for (let i = 0; i < hdist; i++) allLens.push(distLens[i]);
  const clSeq = [];
  {
    let i = 0;
    while (i < allLens.length) {
      const v = allLens[i]; let run = 1;
      while (i + run < allLens.length && allLens[i + run] === v) run++;
      if (v === 0) { let r = run; while (r >= 11) { const take = Math.min(r, 138); clSeq.push([18, take - 11, 7]); r -= take; } if (r >= 3) clSeq.push([17, r - 3, 3]); else for (let k = 0; k < r; k++) clSeq.push([0, 0, 0]); }
      else { clSeq.push([v, 0, 0]); let r = run - 1; while (r >= 3) { const take = Math.min(r, 6); clSeq.push([16, take - 3, 2]); r -= take; } for (let k = 0; k < r; k++) clSeq.push([v, 0, 0]); }
      i += run;
    }
  }
  const clFreq = new Uint32Array(19);
  for (const [s] of clSeq) clFreq[s]++;
  const clLens = huffmanLengths(clFreq, 7);
  let hclen = 19;
  while (hclen > 4 && clLens[CL_ORDER[hclen - 1]] === 0) hclen--;
  let headerBits = 5 + 5 + 4 + 3 * hclen;
  for (const [s, , eb] of clSeq) headerBits += clLens[s] + eb;
  dynBits += headerBits;
  const useFixed = fixBits <= dynBits;
  w.bits(isLast ? 1 : 0, 1);
  if (useFixed) {
    w.bits(1, 2);
    const fl = codesFromLengths(FIXED_LIT_LEN), fd = codesFromLengths(FIXED_DIST_LEN);
    for (let i = a; i < b; i++) {
      const s = syms[i];
      w.bits(revBits(fl.codes[s], FIXED_LIT_LEN[s]), FIXED_LIT_LEN[s]);
      if (s >= 257) { const li = s - 257; w.bits(lens[i] - LEN_BASE[li], LEN_EXTRA[li]); const dc = distCodeOf(dists[i]); w.bits(revBits(fd.codes[dc], 5), 5); w.bits(dists[i] - DIST_BASE[dc], DIST_EXTRA[dc]); }
    }
    w.bits(revBits(fl.codes[256], 7), 7);
  } else {
    w.bits(2, 2);
    w.bits(hlit - 257, 5); w.bits(hdist - 1, 5); w.bits(hclen - 4, 4);
    for (let i = 0; i < hclen; i++) w.bits(clLens[CL_ORDER[i]], 3);
    const cl = codesFromLengths(clLens);
    for (const [s, extra, eb] of clSeq) { w.bits(revBits(cl.codes[s], clLens[s]), clLens[s]); if (eb) w.bits(extra, eb); }
    const ll = codesFromLengths(litLens), dl = codesFromLengths(distLens);
    for (let i = a; i < b; i++) {
      const s = syms[i];
      w.bits(revBits(ll.codes[s], litLens[s]), litLens[s]);
      if (s >= 257) { const li = s - 257; w.bits(lens[i] - LEN_BASE[li], LEN_EXTRA[li]); const dc = distCodeOf(dists[i]); w.bits(revBits(dl.codes[dc], distLens[dc]), distLens[dc]); w.bits(dists[i] - DIST_BASE[dc], DIST_EXTRA[dc]); }
    }
    w.bits(revBits(ll.codes[256], litLens[256]), litLens[256]);
  }
}
// The custom deflate stream of `data`: lazy tokenize once for Huffman costs,
// then one optimal-parse pass per 256 KiB chunk (warm matcher across chunks).
function deflateCustom(data, chainLimit = 128, chunkSize = 262144) {
  const n = data.length;
  const w = new BitWriter(n + 65536);
  w.ensure(2);
  w.buf[w.pos++] = 0x78; w.buf[w.pos++] = 0x9c;
  const lazy = tokenizeLazy(data, chainLimit);
  const { litFreq, distFreq } = freqsOf(lazy.syms, lazy.dists, 0, lazy.ntok);
  const litLens = huffmanLengths(litFreq, 15);
  const distLens = huffmanLengths(distFreq, 15);
  const transTable = makeTransTable(litLens);
  const m = new Matcher(data);
  let off = 0;
  while (off < n) {
    const hi = Math.min(n, off + chunkSize);
    const toks = dpChunk(data, m, off, hi, litLens, distLens, chainLimit, transTable);
    emitBlock(w, toks.syms, toks.lens, toks.dists, 0, toks.ntok, hi >= n);
    off = hi;
  }
  w.align();
  const ad = adler32(data);
  w.ensure(4);
  w.buf[w.pos++] = (ad >>> 24) & 0xff; w.buf[w.pos++] = (ad >>> 16) & 0xff; w.buf[w.pos++] = (ad >>> 8) & 0xff; w.buf[w.pos++] = ad & 0xff;
  return w.bytes();
}
// Best of the custom optimal-parse deflate and Node zlib level 9, by size.
function deflateBest(data) {
  const z9 = deflateSync(data, { level: 9 });
  const custom = deflateCustom(data);
  return custom.length < z9.length ? custom : z9;
}

// ---------------------------------------------------------------- main
// Per-instance pipeline (deterministic, fixed work budgets):
//   decode PNG -> validate 1280x720 RGBA 8-bit -> colour-type reduction
//   -> per-row filter search -> optimal-parse deflate (zlib-9 fallback).
// No clock, environment or random input is read; identical inputs give
// byte-identical outputs.
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
// Input-validation gate: every instance is a 1280x720 RGBA 8-bit screenshot
// (stored PNG, colour type 6). The decoder always expands to RGBA 8-bit, so
// these checks are O(1) and never change output bytes for a valid instance.
function validateImage(id, image) {
  if (image.width !== 1280 || image.height !== 720) {
    throw new Error(`instance ${id}: expected 1280x720 image, got ${image.width}x${image.height}`);
  }
  if (image.bitDepth !== 8 || image.colourType !== 6) {
    throw new Error(`instance ${id}: expected RGBA 8-bit input (colour type 6, bit depth 8), got colour type ${image.colourType}, bit depth ${image.bitDepth}`);
  }
  if (image.rgba.length !== 1280 * 720 * 4) {
    throw new Error(`instance ${id}: expected 1280*720*4 RGBA bytes, got ${image.rgba.length}`);
  }
}
for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  validateImage(id, image);
  const best = screenCheap(image.rgba, image.width, image.height);
  const idat = deflateBest(best.data);
  const chunks = [['IHDR', ihdrOf(image.width, image.height, best.form.colourType)]];
  if (best.form.plte !== null) chunks.push(['PLTE', best.form.plte]);
  if (best.form.trns !== null) chunks.push(['tRNS', best.form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), pngOf(chunks));
}

