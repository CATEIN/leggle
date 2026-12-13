/*
 * Loads PDF.js inside PebbleKit JS and opens remote PDFs lazily.
 *
 * - PDF.js (ES5 build) is stored as source strings (vendor/pdfjs_src.js) and
 *   evaluated here, so the SDK's webpack 1 never has to parse it.
 * - The PDF.js "worker" runs on the same thread: we evaluate the worker
 *   bundle first and expose it as globalThis.pdfjsWorker, which PDF.js uses as
 *   its in-thread "fake worker". PebbleKit JS has no Web Workers.
 * - Documents are opened through a PDFDataRangeTransport that fetches only
 *   the byte ranges PDF.js asks for (HTTP Range requests). LEGO booklets are
 *   often 100+ MB; a single page usually needs well under 1 MB.
 */
'use strict';

var http = require('./http');

var CHUNK = 32768;     // PDF.js range chunk size (bytes); PDF.js merges adjacent chunks
var HEAVY = 700000;    // a text-only scan needing more than this in one request is 'heavy'

var lib = null;

function globalObj() {
  /* eslint-disable no-new-func */
  if (typeof globalThis !== 'undefined') { return globalThis; }
  if (typeof window !== 'undefined') { return window; }
  if (typeof self !== 'undefined') { return self; }
  return (new Function('return this'))();
}

function evalUmd(src) {
  var mod = { exports: {} };
  // UMD wrappers pick module.exports when `module` and `exports` are objects.
  (new Function('module', 'exports', 'define', src))(mod, mod.exports, undefined);
  return mod.exports;
}

/** Returns the pdfjs-dist API object, evaluating it on first use. */
function pdfjs() {
  if (lib) { return lib; }
  var vendor = require('./vendor/pdfjs_src');
  var g = globalObj();
  if (!g.globalThis) { g.globalThis = g; }
  g.pdfjsWorker = evalUmd(vendor.worker);
  lib = evalUmd(vendor.main);
  lib.GlobalWorkerOptions.workerSrc = 'in-thread'; // never loaded; pdfjsWorker is used
  return lib;
}

/**
 * A remote PDF opened with range requests.
 *   var doc = new RemotePdf(url, sizeBytes, {onBytes: fn})
 *   doc.open().then(...); doc.guard(promise) rejects if a download fails.
 *
 * Text-only scans (scanText) avoid "heavy" pages: LEGO booklets open with
 * illustration pages whose content streams are several MB of vector data.
 * When a scan asks for more than HEAVY bytes in one request, the request is
 * held back and the scan fails with code 'heavy'. Held requests are fetched
 * when the page is needed later (release(page)), or by a watchdog when any
 * other operation stalls with nothing in flight (a held range may contain
 * objects of other pages).
 */
function RemotePdf(url, length, opts) {
  this.url = url;
  this.length = length;
  this.opts = opts || {};
  this.bytesFetched = 0;
  this.proxy = null;
  this._failure = null;
  this._failWaiters = [];
  this._scanPage = 0;        // page being text-scanned, 0 = not scanning
  this._onHeavy = null;
  this._held = {};           // page -> [[begin, end], ...] not yet fetched
  this._inflight = 0;
  this._transport = null;
}

function heavyError(page) {
  var e = new Error('Page ' + page + ' is heavy');
  e.code = 'heavy';
  return e;
}

RemotePdf.prototype._fail = function(err) {
  if (this._failure) { return; }
  this._failure = err;
  this._failWaiters.forEach(function(fn) { fn(err); });
  this._failWaiters = [];
};

/** Rejects as soon as any range download for this document fails. */
RemotePdf.prototype.guard = function(promise, timeoutMs) {
  var self = this;
  return new Promise(function(resolve, reject) {
    if (self._failure) { reject(self._failure); return; }
    var done = false;
    var timer = timeoutMs ? setTimeout(function() {
      if (!done) { finish(); reject(new http.HttpError('Timed out', 0, 'timeout')); }
    }, timeoutMs) : null;
    // Watchdog: waiting with no download in flight means we wait on held
    // bytes, also during a scan of another page: PDF.js does not request a
    // range again while an earlier request for it is outstanding, so a page
    // whose objects overlap a held range would wait forever.
    var idle = 0;
    var dog = setInterval(function() {
      idle = self._inflight === 0 ? idle + 1 : 0;
      if (idle >= 2 && Object.keys(self._held).length) {
        idle = 0;
        self.release();
      }
    }, 500);
    function finish() {
      done = true;
      if (timer) { clearTimeout(timer); }
      clearInterval(dog);
    }
    self._failWaiters.push(function(err) {
      if (!done) { finish(); reject(err); }
    });
    promise.then(function(v) {
      if (!done) { finish(); resolve(v); }
    }, function(e) {
      if (!done) { finish(); reject(e); }
    });
  });
};

RemotePdf.prototype.open = function() {
  var self = this;
  var P = pdfjs();
  var transport = new P.PDFDataRangeTransport(this.length, null);
  this._transport = transport;
  transport.requestDataRange = function(begin, end) {
    if (self._failure) { return; }
    if (self._scanPage && end - begin > HEAVY) {
      var page = self._scanPage;
      (self._held[page] = self._held[page] || []).push([begin, end]);
      if (self._onHeavy) { self._onHeavy(heavyError(page)); }
      return;
    }
    self._fetch(begin, end);
  };
  var task = P.getDocument({
    range: transport,
    length: this.length,
    rangeChunkSize: CHUNK,
    disableAutoFetch: true,
    disableStream: true,
    disableFontFace: true,
    isEvalSupported: false,
    stopAtErrors: false,
    verbosity: (typeof process !== "undefined" && process.env && process.env.PDFJS_VERBOSE) ? 5 : 0
  });
  return this.guard(task.promise, 120000).then(function(proxy) {
    self.proxy = proxy;
    return self;
  });
};

RemotePdf.prototype._fetch = function(begin, end) {
  var self = this;
  this._inflight++;
  http.getRange(this.url, begin, end).then(function(bytes) {
    self._inflight--;
    self.bytesFetched += bytes.length;
    if (self.opts.onBytes) { self.opts.onBytes(self.bytesFetched); }
    if (self._transport) { self._transport.onDataRange(begin, bytes); }
  }, function(err) {
    self._inflight--;
    self._fail(err);
  });
};

/** Fetches bytes held back from earlier scans of `page` (all pages if omitted). */
RemotePdf.prototype.release = function(page) {
  var self = this;
  var pages = page ? [page] : Object.keys(this._held);
  pages.forEach(function(p) {
    (self._held[p] || []).forEach(function(r) { self._fetch(r[0], r[1]); });
    delete self._held[p];
  });
};

RemotePdf.prototype.isHeld = function(page) {
  return !!this._held[page];
};

/**
 * Text items of page n without downloading heavy content. Rejects with
 * code 'heavy' if the page needs a large download (see above).
 */
RemotePdf.prototype.scanText = function(n) {
  var self = this;
  if (this._held[n]) { return Promise.reject(heavyError(n)); }
  this._scanPage = n;
  var g = globalObj();
  g.__pdfjsLazyImages = true;
  var heavy = new Promise(function(resolve, reject) { self._onHeavy = reject; });
  var work = this.proxy.getPage(n).then(function(page) {
    return page.getTextContent().then(function(tc) { return { page: page, items: tc.items }; });
  });
  function done() { self._scanPage = 0; self._onHeavy = null; g.__pdfjsLazyImages = false; }
  return this.guard(Promise.race([work, heavy]), 120000).then(function(r) { done(); return r; },
    function(e) { done(); throw e; });
};

RemotePdf.prototype.numPages = function() {
  return this.proxy.numPages;
};

/** Full access to page n (fetches anything held back for it first). */
RemotePdf.prototype.getPage = function(n) {
  this.release(n);
  return this.guard(this.proxy.getPage(n), 120000);
};

RemotePdf.prototype.failed = function() {
  return !!this._failure;
};

RemotePdf.prototype.close = function() {
  if (this.proxy) {
    try { this.proxy.destroy(); } catch (e) { /* ignore */ }
    this.proxy = null;
  }
};

/** Opens an in-memory PDF (used by the Node harness for local files). */
function openLocal(bytes) {
  var P = pdfjs();
  return P.getDocument({ data: bytes, disableFontFace: true, isEvalSupported: false, verbosity: 0 })
    .promise.then(function(proxy) {
      var doc = new RemotePdf('local', bytes.length);
      doc.proxy = proxy;
      doc.scanText = function(n) {
        return proxy.getPage(n).then(function(page) {
          return page.getTextContent().then(function(tc) { return { page: page, items: tc.items }; });
        });
      };
      return doc;
    });
}

module.exports = {
  pdfjs: pdfjs,
  RemotePdf: RemotePdf,
  openLocal: openLocal
};
