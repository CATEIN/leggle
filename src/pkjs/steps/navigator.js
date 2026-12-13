/*
 * Moves through the steps of a whole set, across pages and booklets.
 *
 * A location is {b, p, i}: booklet index (0-based), page (1-based) and the
 * step's index on that page. On the wire it is packed into one integer
 * (see pack/unpack) so the watch can cache and link steps without knowing
 * anything about PDFs.
 */
'use strict';

var Booklet = require('./booklet').Booklet;

var SCAN_LIMIT = 60; // pages scanned for one next/prev before giving up

function pack(loc) {
  return ((loc.b & 0xF) << 20) | ((loc.p & 0xFFF) << 8) | (loc.i & 0xFF);
}
function unpack(v) {
  return { b: (v >> 20) & 0xF, p: (v >> 8) & 0xFFF, i: v & 0xFF };
}

function NavError(code, message) {
  this.name = 'NavError';
  this.code = code;  // 'end' | 'start' | 'not_found' | 'too_far'
  this.message = message;
}
NavError.prototype = Object.create(Error.prototype);

/** setInfo from lego_api.lookup(); opts passed to each Booklet. */
function SetSession(setInfo, opts) {
  this.info = setInfo;
  this.opts = opts || {};
  this.booklets = setInfo.booklets.map(function(bi) {
    return new Booklet(setInfo.setNumber, bi, opts);
  });
}

SetSession.prototype.close = function() {
  this.booklets.forEach(function(b) { b.close(); });
};

SetSession.prototype.booklet = function(b) {
  var bk = this.booklets[b];
  if (!bk) { throw new NavError('not_found', 'No booklet ' + (b + 1)); }
  return bk;
};

/** Resolves a location into {loc, step, label, booklet} after validating it. */
SetSession.prototype.describe = function(loc) {
  var bk = this.booklet(loc.b);
  return bk.pageSteps(loc.p).then(function(steps) {
    var step = steps[loc.i];
    if (!step) { throw new NavError('not_found', 'Step not found'); }
    var label = step.num !== null && step.num !== undefined ? 'Step ' + step.num :
      'Page ' + loc.p + (steps.length > 1 ? ' ' + (loc.i + 1) + '/' + steps.length : '');
    return { loc: loc, step: step, label: label, pages: bk.numPages() };
  });
};

/** First step at or after page p (dir = +1) or at or before it (dir = -1). */
SetSession.prototype._scan = function(b, p, dir, budget) {
  var self = this;
  var bk = this.booklet(b);
  return bk.open().then(function() {
    var n = bk.numPages();
    function at(page, left) {
      if (page < 1 || page > n) {
        // Continue into the neighbouring booklet.
        var nb = b + dir;
        if (nb < 0) { throw new NavError('start', 'This is the first step'); }
        if (nb >= self.booklets.length) { throw new NavError('end', 'This is the last step'); }
        return self.booklets[nb].open().then(function(nbk) {
          return self._scan(nb, dir > 0 ? 1 : nbk.numPages(), dir, left);
        });
      }
      if (left <= 0) { throw new NavError('too_far', 'No steps nearby'); }
      if (self.opts.status) { self.opts.status('Searching page ' + page + '/' + n); }
      return bk.pageSteps(page).then(function(steps) {
        if (steps.length) {
          return { b: b, p: page, i: dir > 0 ? 0 : steps.length - 1 };
        }
        return at(page + dir, left - 1);
      });
    }
    return at(p, budget === undefined ? SCAN_LIMIT : budget);
  });
};

/** Step number at a location (null for booklets without step text). */
SetSession.prototype._num = function(loc) {
  return this.booklet(loc.b).pageSteps(loc.p).then(function(steps) {
    var s = steps[loc.i];
    return s && s.num !== undefined ? s.num : null;
  });
};

/**
 * Step numbers run consecutively. If moving from step `from` (number n0)
 * landed on number n1 with a gap, look for the missing steps on pages that
 * were skipped as heavy between the two, loading them fully.
 */
SetSession.prototype._fillGap = function(from, to, n0, dir) {
  var self = this;
  if (n0 === null || n0 === undefined) { return Promise.resolve(to); }
  return this._num(to).then(function(n1) {
    if (n1 === null || (dir > 0 ? n1 <= n0 + 1 : n1 >= n0 - 1)) { return to; }
    var bk = self.booklet(from.b);
    var cands = [];
    var end = to.b === from.b ? to.p : (dir > 0 ? bk.numPages() + 1 : 0);
    for (var p = from.p + dir; dir > 0 ? p < end : p > end; p += dir) {
      if (bk.isHeavy(p)) { cands.push(p); }
    }
    function tryNext() {
      if (!cands.length) { return to; }
      var p = cands.shift();
      if (self.opts.status) { self.opts.status('Checking page ' + p); }
      return bk.pageSteps(p, true).then(function(steps) {
        if (steps.length) { return { b: from.b, p: p, i: dir > 0 ? 0 : steps.length - 1 }; }
        return tryNext();
      });
    }
    return tryNext();
  });
};

SetSession.prototype.first = function(b) {
  var self = this;
  b = b || 0;
  return this._scan(b, 1, 1).then(function(loc) {
    // Booklet 1 starts at step 1: look for it on skipped pages if needed.
    return b === 0 ? self._fillGap({ b: 0, p: 0, i: 0 }, loc, 0, 1) : loc;
  });
};

SetSession.prototype.next = function(loc) {
  var self = this;
  return this.booklet(loc.b).pageSteps(loc.p).then(function(steps) {
    if (loc.i + 1 < steps.length) { return { b: loc.b, p: loc.p, i: loc.i + 1 }; }
    var n0 = steps[loc.i] ? steps[loc.i].num : null;
    return self._scan(loc.b, loc.p + 1, 1).then(function(to) {
      return self._fillGap(loc, to, n0, 1);
    });
  });
};

SetSession.prototype.prev = function(loc) {
  var self = this;
  if (loc.i > 0) { return Promise.resolve({ b: loc.b, p: loc.p, i: loc.i - 1 }); }
  return this._num(loc).then(function(n0) {
    return self._scan(loc.b, loc.p - 1, -1).then(function(to) {
      return self._fillGap(loc, to, n0, -1);
    });
  });
};

/**
 * Finds step number `num` by binary search over pages (step numbers increase
 * through a booklet), reading only the text layer of the pages it probes.
 */
SetSession.prototype.gotoStep = function(num) {
  var self = this;
  var b = 0;
  function tryBooklet() {
    if (b >= self.booklets.length) { throw new NavError('not_found', 'No step ' + num); }
    var bk = self.booklets[b];
    return bk.open().then(function() {
      if (!bk.hasStepText()) { b++; return tryBooklet(); }
      return searchBooklet(bk, num).then(function(page) {
        if (page === null) { b++; return tryBooklet(); }
        return bk.pageSteps(page).then(function(steps) {
          var i = 0;
          for (var k = 0; k < steps.length; k++) { if (steps[k].num !== null && steps[k].num <= num) { i = k; } }
          return { b: b, p: page, i: i };
        });
      });
    });
  }
  return tryBooklet();
};

/** Page of booklet bk containing step num, the page where it would be, or null if outside. */
function searchBooklet(bk, num) {
  var n = bk.numPages();
  // nearest page with step numbers at or after p (max 8 probes)
  function probe(p, limit) {
    if (p > n || limit <= 0) { return Promise.resolve(null); }
    return bk.pageNumbers(p).then(function(nums) {
      return nums.length ? { p: p, lo: nums[0], hi: nums[nums.length - 1] } : probe(p + 1, limit - 1);
    });
  }
  var lo = 1, hi = n, best = null;
  function loop() {
    if (lo > hi) { return Promise.resolve(best); }
    var mid = (lo + hi) >> 1;
    return probe(mid, 8).then(function(r) {
      if (!r) { hi = mid - 1; return loop(); }
      if (num >= r.lo && num <= r.hi) { return r.p; }
      if (num < r.lo) { best = r.p; hi = mid - 1; } else { lo = r.p + 1; }
      return loop();
    });
  }
  return loop().then(function(page) {
    if (page === null || page === undefined) { return null; }
    return bk.pageNumbers(page).then(function(nums) {
      // A page whose numbers are all greater than num only counts if num
      // falls in this booklet, i.e. the booklet's first step is <= num.
      if (nums.length && nums[0] > num) {
        return probe(1, 40).then(function(first) {
          return first && first.lo <= num ? page : null;
        });
      }
      return page;
    });
  });
}

module.exports = {
  SetSession: SetSession,
  NavError: NavError,
  pack: pack,
  unpack: unpack
};
