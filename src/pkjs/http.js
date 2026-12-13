/*
 * Minimal HTTP helpers for PebbleKit JS.
 *
 * PebbleKit JS guarantees XMLHttpRequest (on phones and in the emulator's
 * pypkjs). The fetch() branch only exists so the same modules run under
 * Node.js in tools/harness.js.
 */
'use strict';

var DEFAULT_TIMEOUT = 30000;

function HttpError(message, status, kind) {
  this.name = 'HttpError';
  this.message = message;
  this.status = status || 0;
  this.kind = kind || 'network'; // network | timeout | http
}
HttpError.prototype = Object.create(Error.prototype);

function hasXhr() {
  return typeof XMLHttpRequest !== 'undefined';
}

/**
 * request({method, url, headers, body, responseType, timeout}) -> Promise<{status, body, headers}>
 * responseType: 'text' (default) or 'arraybuffer'.
 */
function request(opts) {
  if (hasXhr()) {
    return xhrRequest(opts);
  }
  return fetchRequest(opts);
}

function xhrRequest(opts) {
  return new Promise(function(resolve, reject) {
    var xhr = new XMLHttpRequest();
    xhr.open(opts.method || 'GET', opts.url, true);
    var headers = opts.headers || {};
    Object.keys(headers).forEach(function(k) { xhr.setRequestHeader(k, headers[k]); });
    if (opts.responseType === 'arraybuffer') {
      xhr.responseType = 'arraybuffer';
    }
    xhr.timeout = opts.timeout || DEFAULT_TIMEOUT;
    xhr.onload = function() {
      var body = opts.responseType === 'arraybuffer' ? xhr.response : xhr.responseText;
      resolve({
        status: xhr.status,
        body: body,
        header: function(name) { return xhr.getResponseHeader(name); }
      });
    };
    xhr.onerror = function() { reject(new HttpError('Network error', 0, 'network')); };
    xhr.ontimeout = function() { reject(new HttpError('Timed out', 0, 'timeout')); };
    xhr.send(opts.body || null);
  });
}

function fetchRequest(opts) {
  /* global fetch, AbortController */
  var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  var timer = ctrl ? setTimeout(function() { ctrl.abort(); }, opts.timeout || DEFAULT_TIMEOUT) : null;
  return fetch(opts.url, {
    method: opts.method || 'GET',
    headers: opts.headers || {},
    body: opts.body,
    signal: ctrl ? ctrl.signal : undefined
  }).then(function(res) {
    var p = opts.responseType === 'arraybuffer' ? res.arrayBuffer() : res.text();
    return p.then(function(body) {
      if (timer) { clearTimeout(timer); }
      return { status: res.status, body: body, header: function(n) { return res.headers.get(n); } };
    });
  }, function(err) {
    if (timer) { clearTimeout(timer); }
    throw new HttpError(String(err && err.message || err), 0,
      err && err.name === 'AbortError' ? 'timeout' : 'network');
  });
}

/** POST JSON, parse JSON reply. */
function postJson(url, payload, headers) {
  var h = { 'Content-Type': 'application/json' };
  Object.keys(headers || {}).forEach(function(k) { h[k] = headers[k]; });
  return request({ method: 'POST', url: url, headers: h, body: JSON.stringify(payload) })
    .then(function(res) {
      if (res.status < 200 || res.status >= 300) {
        throw new HttpError('HTTP ' + res.status, res.status, 'http');
      }
      try {
        return JSON.parse(res.body);
      } catch (e) {
        throw new HttpError('Bad JSON reply', res.status, 'http');
      }
    });
}

/**
 * GET bytes [begin, end) of url with an HTTP Range request, retrying
 * transient failures. Resolves with a Uint8Array.
 */
function getRange(url, begin, end, retries) {
  if (retries === undefined) { retries = 3; }
  var attempt = 0;
  function once() {
    attempt++;
    return request({
      url: url,
      headers: { 'Range': 'bytes=' + begin + '-' + (end - 1) },
      responseType: 'arraybuffer',
      timeout: 45000
    }).then(function(res) {
      if (res.status !== 206 && res.status !== 200) {
        throw new HttpError('HTTP ' + res.status, res.status, 'http');
      }
      var bytes = new Uint8Array(res.body);
      if (res.status === 200) {
        // Server ignored the Range header and sent the whole file.
        bytes = bytes.subarray(begin, end);
      }
      if (bytes.length !== end - begin) {
        throw new HttpError('Short read ' + bytes.length + '/' + (end - begin), res.status, 'network');
      }
      return bytes;
    }).catch(function(err) {
      var permanent = err.kind === 'http' && err.status >= 400 && err.status < 500;
      if (attempt > retries || permanent) {
        throw err;
      }
      return new Promise(function(r) { setTimeout(r, 800 * attempt); }).then(once);
    });
  }
  return once();
}

module.exports = {
  request: request,
  postJson: postJson,
  getRange: getRange,
  HttpError: HttpError
};
