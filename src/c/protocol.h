#pragma once
// Message protocol shared with src/pkjs/index.js (keep the numbers in sync).
//
// Watch -> phone
//   CMD_HELLO   INBOX, W, H, COLOR, ROUND        sent when the phone says READY
//   CMD_LOOKUP  SET (digits) or TEXT (dictation)
//   CMD_NAV     SET, LOC, DIR, BOOKLET, PURPOSE, ZOOM, MAXB
//               LOC = LOC_NONE with DIR 0: first step of BOOKLET
//               DIR 0: the step at LOC; +1/-1: the step after/before LOC
//   CMD_GOTO    SET, STEP                        step by its printed number
//   CMD_CANCEL                                   drop queued prefetches
//
// Phone -> watch
//   CMD_READY
//   CMD_SET_INFO SET, NAME, YEAR, PIECES, COUNT (booklets), LOC (saved progress or LOC_NONE),
//                LABEL (of saved progress)
//   CMD_STATUS   TEXT, PURPOSE                   progress text while working
//   CMD_IMG_BEGIN XFER, LOC, FROM, DIR, PURPOSE, LABEL, STEP, PAGE, PAGES, BOOKLET,
//                 W, H, FMT, TOTAL, [PALETTE]    then TOTAL bytes of PackBits data in:
//   CMD_IMG_DATA  XFER, OFFSET, DATA
//   CMD_ERROR     ERR, TEXT, PURPOSE, DIR

enum {
  CMD_HELLO = 1,
  CMD_LOOKUP = 2,
  CMD_NAV = 3,
  CMD_GOTO = 4,
  CMD_CANCEL = 5,

  CMD_READY = 10,
  CMD_SET_INFO = 11,
  CMD_STATUS = 12,
  CMD_IMG_BEGIN = 13,
  CMD_IMG_DATA = 14,
  CMD_ERROR = 15,
};

enum {
  ERR_NOT_FOUND = 1,       // unknown set
  ERR_NO_INSTRUCTIONS = 2, // set has no instructions online
  ERR_NETWORK = 3,         // download failed / offline
  ERR_END = 4,             // no step after this one
  ERR_START = 5,           // no step before this one
  ERR_RENDER = 6,          // PDF could not be processed
  ERR_OTHER = 7,
  ERR_TIMEOUT = 8,         // (watch side) transfer stalled
  ERR_MEMORY = 9,          // (watch side) no room for the image
  ERR_CANCELLED = 10,      // phone dropped a prefetch to serve a user request
};

enum {
  PURPOSE_SHOW = 0,
  PURPOSE_PREFETCH = 1,
  PURPOSE_ZOOM = 2,
  PURPOSE_LOOKUP = 3,
};

enum {
  FMT_1BIT = 1,  // GBitmapFormat1Bit rows, LSB = leftmost pixel, 1 = white
  FMT_4BIT = 2,  // GBitmapFormat4BitPalette rows, high nibble = leftmost pixel
};

#define LOC_NONE (-1)
