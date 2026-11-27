// png-squeeze-01 — squeeze screenshots into the smallest lossless PNG.
//
// Reads every /input/<id>/image.png (a stored RGBA PNG, 1280x720) and writes
// /output/<id>/image.png holding the exact same pixels in as few bytes as it
// can. Pure Node 22, no dependencies, one wall budget shared across the set.
//
// How it wins bytes:
//   - Colour-type reduction: a palette (type 3, transparent entries first) when
//     the image holds at most 256 colours; grey (type 0) or grey+alpha (type 4)
//     when every pixel is grey; a tRNS key instead of an alpha channel when a
//     single fully-transparent value is the only non-opaque one; RGB/RGBA else.
//   - Filter choice per row: the minimum-sum heuristic, the fewest-distinct-
//     byte-pairs heuristic, fixed filters, and brute force (each of the five
//     filters weighed by a real deflate of the row after the 32 KiB before it).
//   - The winning filtered stream is deflated at zlib level 9 (memLevel 9),
//     trying the default and the filtered strategy, keeping the smallest.
//   - Only IHDR, PLTE, tRNS, IDAT and IEND are written, one IDAT, bit depth 8.
//   - The output directory is never deleted (on the grader /output is a mount
//     point); only its contents are created or overwritten.

import { deflateSync, inflateSync, constants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const START = Date.now();
const WALL_MS = 52000; // the set's wall is 60 s; keep a margin
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

function elapsed() {
  return Date.now() - START;
}

// ---------------------------------------------------------------- PNG codec

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

function pngOf(chunks) {
  let size = 8;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let at = 8;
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

/** Paeth predictor of PNG filter 4. */
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/**
 * Filter one row: `cur` (stride samples), `prev` the row above or null,
 * into `out` (stride bytes). bpp is the bytes of one pixel.
 */
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

/** Sum of a filtered row's bytes read as signed values, absolute. */
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

/** How many distinct pairs of neighbouring bytes a filtered row holds. */
function pairsOf(row, seen, stamp) {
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
 * Decode a stored PNG (colour type 6, any filter) to RGBA. Throws on bad input.
 */
function decodePng(bytes) {
  const sig = [137, 80, 78, 71, 13, 10, 26, 10];
  for (let i = 0; i < 8; i++) if (bytes[i] !== sig[i]) throw new Error('not a PNG');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = -1;
  const idat = [];
  while (at + 8 <= bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      width = dv.getUint32(0);
      height = dv.getUint32(4);
      colourType = data[9];
      if (data[8] !== 8 || data[12] !== 0) throw new Error('unsupported PNG');
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
  }
  if (colourType !== 6) throw new Error('expected colour type 6, got ' + colourType);
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  const stride = width * 4;
  const rgba = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) {
      rgba.set(raw.subarray(src, src + stride), o);
    } else if (ft === 1) {
      for (let i = 0; i < stride; i++) rgba[o + i] = raw[src + i] + (i >= 4 ? rgba[o + i - 4] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) rgba[o + i] = raw[src + i] + (y > 0 ? rgba[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        rgba[o + i] = raw[src + i] + (((i >= 4 ? rgba[o + i - 4] : 0) + (y > 0 ? rgba[p + i] : 0)) >> 1);
      }
    } else if (ft === 4) {
      for (let i = 0; i < stride; i++) {
        const a = i >= 4 ? rgba[o + i - 4] : 0;
        const b = y > 0 ? rgba[p + i] : 0;
        const c = y > 0 && i >= 4 ? rgba[p + i - 4] : 0;
        rgba[o + i] = raw[src + i] + paeth(a, b, c);
      }
    } else {
      throw new Error('bad filter type ' + ft);
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------- analysis

/** What the image holds: opaque, grey, and its colours when at most 256. */
function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const r = rgba[d];
    const g = rgba[d + 1];
    const b = rgba[d + 2];
    const a = rgba[d + 3];
    if (a !== 255) opaque = false;
    if (r !== g || r !== b) grey = false;
    if (!many) {
      const key = ((r * 256 + g) * 256 + b) * 256 + a;
      const k = counts.get(key);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(key, 1);
      } else {
        counts.set(key, k + 1);
      }
    }
  }
  let colours = null;
  if (!many) {
    colours = [...counts.entries()].map(([key, count]) => ({
      rgba: [(key >>> 24) & 255, (key >>> 16) & 255, (key >>> 8) & 255, key & 255],
      word: key,
      count,
    }));
  }
  return { opaque, grey, colours };
}

/**
 * The one fully transparent value the image may key by tRNS instead of an
 * alpha channel: every pixel opaque or that exact value at alpha 0, and no
 * opaque pixel of the same value. Null when there is none.
 */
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

/** Palette entries in the order a trial writes them: transparent first, then by `order`. */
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

/** The palette form: {plte, trns, indices}. */
function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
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
    const key = ((rgba[d] * 256 + rgba[d + 1]) * 256 + rgba[d + 2]) * 256 + rgba[d + 3];
    indices[i] = index.get(key);
  }
  return { plte, trns, indices };
}

/** The image's samples in colour type `ct` (0, 2, 4 or 6) from its RGBA. */
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) {
      out[s] = rgba[d];
    } else if (ct === 4) {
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

// ---------------------------------------------------------------- filtering

const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

/**
 * The raw data of an image of `samples` (height rows of width x bpp samples),
 * each row behind its filter byte. `choice` is a fixed filter type (0-4), or
 * 'minsum', 'pairs' or 'brute' (per-row choice, lowest type on a tie).
 * Brute force weighs each trial by a real deflate of the row after the 32 KiB
 * written before it.
 */
function filterImage(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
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
      if (choice === 'minsum') {
        cost = signedSum(trial[t].subarray(1));
      } else if (choice === 'pairs') {
        cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      } else {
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

// ---------------------------------------------------------------- encoding

/** The PNG bytes of one form, trying filter choices and keeping the smallest. */
function encodeForm(form, width, height, allowBrute, rushed) {
  const { colourType, bpp, samples, plte, trns } = form;
  const head = [['IHDR', ihdrOf(width, height, colourType)]];
  if (plte) head.push(['PLTE', plte]);
  if (trns) head.push(['tRNS', trns]);

  // Screen every filter choice by real deflates. Level 9 is not always the
  // smallest: on some rows level 6 wins (its match search decides
  // differently), so each choice is weighed at both levels. The filtered and
  // RLE strategies are then tried on the two best streams: on flat images
  // they can win thousands of bytes over the default strategy.
  const ranked = [];
  const debug = [];
  for (const choice of form.filters) {
    if (choice === 'brute' && !allowBrute) continue;
    const raw = filterImage(samples, width, height, bpp, choice);
    const levels = rushed
      ? [{ level: 9, memLevel: 9 }]
      : [
          { level: 6, memLevel: 8 },
          { level: 9, memLevel: 9 },
        ];
    for (const opts of levels) {
      const comp = deflateSync(raw, opts);
      if (process.env.PS_DEBUG) debug.push(`${choice}@${opts.level}:${comp.length}`);
      ranked.push({ raw, comp, bytes: comp.length });
    }
  }
  ranked.sort((a, b) => a.bytes - b.bytes);
  const finalists = [];
  for (const r of ranked) {
    if (!finalists.some((f) => f.raw === r.raw)) finalists.push(r);
    if (finalists.length === 2) break;
  }
  // Seed with the best stream the screen already found; the extra strategies
  // below only replace it when they genuinely write fewer bytes.
  let bestComp = ranked[0].comp;
  for (const f of finalists) {
    for (const opts of [
      { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY },
      { level: 9, memLevel: 9, strategy: constants.Z_FILTERED },
      { level: 6, memLevel: 8, strategy: constants.Z_FILTERED },
      { level: 9, memLevel: 9, strategy: constants.Z_RLE },
    ]) {
      const comp = deflateSync(f.raw, opts);
      if (bestComp === null || comp.length < bestComp.length) bestComp = comp;
    }
  }
  const png = pngOf([...head, ['IDAT', new Uint8Array(bestComp)], ['IEND', new Uint8Array(0)]]);
  if (process.env.PS_DEBUG) console.error(`  ct${colourType} ${debug.join(' ')} -> ${png.length}`);
  return png;
}

/** The forms one image can be written in, each with its filter choices. */
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const [order, filters] of [
      ['count', [0]],
      ['luminance', [0, 'minsum', 'brute']],
    ]) {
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
  } else if (opaque) {
    ct = 2;
  } else if (key !== null) {
    ct = 2;
    trns = Uint8Array.of(0, key >> 16, 0, (key >> 8) & 255, 0, key & 255);
  } else {
    ct = 6;
  }
  forms.push({
    colourType: ct,
    bpp: ct === 0 ? 1 : ct === 4 ? 2 : ct === 2 ? 3 : 4,
    samples: samplesOf(rgba, ct),
    plte: null,
    trns,
    filters: [0, 1, 2, 4, 'minsum', 'pairs', 'brute'],
  });
  return forms;
}

// ---------------------------------------------------------------- main

const ids = readdirSync(I).sort();
for (const id of ids) {
  const t0 = Date.now();
  const { width, height, rgba } = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  const forms = formsOf(rgba);
  // Time guards: brute force only while the wall still has room for the rest,
  // and a single level-9 screen when the wall is getting short.
  const remaining = ids.length - ids.indexOf(id);
  const allowBrute = elapsed() + remaining * 2500 < WALL_MS;
  const rushed = elapsed() > 35000;
  let best = null;
  let bestName = '';
  for (const form of forms) {
    const png = encodeForm(form, width, height, allowBrute, rushed);
    const name = `ct${form.colourType}`;
    if (best === null || png.length < best.length) {
      best = png;
      bestName = name;
    }
  }
  // Write the answer: create the output directory, never delete /output itself.
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), best);
  console.error(`${id}: ${bestName} ${best.length} bytes in ${Date.now() - t0} ms (wall ${elapsed()} ms)`);
}
