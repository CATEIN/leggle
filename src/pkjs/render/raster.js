/*
 * A small, canvas-free renderer for PDF.js operator lists.
 *
 * PebbleKit JS may run without a DOM (the SDK emulator's pypkjs, and possibly
 * some phone runtimes), so PDF.js's own canvas renderer is not always usable.
 * This renderer covers what LEGO instruction PDFs use: filled/stroked vector
 * paths (panels, arrows, frames), raster images (the 3D build renders) and
 * image masks. Clipping is approximated by bounding boxes, shadings by their
 * average colour, and text is drawn with tinyfont.js from getTextContent().
 *
 * Output is an RGB buffer (3 bytes per pixel), white background.
 */
'use strict';

var tinyfont = require('./tinyfont');

function Raster(w, h) {
  this.w = w;
  this.h = h;
  this.rgb = new Uint8ClampedArray(w * h * 3);
  this.rgb.fill(255);
}

/* ---------------------------------------------------------------- filling */

/**
 * Fills polygons (arrays of flat [x0, y0, x1, y1, ...] device coordinates)
 * with the non-zero or even-odd rule, sampling at pixel centres.
 */
Raster.prototype.fillPolys = function(polys, evenOdd, color, alpha, clip, mask) {
  var self = this;
  this.scan(polys, evenOdd, clip, function(y, xa, xb) { self.span(y, xa, xb, color, alpha, mask); });
};

/** Scan-converts polygons, calling spanFn(y, xFirst, xLast) for covered pixels. */
Raster.prototype.scan = function(polys, evenOdd, clip, spanFn) {
  var edges = [];
  var minY = Infinity, maxY = -Infinity;
  var i, j;
  for (i = 0; i < polys.length; i++) {
    var p = polys[i];
    var n = p.length >> 1;
    if (n < 2) { continue; }
    for (j = 0; j < n; j++) {
      var x0 = p[2 * j], y0 = p[2 * j + 1];
      var k = (j + 1) % n;
      var x1 = p[2 * k], y1 = p[2 * k + 1];
      if (y0 === y1) { continue; }
      var dir = 1;
      if (y0 > y1) { var t = x0; x0 = x1; x1 = t; t = y0; y0 = y1; y1 = t; dir = -1; }
      edges.push({ y0: y0, y1: y1, x0: x0, slope: (x1 - x0) / (y1 - y0), dir: dir });
      if (y0 < minY) { minY = y0; }
      if (y1 > maxY) { maxY = y1; }
    }
  }
  if (!edges.length) { return; }
  var cy0 = Math.max(clip[1], 0), cy1 = Math.min(clip[3], this.h);
  var cx0 = Math.max(clip[0], 0), cx1 = Math.min(clip[2], this.w);
  var rowStart = Math.max(Math.ceil(minY - 0.5), Math.ceil(cy0));
  var rowEnd = Math.min(Math.floor(maxY - 0.5), Math.ceil(cy1) - 1);
  if (rowStart > rowEnd || cx0 >= cx1) { return; }
  edges.sort(function(a, b) { return a.y0 - b.y0; });
  var active = [];
  var next = 0;
  var xs = [];
  for (var y = rowStart; y <= rowEnd; y++) {
    var yc = y + 0.5;
    while (next < edges.length && edges[next].y0 <= yc) { active.push(edges[next++]); }
    xs.length = 0;
    var keep = 0;
    for (i = 0; i < active.length; i++) {
      var e = active[i];
      if (e.y1 <= yc) { continue; }
      active[keep++] = e;
      if (e.y0 <= yc) { xs.push({ x: e.x0 + (yc - e.y0) * e.slope, d: e.dir }); }
    }
    active.length = keep;
    if (xs.length < 2) { continue; }
    xs.sort(function(a, b) { return a.x - b.x; });
    var wind = 0;
    for (i = 0; i < xs.length - 1; i++) {
      wind = evenOdd ? wind ^ 1 : wind + xs[i].d;
      if (wind !== 0) {
        var xa = Math.max(Math.ceil(xs[i].x - 0.5), Math.ceil(cx0));
        var xb = Math.min(Math.floor(xs[i + 1].x - 0.5), Math.ceil(cx1) - 1);
        if (xb >= xa) { spanFn(y, xa, xb); }
      }
    }
  }
};

Raster.prototype.span = function(y, xa, xb, c, a, mask) {
  var d = this.rgb;
  var o = (y * this.w + xa) * 3;
  var end = (y * this.w + xb) * 3;
  if (mask) {
    for (var m = y * this.w + xa; o <= end; o += 3, m++) {
      if (!mask[m]) { continue; }
      var ma = a * mask[m] / 255, mi = 1 - ma;
      d[o] = d[o] * mi + c[0] * ma;
      d[o + 1] = d[o + 1] * mi + c[1] * ma;
      d[o + 2] = d[o + 2] * mi + c[2] * ma;
    }
  } else if (a >= 0.999) {
    for (; o <= end; o += 3) { d[o] = c[0]; d[o + 1] = c[1]; d[o + 2] = c[2]; }
  } else {
    var ia = 1 - a;
    for (; o <= end; o += 3) {
      d[o] = d[o] * ia + c[0] * a;
      d[o + 1] = d[o + 1] * ia + c[1] * a;
      d[o + 2] = d[o + 2] * ia + c[2] * a;
    }
  }
};

/** Strokes polylines (flat device coordinate arrays) with width w. */
Raster.prototype.strokePolys = function(polys, closed, w, color, alpha, clip, mask) {
  var quads = [];
  var hw = w / 2;
  function addQuad(x0, y0, x1, y1) {
    var dx = x1 - x0, dy = y1 - y0;
    var len = Math.sqrt(dx * dx + dy * dy);
    if (len < 1e-6) { return; }
    var nx = -dy / len * hw, ny = dx / len * hw;
    // Extend by half a width so joints overlap (square caps/joins).
    var ex = dx / len * hw, ey = dy / len * hw;
    quads.push([x0 + nx - ex, y0 + ny - ey, x1 + nx + ex, y1 + ny + ey,
                x1 - nx + ex, y1 - ny + ey, x0 - nx - ex, y0 - ny - ey]);
  }
  for (var i = 0; i < polys.length; i++) {
    var p = polys[i];
    var n = p.length >> 1;
    for (var j = 0; j + 1 < n; j++) {
      addQuad(p[2 * j], p[2 * j + 1], p[2 * j + 2], p[2 * j + 3]);
    }
    if (closed[i] && n > 2) {
      addQuad(p[2 * n - 2], p[2 * n - 1], p[0], p[1]);
    }
  }
  // Orient every quad the same way so overlaps add up under non-zero.
  for (var q = 0; q < quads.length; q++) {
    var Q = quads[q];
    var area = 0;
    for (var k = 0; k < 4; k++) {
      var k2 = (k + 1) % 4;
      area += Q[2 * k] * Q[2 * k2 + 1] - Q[2 * k2] * Q[2 * k + 1];
    }
    if (area < 0) {
      quads[q] = [Q[6], Q[7], Q[4], Q[5], Q[2], Q[3], Q[0], Q[1]];
    }
  }
  this.fillPolys(quads, false, color, alpha, clip, mask);
};

/**
 * Builds a clip mask (1 byte per pixel, 255 = inside) from polygons,
 * intersected with an existing mask if given.
 */
Raster.prototype.clipMask = function(polys, evenOdd, clip, prev) {
  var w = this.w;
  var m = new Uint8Array(this.w * this.h);
  this.scan(polys, evenOdd, clip, function(y, xa, xb) {
    for (var o = y * w + xa, end = y * w + xb; o <= end; o++) {
      m[o] = prev ? prev[o] : 255;
    }
  });
  return m;
};

/* ---------------------------------------------------------------- images */

/**
 * Paints a PDF.js image object ({width, height, kind, data}) into the unit
 * square mapped by matrix m (device space). kind: 1 = 1bpp gray, 2 = RGB,
 * 3 = RGBA. If maskColor is given the image is a stencil mask (1bpp, bit set
 * = transparent) painted in that colour.
 */
Raster.prototype.drawImage = function(img, m, alpha, clip, maskColor, clipMask) {
  var iw = img.width, ih = img.height, data = img.data;
  if (!iw || !ih || !data) { return; }
  var det = m[0] * m[3] - m[1] * m[2];
  if (Math.abs(det) < 1e-12) { return; }
  // inverse of [a b c d e f]
  var ia = m[3] / det, ib = -m[1] / det, ic = -m[2] / det, id = m[0] / det;
  var ie = (m[2] * m[5] - m[3] * m[4]) / det, iff = (m[1] * m[4] - m[0] * m[5]) / det;
  var cx = [m[4], m[0] + m[4], m[2] + m[4], m[0] + m[2] + m[4]];
  var cy = [m[5], m[1] + m[5], m[3] + m[5], m[1] + m[3] + m[5]];
  var x0 = Math.max(Math.floor(Math.min.apply(null, cx)), Math.floor(clip[0]), 0);
  var x1 = Math.min(Math.ceil(Math.max.apply(null, cx)), Math.ceil(clip[2]), this.w);
  var y0 = Math.max(Math.floor(Math.min.apply(null, cy)), Math.floor(clip[1]), 0);
  var y1 = Math.min(Math.ceil(Math.max.apply(null, cy)), Math.ceil(clip[3]), this.h);
  var kind = maskColor ? 0 : img.kind;
  var rowBytes = (kind === 1 || kind === 0) ? ((iw + 7) >> 3) : (kind === 2 ? iw * 3 : iw * 4);
  var d = this.rgb;
  for (var y = y0; y < y1; y++) {
    var yc = y + 0.5;
    var o = (y * this.w + x0) * 3;
    for (var x = x0; x < x1; x++, o += 3) {
      var xc = x + 0.5;
      var u = ia * xc + ic * yc + ie;
      var v = ib * xc + id * yc + iff;
      if (u < 0 || u >= 1 || v < 0 || v >= 1) { continue; }
      var col = (u * iw) | 0;
      var row = ((1 - v) * ih) | 0;
      var r, g, b, a = alpha;
      if (clipMask) {
        var cm = clipMask[y * this.w + x];
        if (!cm) { continue; }
        a = a * cm / 255;
      }
      if (kind === 2) {
        var s = row * rowBytes + col * 3;
        r = data[s]; g = data[s + 1]; b = data[s + 2];
      } else if (kind === 3) {
        var s4 = row * rowBytes + col * 4;
        r = data[s4]; g = data[s4 + 1]; b = data[s4 + 2];
        a = a * data[s4 + 3] / 255;
        if (a <= 0) { continue; }
      } else {
        var bit = (data[row * rowBytes + (col >> 3)] >> (7 - (col & 7))) & 1;
        if (kind === 0) {
          if (bit) { continue; }
          r = maskColor[0]; g = maskColor[1]; b = maskColor[2];
        } else {
          r = g = b = bit ? 255 : 0;
        }
      }
      if (a >= 0.999) {
        d[o] = r; d[o + 1] = g; d[o + 2] = b;
      } else {
        var na = 1 - a;
        d[o] = d[o] * na + r * a;
        d[o + 1] = d[o + 1] * na + g * a;
        d[o + 2] = d[o + 2] * na + b * a;
      }
    }
  }
};

/* -------------------------------------------------------------- executor */

function mul(m, n) { // m x n, PDF matrix order: apply n then m? -> returns n·m like canvas transform
  return [
    m[0] * n[0] + m[2] * n[1],
    m[1] * n[0] + m[3] * n[1],
    m[0] * n[2] + m[2] * n[3],
    m[1] * n[2] + m[3] * n[3],
    m[0] * n[4] + m[2] * n[5] + m[4],
    m[1] * n[4] + m[3] * n[5] + m[5]
  ];
}

function apply(m, x, y) {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

function parseColor(c) {
  if (Array.isArray(c) || (c && c.length === 3 && typeof c !== 'string')) {
    return [c[0], c[1], c[2]];
  }
  if (typeof c === 'string') {
    var m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})/i.exec(c);
    if (m) { return [parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16)]; }
    m = /rgba?\(\s*(\d+)[ ,]+(\d+)[ ,]+(\d+)/.exec(c);
    if (m) { return [+m[1], +m[2], +m[3]]; }
  }
  return null;
}

/** Average colour of a PDF.js shading/pattern IR, or null. */
function patternColor(ir) {
  if (!ir) { return null; }
  if (ir[0] === 'RadialAxial' && Array.isArray(ir[3])) {
    var acc = [0, 0, 0], n = 0;
    ir[3].forEach(function(stop) {
      var c = parseColor(stop[1]);
      if (c) { acc[0] += c[0]; acc[1] += c[1]; acc[2] += c[2]; n++; }
    });
    if (n) { return [acc[0] / n, acc[1] / n, acc[2] / n]; }
  }
  if (ir[0] === 'Mesh' && ir[3] && ir[3].length) { // [.., coords, colors, ..]
    var colors = ir[3];
    var s = [0, 0, 0], cnt = 0;
    for (var i = 0; i + 2 < colors.length; i += 3) { s[0] += colors[i]; s[1] += colors[i + 1]; s[2] += colors[i + 2]; cnt++; }
    if (cnt) { return [s[0] / cnt, s[1] / cnt, s[2] / cnt]; }
  }
  return null;
}

/**
 * Executes an operator list into `raster`.
 *   opList: from page.getOperatorList()
 *   objs:   function(id) -> resolved PDF.js object (images)
 *   base:   viewport transform (PDF user space -> raster pixels)
 *   OPS:    pdfjsLib.OPS
 *   opts:   { minLineWidth }
 */
function execute(raster, opList, objs, base, OPS, opts) {
  opts = opts || {};
  var minLW = opts.minLineWidth || 1;
  // opts.skipImage(bbox [x0,y0,x1,y1] in raster pixels) -> true to leave an image out.
  function wanted(m) {
    if (st.textClip) { return false; }  // see doFill
    if (!opts.skipImage) { return true; }
    var xs = [m[4], m[0] + m[4], m[2] + m[4], m[0] + m[2] + m[4]];
    var ys = [m[5], m[1] + m[5], m[3] + m[5], m[1] + m[3] + m[5]];
    return !opts.skipImage([Math.min.apply(null, xs), Math.min.apply(null, ys),
                            Math.max.apply(null, xs), Math.max.apply(null, ys)]);
  }
  var names = {};
  Object.keys(OPS).forEach(function(k) { names[OPS[k]] = k; });

  var st = {
    ctm: base.slice(),
    fill: [0, 0, 0], stroke: [0, 0, 0],
    fa: 1, sa: 1, lw: 1,
    clip: [0, 0, raster.w, raster.h],
    mask: null,     // clip mask for non-rectangular clips (Uint8Array) or null
    trm: 0,         // text rendering mode
    textClip: false // clipped to text glyphs (modes 4-7), which we do not rasterize
  };
  function snapshot() {
    return { ctm: st.ctm.slice(), fill: st.fill, stroke: st.stroke, fa: st.fa, sa: st.sa,
             lw: st.lw, clip: st.clip.slice(), mask: st.mask, trm: st.trm, textClip: st.textClip };
  }
  var stack = [];
  var path = [];      // array of flat device coord arrays
  var closed = [];
  var cur = null;     // current subpath
  var px = 0, py = 0; // current point in user space
  var sx = 0, sy = 0; // subpath start
  var pendingClip = null;

  function startSub(x, y) {
    cur = [];
    path.push(cur);
    closed.push(false);
    var d = apply(st.ctm, x, y);
    cur.push(d[0], d[1]);
    px = sx = x; py = sy = y;
  }
  function lineTo(x, y) {
    if (!cur) { startSub(px, py); }
    var d = apply(st.ctm, x, y);
    cur.push(d[0], d[1]);
    px = x; py = y;
  }
  function curveTo(x1, y1, x2, y2, x3, y3) {
    if (!cur) { startSub(px, py); }
    var p0 = apply(st.ctm, px, py), p1 = apply(st.ctm, x1, y1);
    var p2 = apply(st.ctm, x2, y2), p3 = apply(st.ctm, x3, y3);
    var len = Math.abs(p1[0] - p0[0]) + Math.abs(p1[1] - p0[1]) + Math.abs(p2[0] - p1[0]) +
      Math.abs(p2[1] - p1[1]) + Math.abs(p3[0] - p2[0]) + Math.abs(p3[1] - p2[1]);
    var n = Math.max(2, Math.min(48, Math.ceil(len / 3)));
    for (var i = 1; i <= n; i++) {
      var t = i / n, mt = 1 - t;
      var a = mt * mt * mt, b = 3 * mt * mt * t, c = 3 * mt * t * t, e = t * t * t;
      cur.push(a * p0[0] + b * p1[0] + c * p2[0] + e * p3[0],
               a * p0[1] + b * p1[1] + c * p2[1] + e * p3[1]);
    }
    px = x3; py = y3;
  }
  function closeSub() {
    if (cur) { closed[closed.length - 1] = true; }
    cur = null;
    px = sx; py = sy;
  }
  function pathBox() {
    var b = [Infinity, Infinity, -Infinity, -Infinity];
    path.forEach(function(p) {
      for (var i = 0; i < p.length; i += 2) {
        if (p[i] < b[0]) { b[0] = p[i]; }
        if (p[i] > b[2]) { b[2] = p[i]; }
        if (p[i + 1] < b[1]) { b[1] = p[i + 1]; }
        if (p[i + 1] > b[3]) { b[3] = p[i + 1]; }
      }
    });
    return b;
  }
  function isAxisRect() {
    if (path.length !== 1) { return false; }
    var p = path[0], n = p.length >> 1;
    if (n === 5 && Math.abs(p[0] - p[8]) < 0.01 && Math.abs(p[1] - p[9]) < 0.01) { n = 4; }
    if (n !== 4) { return false; }
    for (var i = 0; i < 4; i++) {
      var j = (i + 1) % 4;
      if (Math.abs(p[2 * i] - p[2 * j]) > 0.01 && Math.abs(p[2 * i + 1] - p[2 * j + 1]) > 0.01) {
        return false;
      }
    }
    return true;
  }
  function endPath() {
    if (pendingClip && path.length) {
      var b = pathBox();
      var rect = isAxisRect();
      if (!rect) {
        st.mask = raster.clipMask(path, pendingClip === 'eo', st.clip, st.mask);
      }
      st.clip = [Math.max(st.clip[0], b[0]), Math.max(st.clip[1], b[1]),
                 Math.min(st.clip[2], b[2]), Math.min(st.clip[3], b[3])];
    }
    pendingClip = null;
    path = []; closed = []; cur = null;
  }
  function deviceLW() {
    var m = st.ctm;
    var s = Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2]));
    return Math.max(minLW, st.lw * s);
  }
  // Painting through a text clip (e.g. LEGO's gradient-filled step numbers in
  // 10497) would fill the clip's whole box: skip it. drawText() draws the
  // numbers afterwards.
  function doFill(evenOdd) {
    if (st.textClip) { return; }
    raster.fillPolys(path, evenOdd, st.fill, st.fa, st.clip, st.mask);
  }
  function doStroke() {
    if (st.textClip) { return; }
    raster.strokePolys(path, closed, deviceLW(), st.stroke, st.sa, st.clip, st.mask);
  }
  function rgbFromArgs(args) {
    if (args.length === 1 && typeof args[0] === 'string') { return parseColor(args[0]); }
    if (args.length === 1) { return [args[0] * 255, args[0] * 255, args[0] * 255]; }
    if (args.length === 3) { return [args[0], args[1], args[2]]; }
    if (args.length === 4) { // CMYK 0..1
      return [255 * (1 - args[0]) * (1 - args[3]), 255 * (1 - args[1]) * (1 - args[3]),
              255 * (1 - args[2]) * (1 - args[3])];
    }
    return null;
  }

  var fnArray = opList.fnArray, argsArray = opList.argsArray;
  for (var i = 0; i < fnArray.length; i++) {
    var fn = names[fnArray[i]];
    var args = argsArray[i] || [];
    switch (fn) {
      case 'save':
        stack.push(snapshot());
        break;
      case 'restore':
        if (stack.length) { st = stack.pop(); }
        break;
      case 'transform':
        st.ctm = mul(st.ctm, args);
        break;
      case 'setLineWidth':
        st.lw = args[0];
        break;
      case 'setGState':
        (args[0] || []).forEach(function(kv) {
          if (kv[0] === 'LW') { st.lw = kv[1]; }
          if (kv[0] === 'ca') { st.fa = kv[1]; }
          if (kv[0] === 'CA') { st.sa = kv[1]; }
        });
        break;
      case 'setFillRGBColor': case 'setFillGray': case 'setFillCMYKColor': case 'setFillColor':
        st.fill = rgbFromArgs(args) || st.fill; 
        break;
      case 'setStrokeRGBColor': case 'setStrokeGray': case 'setStrokeCMYKColor': case 'setStrokeColor':
        st.stroke = rgbFromArgs(args) || st.stroke;
        break;
      case 'setFillColorN': {
        var pc = args[0] === 'Shading' || args[0] === 'TilingPattern' ? patternColor(args[1]) : rgbFromArgs(args);
        if (args[0] === 'TilingPattern') { pc = parseColor(args[1]) || [200, 200, 200]; }
        st.fill = pc || st.fill; 
        break;
      }
      case 'setStrokeColorN':
        st.stroke = rgbFromArgs(args) || st.stroke;
        break;
      case 'constructPath': {
        var ops = args[0], a = args[1], k = 0;
        for (var j = 0; j < ops.length; j++) {
          switch (names[ops[j]]) {
            case 'moveTo': startSub(a[k], a[k + 1]); k += 2; break;
            case 'lineTo': lineTo(a[k], a[k + 1]); k += 2; break;
            case 'curveTo': curveTo(a[k], a[k + 1], a[k + 2], a[k + 3], a[k + 4], a[k + 5]); k += 6; break;
            case 'curveTo2': curveTo(px, py, a[k], a[k + 1], a[k + 2], a[k + 3]); k += 4; break;
            case 'curveTo3': curveTo(a[k], a[k + 1], a[k + 2], a[k + 3], a[k + 2], a[k + 3]); k += 4; break;
            case 'closePath': closeSub(); break;
            case 'rectangle': {
              var rx = a[k], ry = a[k + 1], rw = a[k + 2], rh = a[k + 3]; k += 4;
              startSub(rx, ry); lineTo(rx + rw, ry); lineTo(rx + rw, ry + rh); lineTo(rx, ry + rh);
              closeSub();
              break;
            }
          }
        }
        break;
      }
      case 'closePath': closeSub(); break;
      case 'fill': doFill(false); endPath(); break;
      case 'eoFill': doFill(true); endPath(); break;
      case 'stroke': doStroke(); endPath(); break;
      case 'closeStroke': closeSub(); doStroke(); endPath(); break;
      case 'fillStroke': doFill(false); doStroke(); endPath(); break;
      case 'eoFillStroke': doFill(true); doStroke(); endPath(); break;
      case 'closeFillStroke': closeSub(); doFill(false); doStroke(); endPath(); break;
      case 'closeEOFillStroke': closeSub(); doFill(true); doStroke(); endPath(); break;
      case 'endPath': endPath(); break;
      case 'clip': pendingClip = 'nz'; break;
      case 'eoClip': pendingClip = 'eo'; break;
      case 'setTextRenderingMode':
        st.trm = args[0] | 0;
        break;
      case 'showText': case 'showSpacedText': case 'nextLineShowText': case 'nextLineSetSpacingShowText':
        if (st.trm >= 4) { st.textClip = true; }
        break;
      case 'shadingFill': {
        var sc = !st.textClip && patternColor(args[0]);
        if (sc) {
          var cl = st.clip;
          raster.fillPolys([[cl[0], cl[1], cl[2], cl[1], cl[2], cl[3], cl[0], cl[3]]], false, sc, st.fa, cl, st.mask);
        }
        break;
      }
      case 'paintFormXObjectBegin':
        stack.push(snapshot());
        if (Array.isArray(args[0]) && args[0].length === 6) { st.ctm = mul(st.ctm, args[0]); }
        if (Array.isArray(args[1]) && args[1].length === 4) {
          var bb = args[1];
          var c1 = apply(st.ctm, bb[0], bb[1]), c2 = apply(st.ctm, bb[2], bb[3]);
          var c3 = apply(st.ctm, bb[0], bb[3]), c4 = apply(st.ctm, bb[2], bb[1]);
          st.clip = [Math.max(st.clip[0], Math.min(c1[0], c2[0], c3[0], c4[0])),
                     Math.max(st.clip[1], Math.min(c1[1], c2[1], c3[1], c4[1])),
                     Math.min(st.clip[2], Math.max(c1[0], c2[0], c3[0], c4[0])),
                     Math.min(st.clip[3], Math.max(c1[1], c2[1], c3[1], c4[1]))];
        }
        break;
      case 'paintFormXObjectEnd':
        if (stack.length) { st = stack.pop(); }
        break;
      case 'beginGroup':
        stack.push(snapshot());
        break;
      case 'endGroup':
        if (stack.length) { st = stack.pop(); }
        break;
      case 'paintImageXObject': case 'paintJpegXObject': {
        var img = objs(args[0]);
        if (img && wanted(st.ctm)) { raster.drawImage(img, st.ctm, st.fa, st.clip, null, st.mask); }
        break;
      }
      case 'paintInlineImageXObject':
        if (wanted(st.ctm)) { raster.drawImage(args[0], st.ctm, st.fa, st.clip, null, st.mask); }
        break;
      case 'paintImageXObjectRepeat': {
        var rimg = objs(args[0]);
        var positions = args[3] || [];
        for (var r = 0; r + 1 < positions.length; r += 2) {
          var rm = mul(st.ctm, [args[1], 0, 0, args[2], positions[r], positions[r + 1]]);
          if (rimg && wanted(rm)) { raster.drawImage(rimg, rm, st.fa, st.clip, null, st.mask); }
        }
        break;
      }
      case 'paintImageMaskXObject':
        raster.drawImage(args[0], st.ctm, st.fa, st.clip, st.fill, st.mask);
        break;
      case 'paintImageMaskXObjectGroup':
        (args[0] || []).forEach(function(im) {
          var mm = mul(st.ctm, im.transform || [1, 0, 0, 1, 0, 0]);
          raster.drawImage(im, mm, st.fa, st.clip, st.fill, st.mask);
        });
        break;
      case 'paintSolidColorImageMask': {
        var u0 = apply(st.ctm, 0, 0), u1 = apply(st.ctm, 1, 0), u2 = apply(st.ctm, 1, 1), u3 = apply(st.ctm, 0, 1);
        raster.fillPolys([[u0[0], u0[1], u1[0], u1[1], u2[0], u2[1], u3[0], u3[1]]], false, st.fill, st.fa, st.clip, st.mask);
        break;
      }
      default:
        break; // text, marked content, dependencies, annotations: ignored here
    }
  }
}

/**
 * Draws text items from page.getTextContent() with the tiny stroke font.
 * base: viewport transform. Only strings made of known glyphs are drawn.
 */
function drawText(raster, items, base, opts) {
  opts = opts || {};
  var color = opts.color || [0, 0, 0];
  var clip = [0, 0, raster.w, raster.h];
  items.forEach(function(it) {
    var s = (it.str || '').trim();
    if (!s || !/^[0-9x:.\-\/]+$/i.test(s)) { return; }
    var lay = tinyfont.layout(s);
    var tm = it.transform;
    var size = Math.sqrt(tm[2] * tm[2] + tm[3] * tm[3]);
    // Stretch the layout to the item's measured width when PDF.js gives it.
    var sxScale = it.width && lay.width > 0 ? Math.min(1.6, Math.max(0.6, it.width / (lay.width * size))) : 1;
    var m = mul(base, tm);
    var polys = lay.lines.map(function(line) {
      var out = [];
      line.forEach(function(p) {
        var d = apply(m, p[0] * sxScale, p[1]);
        out.push(d[0], d[1]);
      });
      return out;
    });
    var scale = Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2]));
    var w = Math.max(opts.minLineWidth || 1, lay.stroke * scale);
    raster.strokePolys(polys, polys.map(function() { return false; }), w, color, 1, clip);
  });
}

module.exports = {
  Raster: Raster,
  execute: execute,
  drawText: drawText,
  mul: mul
};
