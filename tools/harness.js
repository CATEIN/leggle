#!/usr/bin/env node
/*
 * Runs the phone-side pipeline under Node.js, exactly as PebbleKit JS would,
 * and writes PNG previews of what the watch receives.
 *
 *   node tools/harness.js 42100                      first 6 steps, Pebble 2 Duo
 *   node tools/harness.js 42100 --profile emery --count 10
 *   node tools/harness.js 42100 --goto 120 --count 3
 *   node tools/harness.js 42100 --booklet 2
 *   node tools/harness.js 42100 --pdf booklet1.pdf    use a local copy of booklet 1
 *   node tools/harness.js 42100 --pages 20,21         page overlays of detected steps
 *
 * Output goes to build/harness/. Remote PDFs are read with HTTP Range
 * requests, so this also measures how much a phone would download.
 */
'use strict';
global.require = require; // PDF.js's Node code paths call require()

var fs = require('fs');
var path = require('path');
var api = require('../src/pkjs/lego_api');
var nav = require('../src/pkjs/steps/navigator');
var encode = require('../src/pkjs/image/encode');
var pageRender = require('../src/pkjs/render/page_render');
var detect = require('../src/pkjs/steps/step_detect');
var png = require('./lib/png');

var PROFILES = {
  flint: { w: 144, h: 168, color: false, round: false },
  diorite: { w: 144, h: 168, color: false, round: false },
  basalt: { w: 144, h: 168, color: true, round: false },
  emery: { w: 200, h: 228, color: true, round: false },
  chalk: { w: 180, h: 180, color: true, round: true },
  gabbro: { w: 260, h: 260, color: true, round: true }
};

function arg(name, dflt) {
  var i = process.argv.indexOf('--' + name);
  return i > 0 ? process.argv[i + 1] : dflt;
}

var setNum = process.argv[2];
if (!setNum || /^--/.test(setNum)) {
  console.error('usage: node tools/harness.js <set> [--profile flint] [--count 6] [--goto N] [--booklet N] [--pdf file] [--pages a,b]');
  process.exit(1);
}
var profName = arg('profile', 'flint');
var profile = PROFILES[profName];
var count = parseInt(arg('count', '6'), 10);
var out = path.join(__dirname, '..', 'build', 'harness');
fs.mkdirSync(out, { recursive: true });

function status(t) { process.stdout.write('  .. ' + t + '\n'); }

function preview(enc, file) {
  var rgb = encode.decodeToRgb(enc);
  fs.writeFileSync(file, png.encode(enc.w, enc.h, rgb, 3));
}

function overlay(bk, p) {
  return bk.pageSteps(p).then(function(steps) {
    return bk.doc.getPage(p).then(function(page) {
      var vp = page.getViewport({ scale: 1 });
      return pageRender.renderRegion(page, { x: 0, y: 0, w: vp.width, h: vp.height }, 1, { supersample: 1 })
        .then(function(img) {
          var cols = [[230, 0, 0], [0, 160, 0], [0, 0, 230], [200, 0, 200], [0, 170, 170], [240, 140, 0]];
          steps.forEach(function(s, k) {
            var c = cols[k % cols.length];
            var x0 = s.rect.x | 0, y0 = s.rect.y | 0, x1 = (s.rect.x + s.rect.w) | 0, y1 = (s.rect.y + s.rect.h) | 0;
            for (var t = 0; t < 3; t++) {
              for (var x = x0; x < x1; x++) { [y0 + t, y1 - 1 - t].forEach(function(y) { put(x, y); }); }
              for (var y = y0; y < y1; y++) { [x0 + t, x1 - 1 - t].forEach(function(x) { put(x, y); }); }
            }
            function put(x, y) {
              if (x < 0 || y < 0 || x >= img.w || y >= img.h) { return; }
              var o = (y * img.w + x) * 3;
              img.rgb[o] = c[0]; img.rgb[o + 1] = c[1]; img.rgb[o + 2] = c[2];
            }
          });
          var f = path.join(out, setNum + '_b' + bk.info.seq + '_p' + p + '_steps.png');
          fs.writeFileSync(f, png.encode(img.w, img.h, img.rgb, 3));
          console.log('page ' + p + ': ' + steps.map(function(s) { return s.num; }).join(', ') + ' -> ' + f);
        });
    });
  });
}

var t0 = Date.now();
api.lookup(setNum).then(function(info) {
  console.log(info.setNumber + ' ' + info.name + ' (' + info.year + ', ' + info.pieces + ' pcs), ' +
    info.booklets.length + ' booklet(s):');
  info.booklets.forEach(function(b) {
    console.log('  ' + b.seq + '/' + b.of + '  ' + (b.size / 1048576).toFixed(1) + ' MB  ' + b.url);
  });
  var pdf = arg('pdf', null);
  var session = new nav.SetSession(info, { status: status });
  var b = parseInt(arg('booklet', '1'), 10) - 1;
  if (pdf) { session.booklets[b].opts = { status: status, localBytes: new Uint8Array(fs.readFileSync(pdf)) }; }
  var bk = session.booklets[b];

  if (arg('pages', null)) {
    return bk.open().then(function() {
      console.log('step number size: ' + bk.idx.stepSize + ' pt');
      var chain = Promise.resolve();
      arg('pages').split(',').map(Number).forEach(function(p) { chain = chain.then(function() { return overlay(bk, p); }); });
      return chain;
    });
  }

  var start = arg('goto', null) ? session.gotoStep(parseInt(arg('goto'), 10)) : session.first(b);
  var n = 0;
  function show(loc) {
    var t1 = Date.now();
    return session.describe(loc).then(function(d) {
      return session.booklet(loc.b).renderStep(loc.p, loc.i, profile).then(function(enc) {
        var f = path.join(out, setNum + '_' + profName + '_' + d.label.replace(/[^\w]+/g, '_') + '.png');
        preview(enc, f);
        var mb = (session.booklet(loc.b).doc.bytesFetched / 1048576).toFixed(1);
        console.log(d.label + '  (booklet ' + (loc.b + 1) + ', page ' + loc.p + ')  ' + enc.w + 'x' + enc.h +
          '  raw ' + enc.raw.length + ' B -> packed ' + enc.packed.length + ' B  ' + (Date.now() - t1) + ' ms' +
          '  [downloaded so far: ' + mb + ' MB]');
        n++;
        if (n >= count) { return null; }
        return session.next(loc).then(show);
      });
    });
  }
  return start.then(show);
}).then(function() {
  console.log('done in ' + ((Date.now() - t0) / 1000).toFixed(1) + ' s; previews in ' + out);
  process.exit(0);
}, function(err) {
  console.error('FAILED: ' + (err.code ? err.code + ': ' : '') + err.message);
  if (process.env.DEBUG) { console.error(err.stack); }
  process.exit(1);
});

void detect;
