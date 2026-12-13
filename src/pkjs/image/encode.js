/*
 * Converts an RGB step image into the watch's native bitmap format.
 *
 *  FMT_1BIT (black & white watches): GBitmapFormat1Bit rows, ceil(w/8) bytes
 *    each, least significant bit = leftmost pixel, 1 = white. Sharpened,
 *    with ordered dithering for mid tones only (see to1Bit).
 *  FMT_4BIT (colour watches): GBitmapFormat4BitPalette rows, ceil(w/2)
 *    bytes, leftmost pixel in the high nibble, plus a 16-entry palette
 *    chosen per image from Pebble's 64 colours, Floyd-Steinberg dithered.
 *
 * The page background (e.g. LEGO's light grey) is mapped to white first so
 * it does not dither into noise. Rows are packed tightly; the watch copies
 * them into its bitmap's own row stride.
 */
'use strict';

var FMT_1BIT = 1;
var FMT_4BIT = 2;

function lum(r, g, b) { return 0.299 * r + 0.587 * g + 0.114 * b; }

/** Paints the background colour (and anything close to white) pure white. */
function whitenBackground(rgb, bg, tol) {
  tol = tol || 34;
  for (var i = 0; i < rgb.length; i += 3) {
    var d = Math.abs(rgb[i] - bg[0]) + Math.abs(rgb[i + 1] - bg[1]) + Math.abs(rgb[i + 2] - bg[2]);
    if (d < tol || (rgb[i] > 238 && rgb[i + 1] > 238 && rgb[i + 2] > 238)) {
      rgb[i] = rgb[i + 1] = rgb[i + 2] = 255;
    }
  }
}

/** Fills rectangles (output pixels) with white. */
function blank(rgb, w, h, rects) {
  (rects || []).forEach(function(r) {
    var x0 = Math.max(0, Math.floor(r.x)), y0 = Math.max(0, Math.floor(r.y));
    var x1 = Math.min(w, Math.ceil(r.x + r.w)), y1 = Math.min(h, Math.ceil(r.y + r.h));
    for (var y = y0; y < y1; y++) {
      for (var x = x0; x < x1; x++) {
        var o = (y * w + x) * 3;
        rgb[o] = rgb[o + 1] = rgb[o + 2] = 255;
      }
    }
  });
}

/* ------------------------------------------------------------------ 1-bit */

var BAYER4 = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];

/**
 * 1-bit conversion tuned for LEGO diagrams on 144x168 screens: sharpen (the
 * renders' black outlines blur when scaled down), clamp dark tones to black
 * and light tones to white, and use a 4x4 ordered dither only for mid tones.
 * Ordered patterns read as flat grey on a small screen, where error diffusion
 * turned grey beams into noise.
 */
function to1Bit(rgb, w, h) {
  var n = w * h, i, x, y;
  var L = new Float32Array(n);
  for (i = 0; i < n; i++) { L[i] = lum(rgb[3 * i], rgb[3 * i + 1], rgb[3 * i + 2]); }
  // Unsharp mask with a 3x3 box blur.
  var S = new Float32Array(n);
  for (y = 0; y < h; y++) {
    for (x = 0; x < w; x++) {
      var sum = 0, cnt = 0;
      for (var dy = -1; dy <= 1; dy++) {
        var yy = y + dy;
        if (yy < 0 || yy >= h) { continue; }
        for (var dx = -1; dx <= 1; dx++) {
          var xx = x + dx;
          if (xx < 0 || xx >= w) { continue; }
          sum += L[yy * w + xx]; cnt++;
        }
      }
      var p = y * w + x;
      S[p] = L[p] + 0.9 * (L[p] - sum / cnt);
    }
  }
  var stride = (w + 7) >> 3;
  var out = new Uint8Array(stride * h);
  var BLACK = 62, WHITE = 214;
  for (y = 0; y < h; y++) {
    for (x = 0; x < w; x++) {
      var v = S[y * w + x];
      var white;
      if (v <= BLACK) { white = false; } else if (v >= WHITE) { white = true; } else {
        var t = (v - BLACK) / (WHITE - BLACK) * 16;
        white = t > BAYER4[(y & 3) * 4 + (x & 3)] + 0.5;
      }
      if (white) { out[y * stride + (x >> 3)] |= 1 << (x & 7); }
    }
  }
  return { data: out, stride: stride };
}

/* ----------------------------------------------------------- 4-bit colour */

var LEVELS = [0, 85, 170, 255];

function q4(v) { return v < 43 ? 0 : (v < 128 ? 1 : (v < 213 ? 2 : 3)); }

/** Picks up to 16 of Pebble's 64 colours by popularity (always black + white). */
function choosePalette(rgb) {
  var hist = new Uint32Array(64);
  for (var i = 0; i < rgb.length; i += 3) {
    hist[(q4(rgb[i]) << 4) | (q4(rgb[i + 1]) << 2) | q4(rgb[i + 2])]++;
  }
  var idx = [];
  for (var c = 0; c < 64; c++) { if (hist[c] && c !== 0 && c !== 63) { idx.push(c); } }
  idx.sort(function(a, b) { return hist[b] - hist[a]; });
  var pal = [63, 0].concat(idx.slice(0, 14));
  return pal;
}

function to4Bit(rgb, w, h) {
  var pal = choosePalette(rgb);
  var prgb = pal.map(function(c) { return [LEVELS[(c >> 4) & 3], LEVELS[(c >> 2) & 3], LEVELS[c & 3]]; });
  var buf = new Float32Array(rgb.length);
  for (var i = 0; i < rgb.length; i++) { buf[i] = rgb[i]; }
  var stride = (w + 1) >> 1;
  var out = new Uint8Array(stride * h);
  var cache = {};
  var STRENGTH = 0.75; // partial error diffusion: less noise on flat colours
  for (var y = 0; y < h; y++) {
    for (var x = 0; x < w; x++) {
      var o = (y * w + x) * 3;
      var r = Math.max(0, Math.min(255, buf[o]));
      var g = Math.max(0, Math.min(255, buf[o + 1]));
      var b = Math.max(0, Math.min(255, buf[o + 2]));
      var key = ((r >> 2) << 12) | ((g >> 2) << 6) | (b >> 2);
      var best = cache[key];
      if (best === undefined) {
        var bd = Infinity;
        for (var k = 0; k < prgb.length; k++) {
          var dr = r - prgb[k][0], dg = g - prgb[k][1], db = b - prgb[k][2];
          var d = 3 * dr * dr + 4 * dg * dg + 2 * db * db;
          if (d < bd) { bd = d; best = k; }
        }
        cache[key] = best;
      }
      out[y * stride + (x >> 1)] |= (x & 1) ? best : (best << 4);
      var er = (r - prgb[best][0]) * STRENGTH, eg = (g - prgb[best][1]) * STRENGTH, eb = (b - prgb[best][2]) * STRENGTH;
      diffuse(buf, w, h, x + 1, y, er, eg, eb, 7 / 16);
      diffuse(buf, w, h, x - 1, y + 1, er, eg, eb, 3 / 16);
      diffuse(buf, w, h, x, y + 1, er, eg, eb, 5 / 16);
      diffuse(buf, w, h, x + 1, y + 1, er, eg, eb, 1 / 16);
    }
  }
  // GColor8: 0b11RRGGBB (opaque).
  var palette = pal.map(function(c) { return 0xC0 | c; });
  while (palette.length < 16) { palette.push(0xFF); }
  return { data: out, stride: stride, palette: palette };
}

function diffuse(buf, w, h, x, y, er, eg, eb, f) {
  if (x < 0 || x >= w || y >= h) { return; }
  var o = (y * w + x) * 3;
  buf[o] += er * f; buf[o + 1] += eg * f; buf[o + 2] += eb * f;
}

/* ---------------------------------------------------------------- packbits */

/** PackBits (as in TIFF/Apple) compression. */
function packbits(src) {
  var out = [];
  var i = 0, n = src.length;
  while (i < n) {
    // run?
    var run = 1;
    while (i + run < n && run < 128 && src[i + run] === src[i]) { run++; }
    if (run >= 3) {
      out.push(257 - run, src[i]);
      i += run;
      continue;
    }
    // literal block until a run of >= 3 starts
    var start = i;
    var len = 0;
    while (i < n && len < 128) {
      if (i + 2 < n && src[i] === src[i + 1] && src[i] === src[i + 2]) { break; }
      i++; len++;
    }
    out.push(len - 1);
    for (var k = start; k < start + len; k++) { out.push(src[k]); }
  }
  return new Uint8Array(out);
}

function unpackbits(src, size) {
  var out = new Uint8Array(size);
  var o = 0, i = 0;
  while (i < src.length && o < size) {
    var h = src[i++];
    if (h < 128) {
      for (var k = 0; k <= h; k++) { out[o++] = src[i++]; }
    } else if (h > 128) {
      var v = src[i++];
      for (var r = 0; r < 257 - h; r++) { out[o++] = v; }
    }
  }
  return out;
}

/**
 * encode(img, opts) -> {fmt, w, h, stride, raw, packed, palette}
 *   img: {w, h, rgb}; opts: {color: bool, bg: [r,g,b], blank: [rects in px]}
 */
function encode(img, opts) {
  var rgb = new Uint8ClampedArray(img.rgb);
  whitenBackground(rgb, opts.bg || [255, 255, 255]);
  blank(rgb, img.w, img.h, opts.blank);
  var res = opts.color ? to4Bit(rgb, img.w, img.h) : to1Bit(rgb, img.w, img.h);
  return {
    fmt: opts.color ? FMT_4BIT : FMT_1BIT,
    w: img.w,
    h: img.h,
    stride: res.stride,
    raw: res.data,
    packed: packbits(res.data),
    palette: res.palette || null
  };
}

/** Decodes an encoded image back to RGB (harness previews and tests). */
function decodeToRgb(enc) {
  var raw = unpackbits(enc.packed, enc.stride * enc.h);
  var rgb = new Uint8ClampedArray(enc.w * enc.h * 3);
  for (var y = 0; y < enc.h; y++) {
    for (var x = 0; x < enc.w; x++) {
      var o = (y * enc.w + x) * 3;
      if (enc.fmt === FMT_1BIT) {
        var v = (raw[y * enc.stride + (x >> 3)] >> (x & 7)) & 1 ? 255 : 0;
        rgb[o] = rgb[o + 1] = rgb[o + 2] = v;
      } else {
        var byte = raw[y * enc.stride + (x >> 1)];
        var c = enc.palette[(x & 1) ? byte & 15 : byte >> 4];
        rgb[o] = LEVELS[(c >> 4) & 3]; rgb[o + 1] = LEVELS[(c >> 2) & 3]; rgb[o + 2] = LEVELS[c & 3];
      }
    }
  }
  return rgb;
}

module.exports = {
  FMT_1BIT: FMT_1BIT,
  FMT_4BIT: FMT_4BIT,
  encode: encode,
  packbits: packbits,
  unpackbits: unpackbits,
  decodeToRgb: decodeToRgb
};
