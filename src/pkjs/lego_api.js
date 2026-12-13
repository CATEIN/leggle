/*
 * LEGO building instructions lookup.
 *
 * Uses the same public GraphQL operation as LEGO's own Building Instructions
 * page (https://www.lego.com/service/building-instructions/<set>):
 * `getSetBuildingInstructions`, POSTed to https://www.lego.com/api/graphql.
 * No authentication is needed. For an unknown set the reply has
 * status "Not Found" and an empty booklet list; malformed set numbers (e.g.
 * "42100-1") produce a GraphQL error.
 *
 * Booklet PDFs are served from https://www.lego.com/cdn/product-assets/
 * product.bi.core.pdf/<id>.pdf with HTTP Range support, which pdf_loader.js
 * relies on.
 */
'use strict';

var http = require('./http');
var store = require('./store');

var ENDPOINT = 'https://www.lego.com/api/graphql';
var QUERY = 'query getSetBuildingInstructions($setNumber: String!) { customerService { ' +
  'getBuildingInstructionsForSet(setNumber: $setNumber) { status data { name setNumber year ' +
  'ageRating setImage { src } setPieceCount theme { themeName } buildingInstructions { ' +
  'isAdditionalInfoBooklet sequence { total element } pdf { coverImage { src } pdfUrl fileSize } ' +
  '} } } } }';

var CACHE_MS = 14 * 24 * 3600 * 1000;

function LookupError(code, message) {
  this.name = 'LookupError';
  this.code = code;       // 'not_found' | 'no_instructions' | 'network' | 'bad_reply'
  this.message = message;
}
LookupError.prototype = Object.create(Error.prototype);

function normalizeSetNumber(s) {
  return String(s || '').replace(/[^0-9]/g, '');
}

function pdfId(url) {
  // The file name: .../product.bi.core.pdf/6324103.pdf -> "6324103"
  // (the folder name also ends in ".pdf").
  var m = /\/([^\/?#]+)\.pdf(?:[?#].*)?$/i.exec(url || '');
  return m ? m[1] : String(url);
}

function parse(json, setNumber) {
  var cs = json && json.data && json.data.customerService;
  var r = cs && cs.getBuildingInstructionsForSet;
  if (!r) {
    if (json && json.errors) { throw new LookupError('not_found', 'Set ' + setNumber + ' not found'); }
    throw new LookupError('bad_reply', 'Unexpected reply from LEGO');
  }
  if (r.status !== 'ok' || !r.data || !r.data.setNumber) {
    throw new LookupError('not_found', 'Set ' + setNumber + ' not found');
  }
  var d = r.data;
  var seen = {};
  var booklets = (d.buildingInstructions || []).filter(function(bi) {
    return bi && bi.pdf && bi.pdf.pdfUrl && !bi.isAdditionalInfoBooklet;
  }).map(function(bi) {
    return {
      id: pdfId(bi.pdf.pdfUrl),
      url: bi.pdf.pdfUrl,
      size: parseInt(bi.pdf.fileSize, 10) || 0,
      seq: parseInt(bi.sequence && bi.sequence.element, 10) || 0,
      of: parseInt(bi.sequence && bi.sequence.total, 10) || 0
    };
  }).filter(function(b) {
    // Some sets list the same booklet sequence for several print versions;
    // keep the first of each so navigation does not repeat steps.
    var k = b.seq + '/' + b.of;
    if (seen[k]) { return false; }
    seen[k] = true;
    return true;
  });
  booklets.sort(function(a, b) { return a.seq - b.seq; });
  if (!booklets.length) {
    throw new LookupError('no_instructions', 'No instructions online for ' + setNumber);
  }
  return {
    setNumber: d.setNumber,
    name: d.name,
    year: d.year,
    pieces: parseInt(d.setPieceCount, 10) || 0,
    theme: d.theme && d.theme.themeName ? d.theme.themeName.replace(/[®™]/g, '') : '',
    image: d.setImage && d.setImage.src,
    booklets: booklets,
    fetched: Date.now()
  };
}

/** lookup(setNumber) -> Promise<setInfo>; cached on the phone. */
function lookup(setNumber, opts) {
  var num = normalizeSetNumber(setNumber);
  if (num.length < 3 || num.length > 8) {
    return Promise.reject(new LookupError('not_found', 'Not a set number'));
  }
  var cached = store.getJson('set2:' + num, null);
  if (cached && !(opts && opts.refresh) && Date.now() - cached.fetched < CACHE_MS) {
    return Promise.resolve(cached);
  }
  return http.postJson(ENDPOINT, {
    operationName: 'getSetBuildingInstructions',
    variables: { setNumber: num },
    query: QUERY
  }, { 'x-locale': 'en-US' }).then(function(json) {
    var info = parse(json, num);
    store.setJson('set2:' + num, info);
    return info;
  }, function(err) {
    if (cached) { return cached; } // offline: use stale data
    throw new LookupError('network', err.kind === 'timeout' ? 'LEGO timed out' : 'No connection');
  });
}

module.exports = {
  lookup: lookup,
  normalizeSetNumber: normalizeSetNumber,
  LookupError: LookupError,
  _parse: parse
};
