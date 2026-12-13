/*
 * A tiny stroke font for the text that matters in LEGO instructions: step
 * numbers, part counts ("2x"), axle lengths and the "1:1" ruler.
 *
 * Used only by the canvas-free renderer (raster.js), which cannot rasterise
 * PDF fonts. Glyphs are polylines on a 4 x 7 grid (y down, baseline at 7).
 */
'use strict';

var GLYPHS = {
  '0': [[[0, 1], [1, 0], [3, 0], [4, 1], [4, 6], [3, 7], [1, 7], [0, 6], [0, 1]]],
  '1': [[[0.8, 1.4], [2.2, 0], [2.2, 7]]],
  '2': [[[0, 1], [1, 0], [3, 0], [4, 1], [4, 2.4], [0, 7], [4, 7]]],
  '3': [[[0, 0], [4, 0], [1.8, 2.8], [3, 2.8], [4, 3.8], [4, 6], [3, 7], [1, 7], [0, 6]]],
  '4': [[[3, 7], [3, 0], [0, 4.8], [4, 4.8]]],
  '5': [[[4, 0], [0.3, 0], [0, 3.2], [3, 3], [4, 4], [4, 6], [3, 7], [0.3, 7]]],
  '6': [[[3.4, 0], [1.2, 0], [0, 1.4], [0, 6], [1, 7], [3, 7], [4, 6], [4, 4], [3, 3], [1, 3], [0, 4]]],
  '7': [[[0, 0], [4, 0], [1.4, 7]]],
  '8': [[[1, 3.2], [0, 2.2], [0, 1], [1, 0], [3, 0], [4, 1], [4, 2.2], [3, 3.2], [1, 3.2],
         [0, 4.2], [0, 6], [1, 7], [3, 7], [4, 6], [4, 4.2], [3, 3.2]]],
  '9': [[[4, 3], [3, 4], [1, 4], [0, 3], [0, 1], [1, 0], [3, 0], [4, 1], [4, 5.6], [2.8, 7], [0.6, 7]]],
  'x': [[[0.4, 3], [3.6, 7]], [[3.6, 3], [0.4, 7]]],
  ':': [[[2, 2.2], [2, 2.9]], [[2, 6.1], [2, 6.8]]],
  '.': [[[2, 6.3], [2, 6.9]]],
  '-': [[[0.6, 4], [3.4, 4]]],
  '/': [[[3.6, 0], [0.4, 7]]]
};

/**
 * Returns polylines (arrays of [x, y] in text space units of 1 = font size,
 * y up from the baseline, like PDF text space) and the stroke width.
 */
function layout(str) {
  var lines = [];
  var pen = 0;
  var cap = 0.72;          // cap height as a fraction of the font size
  var unit = cap / 7;      // one grid unit
  var advance = 4 * unit + 0.14;
  for (var i = 0; i < str.length; i++) {
    var g = GLYPHS[str.charAt(i).toLowerCase()];
    if (g) {
      for (var j = 0; j < g.length; j++) {
        lines.push(g[j].map(function(p) { return [pen + p[0] * unit, (7 - p[1]) * unit]; }));
      }
    }
    pen += advance;
  }
  return { lines: lines, width: pen, stroke: 0.12 };
}

module.exports = { layout: layout, GLYPHS: GLYPHS };
