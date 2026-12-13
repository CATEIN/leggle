/*
 * Extracts a LEGO set number from dictated text.
 *
 * Dictation may return digits ("42100", "42,100", "4 2 1 0 0") or words
 * ("four two one zero zero", "forty two one hundred",
 * "forty-two thousand one hundred"). Groups of spoken numbers are joined in
 * order, so "forty two one hundred" -> "42" + "100" -> "42100", while
 * "forty two thousand one hundred" is one number, 42100.
 */
'use strict';

var UNITS = {
  zero: 0, oh: 0, o: 0, nought: 0, one: 1, two: 2, to: 2, too: 2, three: 3, four: 4, for: 4,
  five: 5, six: 6, seven: 7, eight: 8, ate: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
  thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19
};
var TENS = { twenty: 20, thirty: 30, forty: 40, fourty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };

function parse(text) {
  var s = String(text || '').toLowerCase();
  // "42,100" / "42.100" / "4 2 1 0 0" -> digits
  s = s.replace(/(\d)[,.\s](?=\d)/g, '$1');
  var tokens = s.replace(/-/g, ' ').split(/[^a-z0-9]+/).filter(Boolean);
  var out = '';
  var group = null;   // value of the spoken number being built
  var sub = 0;        // part below the current "thousand"
  function flush() {
    if (group !== null) { out += String(group + sub); }
    group = null; sub = 0;
  }
  for (var i = 0; i < tokens.length; i++) {
    var t = tokens[i];
    if (/^\d+$/.test(t)) { flush(); out += t; continue; }
    if (UNITS.hasOwnProperty(t)) {
      var u = UNITS[t];
      // after a tens word ("forty two") a unit completes it; otherwise a new group starts
      if (group !== null && sub % 10 === 0 && sub % 100 >= 20 && u < 10) { sub += u; continue; }
      if (group !== null && sub === 0 && group % 1000 === 0 && group > 0) { sub = u; continue; }
      flush(); group = 0; sub = u; continue;
    }
    if (TENS.hasOwnProperty(t)) {
      if (group !== null && (sub === 0 || sub % 100 === 0) && (group > 0 || sub > 0) && sub < 1000) {
        sub += TENS[t]; continue;
      }
      flush(); group = 0; sub = TENS[t]; continue;
    }
    if (t === 'hundred' && group !== null) { sub = (sub || 1) * 100; continue; }
    if (t === 'thousand' && group !== null) { group = (group + (sub || 1)) * 1000; sub = 0; continue; }
    if (t === 'and') { continue; }
    flush(); // other words ("set", "number", "lego") end a group
  }
  flush();
  var m = /\d{3,8}/.exec(out);
  return m ? m[0] : null;
}

module.exports = { parse: parse };
