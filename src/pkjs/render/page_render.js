/*
 * Renders a rectangular region of a PDF page to an RGB buffer.
 *
 * Two back ends:
 *  - 'canvas': PDF.js's own renderer on an HTML canvas (best fidelity: real
 *    fonts, soft masks, exact clipping). Needs a DOM, i.e. a WebView-based
 *    PebbleKit JS runtime, or a canvas factory (Node harness).
 *  - 'raster': raster.js, which needs no DOM. Used automatically when no
 *    canvas is available (e.g. the SDK emulator).
 *
 * Regions are given in "page units": PDF.js viewport coordinates at scale 1
 * (points, origin top-left).
 */
'use strict';

var raster = require('./raster');
var pdfLoader = require('../pdf_loader');

var forcedBackend = null;

function hasDomCanvas() {
  try {
    return typeof document !== 'undefined' && !!document.createElement &&
      !!document.createElement('canvas').getContext('2d');
  } catch (e) {
    return false;
  }
}

function backend(opts) {
  if (opts && opts.backend) { return opts.backend; }
  if (forcedBackend) { return forcedBackend; }
  if (opts && opts.canvasFactory) { return 'canvas'; }
  return hasDomCanvas() ? 'canvas' : 'raster';
}

function domCanvasFactory() {
  return {
    create: function(w, h) {
      var c = document.createElement('canvas');
      c.width = w; c.height = h;
      return { canvas: c, context: c.getContext('2d') };
    },
    reset: function(cc, w, h) { cc.canvas.width = w; cc.canvas.height = h; },
    destroy: function(cc) { cc.canvas.width = 0; cc.canvas.height = 0; }
  };
}

function waitForObjects(page, opList, OPS) {
  var waits = [];
  for (var i = 0; i < opList.fnArray.length; i++) {
    if (opList.fnArray[i] !== OPS.dependency) { continue; }
    (opList.argsArray[i] || []).forEach(function(id) {
      var store = /^g_/.test(id) ? page.commonObjs : page.objs;
      waits.push(new Promise(function(resolve) {
        try {
          store.get(id, resolve);
        } catch (e) {
          resolve(null);
        }
      }));
    });
  }
  return Promise.all(waits);
}

function objLookup(page) {
  return function(id) {
    var store = /^g_/.test(id) ? page.commonObjs : page.objs;
    try {
      return store.has(id) ? store.get(id) : null;
    } catch (e) {
      return null;
    }
  };
}

/** Box-filter downsample of an RGB buffer by integer factor k. */
function downsample(rgb, w, h, k) {
  if (k === 1) { return rgb; }
  var ow = Math.floor(w / k), oh = Math.floor(h / k);
  var out = new Uint8ClampedArray(ow * oh * 3);
  var n = k * k;
  for (var y = 0; y < oh; y++) {
    for (var x = 0; x < ow; x++) {
      var r = 0, g = 0, b = 0;
      for (var dy = 0; dy < k; dy++) {
        var o = ((y * k + dy) * w + x * k) * 3;
        for (var dx = 0; dx < k; dx++, o += 3) { r += rgb[o]; g += rgb[o + 1]; b += rgb[o + 2]; }
      }
      var q = (y * ow + x) * 3;
      out[q] = r / n; out[q + 1] = g / n; out[q + 2] = b / n;
    }
  }
  return out;
}

/**
 * renderRegion(page, region, scale, opts) -> Promise<{w, h, rgb}>
 *   region: {x, y, w, h} in page units; scale: output pixels per page unit.
 *   opts: { supersample (default 2), backend, canvasFactory, opList, textItems,
 *           skipImage([x0,y0,x1,y1] in page units) -> true leaves the image out
 *           (raster backend only) }
 */
function renderRegion(page, region, scale, opts) {
  opts = opts || {};
  var ss = opts.supersample || 2;
  var outW = Math.max(1, Math.round(region.w * scale));
  var outH = Math.max(1, Math.round(region.h * scale));
  var W = outW * ss, H = outH * ss, s = scale * ss;
  var vp1 = page.getViewport({ scale: 1 });

  if (backend(opts) === 'canvas') {
    var factory = opts.canvasFactory || domCanvasFactory();
    var cc = factory.create(W, H);
    cc.context.fillStyle = '#ffffff';
    cc.context.fillRect(0, 0, W, H);
    var vp = page.getViewport({ scale: s, offsetX: -region.x * s, offsetY: -region.y * s });
    return page.render({ canvasContext: cc.context, viewport: vp, canvasFactory: factory }).promise
      .then(function() {
        var rgba = cc.context.getImageData(0, 0, W, H).data;
        var rgb = new Uint8ClampedArray(W * H * 3);
        for (var i = 0, j = 0; i < rgba.length; i += 4, j += 3) {
          var a = rgba[i + 3] / 255;
          rgb[j] = rgba[i] * a + 255 * (1 - a);
          rgb[j + 1] = rgba[i + 1] * a + 255 * (1 - a);
          rgb[j + 2] = rgba[i + 2] * a + 255 * (1 - a);
        }
        factory.destroy(cc);
        return { w: outW, h: outH, rgb: downsample(rgb, W, H, ss) };
      });
  }

  var OPS = pdfLoader.pdfjs().OPS;
  var opListP = opts.opList ? Promise.resolve(opts.opList) : page.getOperatorList();
  var textP = opts.textItems ? Promise.resolve(opts.textItems)
    : page.getTextContent().then(function(tc) { return tc.items; });
  return Promise.all([opListP, textP]).then(function(res) {
    var opList = res[0], items = res[1];
    return waitForObjects(page, opList, OPS).then(function() {
      var R = new raster.Raster(W, H);
      // skipImage works in page units; the rasterizer reports raster pixels.
      var skip = opts.skipImage && function(bb) {
        return opts.skipImage([bb[0] / s + region.x, bb[1] / s + region.y, bb[2] / s + region.x, bb[3] / s + region.y]);
      };
      var base = raster.mul([s, 0, 0, s, -region.x * s, -region.y * s], vp1.transform);
      raster.execute(R, opList, objLookup(page), base, OPS,
        { minLineWidth: Math.max(1, ss * 0.8), skipImage: skip });
      raster.drawText(R, items, base, { minLineWidth: Math.max(1, ss * 0.8) });
      return { w: outW, h: outH, rgb: downsample(R.rgb, W, H, ss) };
    });
  });
}

/**
 * A skipImage filter that leaves out page backdrops: decorative pictures
 * behind the instructions (e.g. the space scenery in 10497), which would
 * otherwise merge callouts, rules and diagrams into one blob. They are drawn
 * first, as image tiles that touch the page edge or lie flush against another
 * backdrop tile (tiles are cut around content images, so content can also be
 * flush with a tile: only the leading run of images counts). Diagrams never
 * touch the page edge, so nothing is removed
 * from booklets on plain backgrounds. Keeps state: use one per render.
 */
function backdropFilter(pageW, pageH) {
  var EDGE = 2, FLUSH = 4;  // page units
  var tiles = [];
  function overlaps(a0, a1, b0, b1) { return Math.min(a1, b1) - Math.max(a0, b0) > FLUSH; }
  function flush(a, b) {
    var x = (Math.abs(a[2] - b[0]) <= FLUSH || Math.abs(a[0] - b[2]) <= FLUSH) && overlaps(a[1], a[3], b[1], b[3]);
    var y = (Math.abs(a[3] - b[1]) <= FLUSH || Math.abs(a[1] - b[3]) <= FLUSH) && overlaps(a[0], a[2], b[0], b[2]);
    return x || y;
  }
  var done = false;
  return function(bb) {
    if (done) { return false; }
    var edge = bb[0] <= EDGE || bb[1] <= EDGE || bb[2] >= pageW - EDGE || bb[3] >= pageH - EDGE;
    if (edge || tiles.some(function(t) { return flush(t, bb); })) {
      tiles.push(bb);
      return true;
    }
    done = true;  // the backdrop is painted first: later images are content
    return false;
  };
}

module.exports = {
  backdropFilter: backdropFilter,
  renderRegion: renderRegion,
  hasDomCanvas: hasDomCanvas,
  downsample: downsample,
  setBackend: function(b) { forcedBackend = b; },
  backend: backend
};
