/*
 * Phone-side persistence on top of localStorage (PebbleKit JS provides it on
 * phones and in the emulator). Falls back to memory when unavailable (Node).
 *
 * - JSON records (set info, booklet step indexes, progress) are kept forever;
 *   they are small and save the most work.
 * - Rendered step images go in an LRU cache with a byte budget, because
 *   localStorage is typically limited to ~5 MB per app.
 */
'use strict';

var PREFIX = 'lg:';
var IMG_BUDGET = 1500000; // characters of base64 image data kept

var mem = {};
var ls = (function() {
  try {
    if (typeof localStorage !== 'undefined' && localStorage) { return localStorage; }
  } catch (e) { /* ignore */ }
  return null;
})();

function rawGet(k) {
  if (ls) { return ls.getItem(PREFIX + k); }
  return Object.prototype.hasOwnProperty.call(mem, k) ? mem[k] : null;
}

function rawSet(k, v) {
  if (!ls) { mem[k] = v; return true; }
  try {
    ls.setItem(PREFIX + k, v);
    return true;
  } catch (e) {
    return false; // quota
  }
}

function rawDel(k) {
  if (ls) { ls.removeItem(PREFIX + k); } else { delete mem[k]; }
}

function getJson(k, dflt) {
  var v = rawGet(k);
  if (v === null || v === undefined) { return dflt; }
  try { return JSON.parse(v); } catch (e) { return dflt; }
}

function setJson(k, v) {
  var s = JSON.stringify(v);
  if (!rawSet(k, s)) {
    evictImages(s.length * 2);
    rawSet(k, s);
  }
}

/* --------------------------------------------------------- image LRU cache */

function lru() { return getJson('lru', []); } // [[key, size], ...] oldest first

function evictImages(need) {
  var list = lru();
  var total = list.reduce(function(a, e) { return a + e[1]; }, 0);
  while (list.length && (total + need > IMG_BUDGET || need < 0)) {
    var e = list.shift();
    rawDel('img:' + e[0]);
    total -= e[1];
    if (need < 0) { break; }
  }
  rawSet('lru', JSON.stringify(list));
}

function b64(bytes) {
  var s = '';
  for (var i = 0; i < bytes.length; i += 0x2000) {
    s += String.fromCharCode.apply(null, Array.prototype.slice.call(bytes, i, i + 0x2000));
  }
  return typeof btoa === 'function' ? btoa(s) : Buffer.from(s, 'binary').toString('base64');
}

function unb64(str) {
  var s = typeof atob === 'function' ? atob(str) : Buffer.from(str, 'base64').toString('binary');
  var out = new Uint8Array(s.length);
  for (var i = 0; i < s.length; i++) { out[i] = s.charCodeAt(i); }
  return out;
}

/** Stores an encoded image (from image/encode.js). */
function putImage(key, enc, meta) {
  var rec = JSON.stringify({
    fmt: enc.fmt, w: enc.w, h: enc.h, stride: enc.stride, palette: enc.palette,
    packed: b64(enc.packed), meta: meta || null
  });
  var list = lru().filter(function(e) { return e[0] !== key; });
  var total = list.reduce(function(a, e) { return a + e[1]; }, 0);
  while (list.length && total + rec.length > IMG_BUDGET) {
    var old = list.shift();
    rawDel('img:' + old[0]);
    total -= old[1];
  }
  if (!rawSet('img:' + key, rec)) {
    // Quota hit even within budget: drop half the cache and retry once.
    var drop = list.splice(0, Math.ceil(list.length / 2));
    drop.forEach(function(e) { rawDel('img:' + e[0]); });
    if (!rawSet('img:' + key, rec)) { rawSet('lru', JSON.stringify(list)); return; }
  }
  list.push([key, rec.length]);
  rawSet('lru', JSON.stringify(list));
}

function getImage(key) {
  var rec = getJson('img:' + key, null);
  if (!rec) { return null; }
  rec.packed = unb64(rec.packed);
  // refresh LRU position
  var list = lru();
  var idx = -1;
  for (var i = 0; i < list.length; i++) { if (list[i][0] === key) { idx = i; break; } }
  if (idx >= 0) { list.push(list.splice(idx, 1)[0]); rawSet('lru', JSON.stringify(list)); }
  return rec;
}

module.exports = {
  getJson: getJson,
  setJson: setJson,
  putImage: putImage,
  getImage: getImage,
  remove: rawDel
};
