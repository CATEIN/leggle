/*
 * Leggle phone side (PebbleKit JS).
 *
 * Receives requests from the watch, looks sets up on LEGO's site, opens the
 * instruction PDFs with HTTP range requests, finds and renders single steps
 * and sends them to the watch in chunks. See docs/ARCHITECTURE.md.
 *
 * Message numbers must match src/c/protocol.h.
 */
'use strict';

var api = require('./lego_api');
var nav = require('./steps/navigator');
var store = require('./store');
var numparse = require('./numparse');

var CMD = {
  HELLO: 1, LOOKUP: 2, NAV: 3, GOTO: 4, CANCEL: 5,
  READY: 10, SET_INFO: 11, STATUS: 12, IMG_BEGIN: 13, IMG_DATA: 14, ERROR: 15
};
var ERR = {
  NOT_FOUND: 1, NO_INSTRUCTIONS: 2, NETWORK: 3, END: 4, START: 5, RENDER: 6, OTHER: 7, CANCELLED: 10
};
var PURPOSE = { SHOW: 0, PREFETCH: 1, ZOOM: 2, LOOKUP: 3 };
var LOC_NONE = -1;

var DEBUG = false;  // log every incoming AppMessage
var profile = { w: 144, h: 168, color: false, round: false };
var chunkSize = 1000;

/* ------------------------------------------------------------- AppMessage */

var outbox = [];
var sending = false;

/** Queues a message; resolves when the watch acknowledges it. */
function send(msg) {
  return new Promise(function(resolve, reject) {
    outbox.push({ msg: msg, resolve: resolve, reject: reject, tries: 0 });
    pump();
  });
}

function pump() {
  if (sending || !outbox.length) { return; }
  var item = outbox[0];
  if (item.cancelled) {
    outbox.shift();
    item.reject(new Error('cancelled'));
    pump();
    return;
  }
  sending = true;
  Pebble.sendAppMessage(item.msg, function() {
    sending = false;
    outbox.shift();
    item.resolve();
    pump();
  }, function() {
    sending = false;
    item.tries++;
    if (item.tries > 4) {
      outbox.shift();
      item.reject(new Error('Watch did not acknowledge'));
      pump();
    } else {
      setTimeout(pump, 200 * item.tries);
    }
  });
}

var lastStatus = 0;
function status(text, purpose) {
  // Progress text only: drop it when the link is busy or it would be too chatty.
  var now = Date.now();
  if (now - lastStatus < 400 || outbox.length > 1) { return; }
  lastStatus = now;
  send({ CMD: CMD.STATUS, TEXT: String(text).slice(0, 46), PURPOSE: purpose }).catch(function() {});
}

function sendError(err, purpose, dir) {
  var code = ERR.OTHER;
  var text = (err && err.message) || 'Something went wrong';
  var c = err && err.code;
  if (c === 'end') { code = ERR.END; } else if (c === 'start') { code = ERR.START; } else if (c === 'not_found' || c === 'too_far') {
    code = ERR.NOT_FOUND;
  } else if (c === 'no_instructions') { code = ERR.NO_INSTRUCTIONS; } else if (c === 'network' || (err && err.name === 'HttpError')) {
    code = ERR.NETWORK;
    text = err.kind === 'timeout' ? 'LEGO download timed out' : 'Download failed - check phone connection';
  } else if (c === 'bad_reply') { code = ERR.NETWORK; } else {
    code = ERR.RENDER;
    text = 'Could not read this page';
  }
  console.log('Leggle error: ' + (err && (err.stack || err.message)));
  return send({ CMD: CMD.ERROR, ERR: code, TEXT: text.slice(0, 60), PURPOSE: purpose, DIR: dir || 0 })
    .catch(function() {});
}

/* -------------------------------------------------------------- transfers */

var xferId = 0;
var currentXfer = null;

/** Sends an encoded step image: a header, then PackBits data in chunks. */
function sendImage(enc, meta) {
  var xfer = { id: (++xferId) & 0x7fffffff, purpose: meta.purpose, aborted: false };
  currentXfer = xfer;
  var header = {
    CMD: CMD.IMG_BEGIN, XFER: xfer.id, LOC: meta.loc, FROM: meta.from, DIR: meta.dir,
    PURPOSE: meta.purpose, LABEL: meta.label.slice(0, 19), STEP: meta.step, PAGE: meta.page,
    PAGES: meta.pages, BOOKLET: meta.booklet, W: enc.w, H: enc.h, FMT: enc.fmt, TOTAL: enc.packed.length
  };
  if (enc.palette) { header.PALETTE = enc.palette.slice(0, 16); }
  var data = enc.packed;
  var offset = 0;
  function nextChunk() {
    if (xfer.aborted) { throw new Error('aborted'); }
    if (offset >= data.length) { return null; }
    var end = Math.min(data.length, offset + chunkSize);
    var part = Array.prototype.slice.call(data, offset, end);
    var msg = { CMD: CMD.IMG_DATA, XFER: xfer.id, OFFSET: offset, DATA: part };
    offset = end;
    return send(msg).then(nextChunk);
  }
  return send(header).then(nextChunk).then(function() {
    if (currentXfer === xfer) { currentXfer = null; }
  });
}

/* --------------------------------------------------------------- sessions */

var session = null; // one set open at a time

function openSet(setNumber) {
  var num = api.normalizeSetNumber(setNumber);
  if (session && session.info.setNumber === num) { return Promise.resolve(session); }
  return api.lookup(num).then(function(info) {
    if (session) { session.close(); }
    session = new nav.SetSession(info, { status: function(t) { status(t, activePurpose); } });
    return session;
  });
}

function progressKey(set) { return 'progress:' + set; }

/* ------------------------------------------------------------------- jobs */

var jobs = [];
var running = null;
var activePurpose = PURPOSE.SHOW;

/** Tells the watch a prefetch will not come, so it never waits on it. */
function sendCancelled(job) {
  return send({ CMD: CMD.ERROR, ERR: ERR.CANCELLED, TEXT: '', PURPOSE: PURPOSE.PREFETCH, DIR: job.dir || 0 })
    .catch(function() {});
}

function dropPrefetches() {
  jobs = jobs.filter(function(j) {
    if (j.purpose !== PURPOSE.PREFETCH) { return true; }
    sendCancelled(j);
    return false;
  });
}

function enqueue(job) {
  if (job.purpose !== PURPOSE.PREFETCH) {
    // The user is waiting: drop queued prefetches and stop sending one.
    dropPrefetches();
    if (currentXfer && currentXfer.purpose === PURPOSE.PREFETCH) { currentXfer.aborted = true; }
    jobs.unshift(job);
  } else {
    jobs.push(job);
  }
  runNext();
}

function runNext() {
  if (running || !jobs.length) { return; }
  running = jobs.shift();
  activePurpose = running.purpose;
  var job = running;
  Promise.resolve().then(function() { return job.run(); }).catch(function(err) {
    if (err && err.message === 'aborted') { return sendCancelled(job); }
    return sendError(err, job.purpose, job.dir);
  }).then(function() {
    running = null;
    runNext();
  });
}

function zoomProfile(maxBytes) {
  var z = { w: profile.w * 2, h: profile.h * 2, color: profile.color, round: profile.round };
  var bytes = z.w * z.h / (profile.color ? 2 : 8);
  if (maxBytes && bytes > maxBytes) {
    var f = Math.sqrt(maxBytes / bytes);
    z.w = Math.floor(z.w * f);
    z.h = Math.floor(z.h * f);
  }
  return z;
}

function navJob(msg) {
  var purpose = msg.PURPOSE || 0;
  var dir = msg.DIR || 0;
  var from = msg.LOC === undefined ? LOC_NONE : msg.LOC;
  return {
    purpose: purpose,
    dir: dir,
    run: function() {
      return openSet(msg.SET).then(function(sess) {
        var target;
        if (msg.CMD === CMD.GOTO) {
          target = sess.gotoStep(msg.STEP);
        } else if (from === LOC_NONE || from < 0) {
          target = sess.first(msg.BOOKLET || 0);
        } else if (dir === 0) {
          target = Promise.resolve(nav.unpack(from));
        } else {
          target = dir > 0 ? sess.next(nav.unpack(from)) : sess.prev(nav.unpack(from));
        }
        return target.then(function(loc) {
          return sess.describe(loc);
        }).then(function(d) {
          var prof = purpose === PURPOSE.ZOOM ? zoomProfile(msg.MAXB) : profile;
          return sess.booklet(d.loc.b).renderStep(d.loc.p, d.loc.i, prof).then(function(enc) {
            var packed = nav.pack(d.loc);
            if (purpose === PURPOSE.SHOW) {
              store.setJson(progressKey(sess.info.setNumber), { loc: packed, label: d.label });
            }
            return sendImage(enc, {
              loc: packed,
              from: msg.CMD === CMD.GOTO ? LOC_NONE : from,
              dir: msg.CMD === CMD.GOTO ? 0 : dir,
              purpose: purpose,
              label: d.label,
              step: d.step.num === null || d.step.num === undefined ? -1 : d.step.num,
              page: d.loc.p,
              pages: d.pages,
              booklet: d.loc.b
            });
          });
        });
      });
    }
  };
}

function lookupJob(msg) {
  return {
    purpose: PURPOSE.LOOKUP,
    run: function() {
      var num = msg.SET || (msg.TEXT ? numparse.parse(msg.TEXT) : null);
      if (!num) {
        var e = new Error('Didn\'t catch a set number' + (msg.TEXT ? ' in "' + msg.TEXT.slice(0, 20) + '"' : ''));
        e.code = 'not_found';
        throw e;
      }
      status('Asking LEGO about ' + num, PURPOSE.LOOKUP);
      return api.lookup(num).then(function(info) {
        var prog = store.getJson(progressKey(info.setNumber), null);
        return send({
          CMD: CMD.SET_INFO,
          SET: info.setNumber,
          NAME: info.name.slice(0, 39),
          YEAR: String(info.year || ''),
          PIECES: info.pieces,
          COUNT: info.booklets.length,
          LOC: prog ? prog.loc : LOC_NONE,
          LABEL: prog ? prog.label : ''
        });
      });
    }
  };
}

/* ----------------------------------------------------------------- events */

function handle(msg) {
  switch (msg.CMD) {
    case CMD.HELLO:
      profile = { w: msg.W || 144, h: msg.H || 168, color: !!msg.COLOR, round: !!msg.ROUND };
      // Room for the other keys of an IMG_DATA message (~40 bytes).
      chunkSize = Math.max(200, Math.min(8000, (msg.INBOX || 1024) - 64));
      console.log('Leggle: watch ' + JSON.stringify(profile) + ', chunks of ' + chunkSize + ' B');
      break;
    case CMD.LOOKUP:
      enqueue(lookupJob(msg));
      break;
    case CMD.NAV:
    case CMD.GOTO:
      enqueue(navJob(msg));
      break;
    case CMD.CANCEL:
      dropPrefetches();
      break;
  }
}

Pebble.addEventListener('ready', function() {
  send({ CMD: CMD.READY }).catch(function() {});
});

Pebble.addEventListener('appmessage', function(e) {
  if (DEBUG) { console.log('Leggle <- ' + JSON.stringify(e.payload)); }
  handle(e.payload || {});
});
