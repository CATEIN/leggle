/*
 * Finds the individual building steps on a LEGO instruction page.
 *
 * 1. Step numbers come from the PDF's text layer: LEGO typesets them as real
 *    text, in one large size per booklet (26 pt in 42100), clearly larger
 *    than part counts ("2x", 8 pt), sub-step numbers (16 pt) and page numbers
 *    (10 pt), and larger than bag numbers (32 pt in 10497), which are rarer.
 *    calibrate() learns that size from a few sample pages.
 * 2. The page is rendered small (an "analysis raster"), the background colour
 *    is estimated and the remaining "ink" is split into connected blobs.
 * 3. Each blob is assigned to a step: steps read top-to-bottom and
 *    left-to-right, each starting with its parts callout and number, and the
 *    diagram lying below and/or right of that header. Thin full-height or
 *    full-width rules split columns/rows and are never crossed. Panels that
 *    contain several step numbers are segmented recursively on their own
 *    background colour.
 * 4. A step's crop is the union of its header and blobs. It has any size and
 *    position: there is no assumption of a regular grid.
 *
 * All rectangles returned are in page units (PDF.js viewport at scale 1).
 */
'use strict';

var NUM_RE = /^\d{1,4}$/;

function mul(m, n) {
  return [m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1], m[0] * n[2] + m[2] * n[3],
          m[1] * n[2] + m[3] * n[3], m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5]];
}

/** Text items -> boxes in page units: {str, size, x, y, w, h}. */
function textBoxes(items, vpTransform) {
  var out = [];
  items.forEach(function(it) {
    var str = (it.str || '').trim();
    if (!str) { return; }
    var m = mul(vpTransform, it.transform);
    var size = Math.sqrt(m[2] * m[2] + m[3] * m[3]);
    if (!size) { return; }
    var cap = size * 0.74;
    var w = it.width || size * 0.6 * str.length;
    out.push({ str: str, size: size, x: m[4], y: m[5] - cap, w: w, h: cap });
  });
  return out;
}

function roundSize(s) { return Math.round(s * 2) / 2; }

/**
 * Learns the step-number font size from several pages' text boxes.
 * Returns 0 if the booklet has no usable step text (e.g. outlined fonts).
 */
function calibrate(pagesBoxes) {
  var pagesWith = {};
  pagesBoxes.forEach(function(boxes) {
    var seen = {};
    boxes.forEach(function(b) {
      if (NUM_RE.test(b.str) && b.size >= 12) { seen[roundSize(b.size)] = true; }
    });
    Object.keys(seen).forEach(function(k) { pagesWith[k] = (pagesWith[k] || 0) + 1; });
  });
  var sizes = Object.keys(pagesWith).map(Number);
  if (!sizes.length) { return 0; }
  var best = 0;
  sizes.forEach(function(s) { best = Math.max(best, pagesWith[s]); });
  // Step numbers are on (nearly) every instruction page. Larger numbers that
  // appear only now and then are bag numbers or sub-model labels (e.g. 32 pt
  // bag numbers in 10497), so a size must be nearly as common as the most
  // common one; among those, step numbers are the largest.
  var need = Math.max(2, Math.ceil(best * 0.7));
  if (pagesBoxes.length < 3) { need = 1; }
  var cands = sizes.filter(function(s) { return pagesWith[s] >= need; });
  return cands.length ? Math.max.apply(null, cands) : 0;
}

function isStepNumber(b, stepSize) {
  return stepSize > 0 && NUM_RE.test(b.str) && Math.abs(b.size - stepSize) <= stepSize * 0.12;
}

/** Step number boxes on a page, in reading order. */
function anchorsFor(boxes, stepSize) {
  var a = boxes.filter(function(b) { return isStepNumber(b, stepSize); })
    .map(function(b) { return { num: parseInt(b.str, 10), box: b }; });
  // A step number is drawn once; drop duplicates from overlapping text runs.
  var seen = {};
  a = a.filter(function(x) {
    var k = x.num + ':' + Math.round(x.box.x) + ':' + Math.round(x.box.y);
    if (seen[k]) { return false; }
    seen[k] = true;
    return true;
  });
  a.sort(function(p, q) { return (p.box.y - q.box.y) || (p.box.x - q.box.x); });
  return a;
}

/* ------------------------------------------------------------- raster ops */

function dominantColor(rgb, w, x0, y0, x1, y1) {
  var hist = {};
  var best = null, bestN = 0;
  var step = Math.max(1, Math.floor(Math.sqrt((x1 - x0) * (y1 - y0) / 6000)));
  for (var y = y0; y < y1; y += step) {
    for (var x = x0; x < x1; x += step) {
      var o = (y * w + x) * 3;
      var k = ((rgb[o] >> 3) << 10) | ((rgb[o + 1] >> 3) << 5) | (rgb[o + 2] >> 3);
      var n = (hist[k] = (hist[k] || 0) + 1);
      if (n > bestN) { bestN = n; best = k; }
    }
  }
  if (best === null) { return [255, 255, 255]; }
  return [((best >> 10) & 31) * 8 + 4, ((best >> 5) & 31) * 8 + 4, (best & 31) * 8 + 4];
}

function inkMask(rgb, w, h, bg, rect, thresh) {
  var m = new Uint8Array(w * h);
  for (var y = rect[1]; y < rect[3]; y++) {
    for (var x = rect[0]; x < rect[2]; x++) {
      var o = (y * w + x) * 3;
      var d = Math.abs(rgb[o] - bg[0]) + Math.abs(rgb[o + 1] - bg[1]) + Math.abs(rgb[o + 2] - bg[2]);
      if (d > thresh) { m[y * w + x] = 1; }
    }
  }
  return m;
}

/**
 * Finds straight rules (the lines LEGO draws between steps and columns) in
 * an ink mask, removes them from it and returns them as separators.
 * A rule is a horizontal or vertical run of ink, long (>= 20% of the
 * region), thin (nothing alongside it) and with at least one free end: it
 * ends in background or at the region border. Leader lines from a callout
 * to the model end in ink at both ends and are kept.
 * Removing rules before forming blobs stops a diagram that touches a rule
 * from being merged with everything else the rule touches.
 */
function extractRules(m, w, h, rect) {
  var rules = [];
  function ink(x, y) {
    return x >= rect[0] && x < rect[2] && y >= rect[1] && y < rect[3] && m[y * w + x] === 1;
  }
  // Scans one orientation. at(u, v) maps (along, across) to (x, y).
  function scan(vertical) {
    var a0 = vertical ? rect[1] : rect[0], a1 = vertical ? rect[3] : rect[2];
    var c0 = vertical ? rect[0] : rect[1], c1 = vertical ? rect[2] : rect[3];
    var minLen = Math.max(20, Math.round((a1 - a0) * 0.2));
    function at(u, v) { return vertical ? ink(v, u) : ink(u, v); }
    // Any ink in along [u0,u1) x across [v-5, v+5]. Wide enough to catch
    // the rounded corner of a callout box, whose straight edges are not rules.
    function window(u0, u1, v) {
      for (var u = u0; u < u1; u++) {
        for (var d = -5; d <= 5; d++) { if (at(u, v + d)) { return true; } }
      }
      return false;
    }
    for (var v = c0; v < c1; v++) {
      var u = a0;
      while (u < a1) {
        if (!at(u, v)) { u++; continue; }
        var start = u;
        while (u < a1 && at(u, v)) { u++; }
        var end = u, len = end - start;
        if (len < minLen) { continue; }
        var side = 0;
        for (var k = start; k < end; k++) {
          if (at(k, v - 3) || at(k, v + 3)) { side++; }
        }
        if (side > len * 0.3) { continue; }
        var freeStart = start - a0 <= 2 || !window(start - 5, start, v);
        var freeEnd = a1 - end <= 2 || !window(end, end + 5, v);
        if (!freeStart && !freeEnd) { continue; }
        for (var k2 = start; k2 < end; k2++) {
          for (var d2 = -2; d2 <= 2; d2++) {
            var x = vertical ? v + d2 : k2, y = vertical ? k2 : v + d2;
            if (ink(x, y)) { m[y * w + x] = 0; }
          }
        }
        rules.push(vertical ? { x0: v - 1, y0: start, x1: v + 2, y1: end, vertical: true, n: len }
                            : { x0: start, y0: v - 1, x1: end, y1: v + 2, vertical: false, n: len });
      }
    }
  }
  scan(true);
  scan(false);
  return rules;
}

function dilate(m, w, h, rect) {
  var out = new Uint8Array(w * h);
  for (var y = rect[1]; y < rect[3]; y++) {
    for (var x = rect[0]; x < rect[2]; x++) {
      if (!m[y * w + x]) { continue; }
      for (var dy = -1; dy <= 1; dy++) {
        var yy = y + dy;
        if (yy < rect[1] || yy >= rect[3]) { continue; }
        for (var dx = -1; dx <= 1; dx++) {
          var xx = x + dx;
          if (xx >= rect[0] && xx < rect[2]) { out[yy * w + xx] = 1; }
        }
      }
    }
  }
  return out;
}

/** 8-connected components inside rect. Returns [{x0,y0,x1,y1,n}] (x1/y1 exclusive). */
function components(m, w, h, rect) {
  var label = new Int32Array(w * h);
  var comps = [];
  var stack = new Int32Array(w * h);
  for (var y = rect[1]; y < rect[3]; y++) {
    for (var x = rect[0]; x < rect[2]; x++) {
      var p = y * w + x;
      if (!m[p] || label[p]) { continue; }
      var c = { x0: x, y0: y, x1: x + 1, y1: y + 1, n: 0 };
      var id = comps.push(c);
      var sp = 0;
      stack[sp++] = p;
      label[p] = id;
      while (sp) {
        var q = stack[--sp];
        var qx = q % w, qy = (q - qx) / w;
        c.n++;
        if (qx < c.x0) { c.x0 = qx; }
        if (qx + 1 > c.x1) { c.x1 = qx + 1; }
        if (qy < c.y0) { c.y0 = qy; }
        if (qy + 1 > c.y1) { c.y1 = qy + 1; }
        for (var dy = -1; dy <= 1; dy++) {
          var ny = qy + dy;
          if (ny < rect[1] || ny >= rect[3]) { continue; }
          for (var dx = -1; dx <= 1; dx++) {
            var nx = qx + dx;
            if (nx < rect[0] || nx >= rect[2]) { continue; }
            var r = ny * w + nx;
            if (m[r] && !label[r]) { label[r] = id; stack[sp++] = r; }
          }
        }
      }
    }
  }
  return comps;
}

/* ------------------------------------------------------------ geometry */

function union(a, b) {
  if (!a) { return { x0: b.x0, y0: b.y0, x1: b.x1, y1: b.y1 }; }
  return { x0: Math.min(a.x0, b.x0), y0: Math.min(a.y0, b.y0), x1: Math.max(a.x1, b.x1), y1: Math.max(a.y1, b.y1) };
}
function overlaps(a, b) {
  return a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;
}
function contains(a, px, py) {
  return px >= a.x0 && px < a.x1 && py >= a.y0 && py < a.y1;
}

/** True if a separator rule lies between blob b and header hd. */
function blocked(seps, b, hd) {
  var bcx = (b.x0 + b.x1) / 2, bcy = (b.y0 + b.y1) / 2;
  var hcx = (hd.x0 + hd.x1) / 2, hcy = (hd.y0 + hd.y1) / 2;
  for (var i = 0; i < seps.length; i++) {
    var s = seps[i];
    if (s.vertical) {
      var sx = (s.x0 + s.x1) / 2;
      if ((bcx - sx) * (hcx - sx) < 0 && s.y0 <= Math.max(bcy, hcy) && s.y1 >= Math.min(bcy, hcy)) { return true; }
    } else {
      var sy = (s.y0 + s.y1) / 2;
      if ((bcy - sy) * (hcy - sy) < 0 && s.x0 <= Math.max(bcx, hcx) && s.x1 >= Math.min(bcx, hcx)) { return true; }
    }
  }
  return false;
}

/** Cost of attaching blob b to a step whose header is hd (lower is better). */
function cost(b, hd, tol) {
  var c = 0;
  if (b.y1 < hd.y0 - tol) { c += 100000 + (hd.y0 - b.y1); }  // blob above the header
  if (b.x1 < hd.x0 - tol) { c += 100000 + (hd.x0 - b.x1); }  // blob left of the header
  c += Math.max(0, b.y0 - hd.y1) + Math.max(0, b.x0 - hd.x1);
  return c;
}

/* ------------------------------------------------------------ segmentation */

/**
 * Segments one region of the analysis raster.
 *   ctx: {rgb, w, h, tol}
 *   rect: [x0, y0, x1, y1] in analysis pixels
 *   anchors: [{num, r: {x0,y0,x1,y1}}] in analysis pixels
 * Returns {crops: {num -> rect}, blobs: [{rect, owner}]}
 */
function segmentRegion(ctx, rect, anchors, depth, bg) {
  var w = ctx.w, h = ctx.h;
  var ink = inkMask(ctx.rgb, w, h, bg, rect, 36);
  (ctx.erase || []).forEach(function(e) {
    for (var y = Math.max(e.y0, rect[1]); y < Math.min(e.y1, rect[3]); y++) {
      for (var x = Math.max(e.x0, rect[0]); x < Math.min(e.x1, rect[2]); x++) { ink[y * w + x] = 0; }
    }
  });
  var seps = extractRules(ink, w, h, rect);
  var comps = components(dilate(ink, w, h, rect), w, h, rect);
  var rw = rect[2] - rect[0], rh = rect[3] - rect[1];

  var blobs = [];
  var rulers = [];
  comps.forEach(function(c) {
    var cw = c.x1 - c.x0, ch = c.y1 - c.y0;
    if (cw <= 3 && ch >= rh * 0.3) { c.vertical = true; seps.push(c); return; }
    if (ch <= 3 && cw >= rw * 0.3) { c.vertical = false; seps.push(c); return; }
    if (depth > 0 && cw >= rw * 0.95 && ch >= rh * 0.95) { return; } // the panel's own frame
    if (c.n < 3) { return; } // specks
    // The 1:1 axle/beam ruler is a page-level aid, not part of a step.
    // (Only when the blob is ruler-shaped: a diagram may touch the ruler.)
    if (ch < rh * 0.14 && (ctx.skip || []).some(function(r) { return overlaps(c, r); })) { rulers.push(c); return; }
    blobs.push(c);
  });
  // Drawings inside the ruler's box (the axle or beam shown 1:1) go with it.
  blobs = blobs.filter(function(c) {
    return !rulers.some(function(r) { return c.x0 >= r.x0 && c.x1 <= r.x1 && c.y0 >= r.y0 && c.y1 <= r.y1; });
  });

  // Rules and rulers are no step's, so crops that reach them paint them out.
  var out = { crops: {}, blobs: rulers.concat(seps).map(function(r) { return { rect: r, owner: -1 }; }) };
  if (!anchors.length) { return out; }

  // Headers: number + the parts callout directly above it.
  var headers = anchors.map(function(a) {
    var r = a.r, nh = r.y1 - r.y0;
    var hd = { x0: r.x0, y0: r.y0, x1: r.x1, y1: r.y1 };
    var best = null;
    blobs.forEach(function(b) {
      if (contains(b, (r.x0 + r.x1) / 2, (r.y0 + r.y1) / 2)) { return; }
      var gap = r.y0 - b.y1;
      var xOverlap = Math.min(b.x1, r.x0 + nh * 4) - Math.max(b.x0, r.x0 - nh);
      if (gap >= -2 && gap <= nh * 1.3 && xOverlap > 0 && b.y1 - b.y0 < rh * 0.6) {
        if (!best || b.y1 > best.y1) { best = b; }
      }
    });
    if (best) { hd = union(hd, best); best.header = true; }
    return hd;
  });

  // Panels holding several step numbers are segmented on their own background.
  var handled = [];
  blobs.forEach(function(b) {
    var inside = anchors.filter(function(a) { return contains(b, (a.r.x0 + a.r.x1) / 2, (a.r.y0 + a.r.y1) / 2); });
    if (inside.length >= 2 && depth < 2) {
      var sub = [b.x0, b.y0, b.x1, b.y1];
      var inner = [b.x0 + 2, b.y0 + 2, Math.max(b.x0 + 3, b.x1 - 2), Math.max(b.y0 + 3, b.y1 - 2)];
      var pbg = dominantColor(ctx.rgb, w, inner[0], inner[1], inner[2], inner[3]);
      var res = segmentRegion(ctx, sub, inside, depth + 1, pbg);
      Object.keys(res.crops).forEach(function(k) { out.crops[k] = union(out.crops[k], res.crops[k]); });
      res.blobs.forEach(function(x) { out.blobs.push(x); });
      b.panel = true;
      handled = handled.concat(inside);
    }
  });

  // Assign each remaining blob to the best header.
  blobs.forEach(function(b) {
    if (b.panel) { return; }
    var owner = -1, bestCost = Infinity;
    for (var i = 0; i < anchors.length; i++) {
      if (handled.indexOf(anchors[i]) >= 0) { continue; }
      var hd = headers[i];
      var c;
      if (contains(b, (anchors[i].r.x0 + anchors[i].r.x1) / 2, (anchors[i].r.y0 + anchors[i].r.y1) / 2) ||
          overlaps(b, hd) && b.header) {
        c = -1;
      } else {
        c = cost(b, hd, ctx.tol);
        if (blocked(seps, b, hd)) { c += 1000000; }
      }
      if (c < bestCost) { bestCost = c; owner = i; }
    }
    if (owner < 0) { return; }
    var num = anchors[owner].num;
    out.blobs.push({ rect: b, owner: num });
    out.crops[num] = union(out.crops[num], b);
  });
  anchors.forEach(function(a, i) {
    if (handled.indexOf(a) >= 0) { return; }
    out.crops[a.num] = union(out.crops[a.num], headers[i]);
  });
  return out;
}

/**
 * detect(boxes, stepSize, analysis) -> [{num, rect: {x, y, w, h}, mask: [rects]}]
 *   boxes: textBoxes() of the page
 *   analysis: {rgb, w, h, scale} render of the whole page at `scale`
 *   (page units * scale = analysis pixels)
 * mask: rectangles of other steps' content that intrude into this crop; the
 * renderer paints them with the background colour.
 */
function detect(boxes, stepSize, analysis) {
  var anchorsPU = anchorsFor(boxes, stepSize);
  if (!anchorsPU.length) { return { steps: [], bg: [255, 255, 255] }; }
  var s = analysis.scale, w = analysis.w, h = analysis.h;
  function toPx(b) {
    return { x0: Math.floor(b.x * s), y0: Math.floor(b.y * s), x1: Math.ceil((b.x + b.w) * s), y1: Math.ceil((b.y + b.h) * s) };
  }
  var anchors = anchorsPU.map(function(a) { return { num: a.num, r: toPx(a.box) }; });
  // Erase page numbers: small numbers near the top/bottom edge.
  var erase = boxes.filter(function(b) {
    return NUM_RE.test(b.str) && b.size < stepSize * 0.6 &&
      (b.y > analysis.pageH * 0.9 || b.y + b.h < analysis.pageH * 0.08);
  }).map(function(b) {
    var r = toPx(b);
    return { x0: r.x0 - 2, y0: r.y0 - 2, x1: r.x1 + 2, y1: r.y1 + 2 };
  });
  var skip = boxes.filter(function(b) { return b.str === '1:1'; }).map(toPx);
  var bg = dominantColor(analysis.rgb, w, 0, 0, w, h);
  var ctx = { rgb: analysis.rgb, w: w, h: h, tol: Math.max(2, Math.round(6 * s)), erase: erase, skip: skip };
  var res = segmentRegion(ctx, [0, 0, w, h], anchors, 0, bg);

  var steps = [];
  var seen = {};
  anchors.forEach(function(a) {
    if (seen[a.num]) { return; }
    seen[a.num] = true;
    var c = res.crops[a.num];
    if (!c) { return; }
    var pad = 2;
    var x0 = Math.max(0, c.x0 - pad), y0 = Math.max(0, c.y0 - pad);
    var x1 = Math.min(w, c.x1 + pad), y1 = Math.min(h, c.y1 + pad);
    var crop = { x0: x0, y0: y0, x1: x1, y1: y1 };
    var own = res.blobs.filter(function(b) { return b.owner === a.num; }).map(function(b) { return b.rect; });
    var mask = res.blobs.filter(function(b) {
      return b.owner !== a.num && overlaps(b.rect, crop) &&
        !own.some(function(o) { return overlaps(o, b.rect); });
    }).map(function(b) {
      return { x: b.rect.x0 / s, y: b.rect.y0 / s, w: (b.rect.x1 - b.rect.x0) / s, h: (b.rect.y1 - b.rect.y0) / s };
    });
    steps.push({
      num: a.num,
      rect: { x: x0 / s, y: y0 / s, w: (x1 - x0) / s, h: (y1 - y0) / s },
      mask: mask
    });
  });
  return { steps: steps, bg: bg };
}

module.exports = {
  textBoxes: textBoxes,
  calibrate: calibrate,
  anchorsFor: anchorsFor,
  detect: detect,
  isStepNumber: isStepNumber
};
