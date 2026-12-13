/*
 * One instruction booklet (PDF): opening it lazily, learning its step-number
 * size, finding the steps on each page, and rendering a step for a watch.
 *
 * Per-booklet results are kept on the phone (store 'idx:<pdfId>'):
 *   { stepSize, pages: { <page>: { n: [step numbers], s: [steps], bg, heavy } } }
 * where n comes from the text layer alone (cheap: used for searching) and s
 * from full detection (needs a render). Step rects are in page units.
 * heavy marks pages skipped because reading even their text would download
 * megabytes (illustration pages); the navigator loads them only if step
 * numbering shows a gap there.
 */
'use strict';

var pdfLoader = require('../pdf_loader');
var pageRender = require('../render/page_render');
var detect = require('./step_detect');
var encode = require('../image/encode');
var store = require('../store');

var ANALYSIS_SCALE = 0.4;  // analysis raster: ~300 px wide for a 765 pt page
// Bump when step detection or rendering changes, so results cached on the
// phone with the old code are not reused.
var DETECT_VERSION = 2;
var CALIBRATION_PAGES = [0.2, 0.35, 0.5, 0.65, 0.8];

function Booklet(set, info, opts) {
  this.set = set;            // set number
  this.info = info;          // {id, url, size, seq, of}
  this.opts = opts || {};    // {status(text), canvasFactory, backend}
  this.doc = null;
  this.idx = store.getJson(idxKey(info.id), null) || { pages: {} };
  this._opening = null;
  this._saveTimer = null;
}

Booklet.prototype.status = function(text) {
  if (this.opts.status) { this.opts.status(text); }
};

Booklet.prototype.save = function() {
  var self = this;
  if (this._saveTimer) { return; }
  this._saveTimer = setTimeout(function() {
    self._saveTimer = null;
    store.setJson(idxKey(self.info.id), self.idx);
  }, 500);
};

Booklet.prototype.open = function() {
  var self = this;
  if (this.doc && this.doc.failed()) {
    // A download failed earlier: start again with a fresh document.
    this.doc.close();
    this.doc = null;
  }
  if (this.doc) { return Promise.resolve(this); }
  if (this._opening) { return this._opening; }
  this.status('Opening booklet ' + this.info.seq);
  var p;
  if (this.opts.localBytes) {
    p = pdfLoader.openLocal(this.opts.localBytes);
  } else {
    var doc = new pdfLoader.RemotePdf(this.info.url, this.info.size, {
      onBytes: function(n) { self.bytes = n; }
    });
    p = doc.open();
  }
  this._opening = p.then(function(doc) {
    self.doc = doc;
    self.idx.numPages = doc.numPages();
    return self.calibrate();
  }).then(function() {
    self._opening = null;
    return self;
  }, function(err) {
    self._opening = null;
    throw err;
  });
  return this._opening;
};

Booklet.prototype.numPages = function() {
  return this.idx.numPages || (this.doc ? this.doc.numPages() : 0);
};

Booklet.prototype.close = function() {
  if (this.doc) { this.doc.close(); this.doc = null; }
};

function withBoxes(r) {
  return { page: r.page, items: r.items,
           boxes: detect.textBoxes(r.items, r.page.getViewport({ scale: 1 }).transform) };
}

/** Text of page p; light scan unless full is set (then heavy pages are loaded). */
Booklet.prototype._text = function(p, full) {
  if (full) {
    return this.doc.getPage(p).then(function(page) {
      return page.getTextContent().then(function(tc) { return withBoxes({ page: page, items: tc.items }); });
    });
  }
  return this.doc.scanText(p).then(withBoxes, function(err) {
    if (err && err.code === 'heavy') { return null; }
    throw err;
  });
};

Booklet.prototype.calibrate = function() {
  var self = this;
  if (this.idx.stepSize !== undefined) { return Promise.resolve(this.idx.stepSize); }
  var n = this.doc.numPages();
  var pages = CALIBRATION_PAGES.map(function(f) { return Math.max(1, Math.min(n, Math.round(n * f))); });
  this.status('Reading booklet ' + this.info.seq);
  var all = [];
  var chain = Promise.resolve();
  pages.forEach(function(p) {
    chain = chain.then(function() {
      // Skip heavy pages: try up to three following pages instead.
      function tryPage(q, left) {
        if (q > n || left <= 0) { return null; }
        return self._text(q, false).then(function(t) {
          if (t) { all.push(t.boxes); return null; }
          return tryPage(q + 1, left - 1);
        });
      }
      return tryPage(p, 3);
    });
  });
  return chain.then(function() {
    self.idx.stepSize = detect.calibrate(all);
    self.save();
    return self.idx.stepSize;
  });
};

/** True when this booklet has machine-readable step numbers. */
Booklet.prototype.hasStepText = function() {
  return this.idx.stepSize > 0;
};

/**
 * Step numbers on page p from the text layer only (cheap). Heavy pages give
 * [] and are flagged, unless full is set.
 */
Booklet.prototype.pageNumbers = function(p, full) {
  var self = this;
  var rec = this.idx.pages[p];
  if (rec && rec.n && !(full && rec.heavy)) { return Promise.resolve(rec.n); }
  return this.open().then(function() {
    return self._text(p, !!full);
  }).then(function(t) {
    var r = self.idx.pages[p] = self.idx.pages[p] || {};
    if (!t) {
      r.n = [];
      r.heavy = true;
    } else {
      var nums = detect.anchorsFor(t.boxes, self.idx.stepSize).map(function(a) { return a.num; });
      r.n = nums.filter(function(v, i) { return nums.indexOf(v) === i; }).sort(function(a, b) { return a - b; });
      delete r.heavy;
      delete r.s;
    }
    self.save();
    return r.n;
  });
};

Booklet.prototype.isHeavy = function(p) {
  return !!(this.idx.pages[p] && this.idx.pages[p].heavy);
};

/**
 * Steps on page p: [{num, rect:{x,y,w,h}, mask:[rects]}] in step order.
 * Booklets without step text fall back to the page's content split in two
 * halves (num = null).
 */
Booklet.prototype.pageSteps = function(p, full) {
  var self = this;
  var rec = this.idx.pages[p];
  if (rec && rec.s && !(full && rec.heavy)) { return Promise.resolve(rec.s); }
  var page;
  return this.open().then(function() {
    return self.pageNumbers(p, full);
  }).then(function(nums) {
    if (self.hasStepText() && !nums.length) {
      self.idx.pages[p].s = [];
      self.save();
      return [];
    }
    if (!self.hasStepText() && self.isHeavy(p) && !full) {
      self.idx.pages[p].s = [];
      return [];
    }
    self.status('Finding steps on page ' + p);
    return self._text(p, true).then(function(t) {
      page = t.page;
      var vp = page.getViewport({ scale: 1 });
      return self.doc.guard(pageRender.renderRegion(page, { x: 0, y: 0, w: vp.width, h: vp.height }, ANALYSIS_SCALE, {
        supersample: 1, textItems: t.items, backend: self.opts.backend, canvasFactory: self.opts.canvasFactory,
        skipImage: pageRender.backdropFilter(vp.width, vp.height)
      }), 180000).then(function(an) {
        var analysis = { rgb: an.rgb, w: an.w, h: an.h, scale: ANALYSIS_SCALE, pageH: vp.height };
        var steps, bg;
        if (self.hasStepText()) {
          var res = detect.detect(t.boxes, self.idx.stepSize, analysis);
          steps = res.steps.sort(function(a, b) { return a.num - b.num; });
          bg = res.bg;
        } else {
          var fb = fallbackSteps(analysis, vp);
          steps = fb.steps;
          bg = fb.bg;
        }
        steps = steps.map(compactStep);
        self.idx.pages[p].s = steps;
        self.idx.pages[p].bg = bg;
        self.save();
        return steps;
      });
    });
  });
};

function r1(v) { return Math.round(v * 10) / 10; }

function compactStep(s) {
  return {
    num: s.num,
    rect: { x: r1(s.rect.x), y: r1(s.rect.y), w: r1(s.rect.w), h: r1(s.rect.h) },
    mask: (s.mask || []).map(function(m) { return { x: r1(m.x), y: r1(m.y), w: r1(m.w), h: r1(m.h) }; })
  };
}

/** No step text: content bounding box, split into halves along its long side. */
function fallbackSteps(an, vp) {
  var rgb = an.rgb, w = an.w, h = an.h;
  var bg = [rgb[0], rgb[1], rgb[2]];
  var x0 = w, y0 = h, x1 = 0, y1 = 0;
  for (var y = 0; y < h; y++) {
    for (var x = 0; x < w; x++) {
      var o = (y * w + x) * 3;
      if (Math.abs(rgb[o] - bg[0]) + Math.abs(rgb[o + 1] - bg[1]) + Math.abs(rgb[o + 2] - bg[2]) > 40) {
        if (x < x0) { x0 = x; } if (x > x1) { x1 = x; }
        if (y < y0) { y0 = y; } if (y > y1) { y1 = y; }
      }
    }
  }
  if (x1 <= x0 || y1 <= y0) { return { steps: [], bg: bg }; }
  var s = an.scale;
  var R = { x: x0 / s, y: y0 / s, w: (x1 - x0 + 1) / s, h: (y1 - y0 + 1) / s };
  var halves = R.w > R.h * 1.2 ?
    [{ x: R.x, y: R.y, w: R.w / 2, h: R.h }, { x: R.x + R.w / 2, y: R.y, w: R.w / 2, h: R.h }] :
    [R];
  void vp;
  return { steps: halves.map(function(r) { return { num: null, rect: r, mask: [] }; }), bg: bg };
}

/**
 * Renders step i of page p for a watch profile and encodes it.
 *   profile: {w, h, color, round} (content box computed here)
 * Resolves with an encoded image (see image/encode.js), cached on the phone.
 */
Booklet.prototype.renderStep = function(p, i, profile) {
  var self = this;
  var key = 'v' + DETECT_VERSION + ':' + this.info.id + ':' + p + ':' + i + ':' + profileKey(profile);
  var hit = store.getImage(key);
  if (hit) { return Promise.resolve(hit); }
  var step, bg;
  return this.pageSteps(p).then(function(steps) {
    step = steps[i];
    if (!step) { throw new Error('No step ' + i + ' on page ' + p); }
    bg = (self.idx.pages[p] && self.idx.pages[p].bg) || [255, 255, 255];
    self.status(step.num ? 'Drawing step ' + step.num : 'Drawing page ' + p);
    return self.doc.getPage(p);
  }).then(function(page) {
    var box = contentBox(profile);
    var r = step.rect;
    var scale = Math.min(box.w / r.w, box.h / r.h, 2.5);
    var vp = page.getViewport({ scale: 1 });
    return self.doc.guard(pageRender.renderRegion(page, r, scale, {
      supersample: profile.color ? 2 : 3, backend: self.opts.backend, canvasFactory: self.opts.canvasFactory,
      skipImage: pageRender.backdropFilter(vp.width, vp.height)
    }), 180000).then(function(img) {
      var blank = step.mask.map(function(m) {
        return { x: (m.x - r.x) * scale, y: (m.y - r.y) * scale, w: m.w * scale, h: m.h * scale };
      });
      var enc = encode.encode(img, { color: profile.color, bg: bg, blank: blank });
      store.putImage(key, enc);
      return enc;
    });
  });
};

function idxKey(id) {
  return 'idx' + DETECT_VERSION + ':' + id;
}

function contentBox(profile) {
  if (profile.round) {
    // The largest useful area of a round screen: a square a bit larger than
    // the inscribed one (corners of diagrams are usually empty).
    var d = Math.floor(Math.min(profile.w, profile.h) * 0.8);
    return { w: d, h: d };
  }
  return { w: profile.w, h: profile.h };
}

function profileKey(p) {
  return p.w + 'x' + p.h + (p.color ? 'c' : 'b') + (p.round ? 'r' : '');
}

module.exports = {
  Booklet: Booklet,
  contentBox: contentBox,
  profileKey: profileKey
};
