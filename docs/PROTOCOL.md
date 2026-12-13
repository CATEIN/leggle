# AppMessage protocol

Keys are the `messageKeys` in `package.json`. Numbers are defined in
`src/c/protocol.h` and `src/pkjs/index.js`, which must agree.

Every message has a `CMD`.

## Watch → phone

| CMD | Keys | Meaning |
|---|---|---|
| 1 HELLO | INBOX, W, H, COLOR, ROUND | Sent after READY: inbox size actually opened, screen |
| 2 LOOKUP | SET (digits) or TEXT (dictation) | Look a set up |
| 3 NAV | SET, LOC, DIR, BOOKLET, PURPOSE, [MAXB] | DIR 0: the step at LOC. ±1: step after/before LOC. LOC −1 + DIR 0: first step of BOOKLET |
| 4 GOTO | SET, STEP | Step by its printed number |
| 5 CANCEL | | Drop queued prefetches |

PURPOSE: 0 show, 1 prefetch, 2 zoom (`MAXB` = largest image the watch can allocate), 3 lookup.

## Phone → watch

| CMD | Keys | Meaning |
|---|---|---|
| 10 READY | | PebbleKit JS has started |
| 11 SET_INFO | SET, NAME, YEAR, PIECES, COUNT, LOC, LABEL | Lookup result, booklet count, saved progress (LOC −1 if none) |
| 12 STATUS | TEXT, PURPOSE | Progress text ("Finding steps on page 14"), at most every 400 ms |
| 13 IMG_BEGIN | XFER, LOC, FROM, DIR, PURPOSE, LABEL, STEP, PAGE, PAGES, BOOKLET, W, H, FMT, TOTAL, [PALETTE] | Start of an image |
| 14 IMG_DATA | XFER, OFFSET, DATA | Chunk of PackBits bytes |
| 15 ERROR | ERR, TEXT, PURPOSE, DIR | Request failed |

ERR: 1 not found, 2 no instructions, 3 network, 4 end of set, 5 start of set,
6 render failure, 7 other, 10 cancelled (a prefetch the phone dropped). The
watch adds 8 (transfer timeout) and 9 (no memory).

## Images

- `FMT 1`: `GBitmapFormat1Bit`, rows of `ceil(W/8)` bytes, LSB = leftmost
  pixel, 1 = white.
- `FMT 2`: `GBitmapFormat4BitPalette`, rows of `ceil(W/2)` bytes, high nibble =
  leftmost pixel. `PALETTE` is 16 `GColor8` bytes (`0b11rrggbb`).
- The pixel data is PackBits-compressed. `TOTAL` is the compressed length.
  Chunks are `INBOX − 64` bytes (200–8000). `OFFSET` must be contiguous:
  a chunk at the wrong offset aborts the transfer.
- `FROM`/`DIR` echo the request so the watch can record the link
  "FROM + DIR → LOC" in its cache.
- `LABEL` is what the watch shows ("Step 12", or "Page 40 1/2" for booklets
  without step numbers).

## Flow control and failures

- The phone sends one message at a time and waits for the ACK. A NACK is
  retried up to 4 times with backoff.
- A SHOW or ZOOM request drops queued prefetches on the phone and aborts a
  prefetch transfer in progress. For each dropped prefetch the phone sends
  ERROR 10 (cancelled) with PURPOSE 1, so the watch never waits for a step
  that will not come. If the user was waiting on that prefetch, the watch asks
  for the step again as a SHOW request.
- An IMG_BEGIN that replaces an unfinished transfer reports the old one as
  failed (cancelled for a prefetch) on the watch.
- The watch times out a transfer after 20 s without data and shows a retry
  card. The watch also retries its own requests up to 3 times.
- While the viewer waits for a step, any message from the phone (status,
  image data) restarts a 30 s watchdog. If it fires, the watch sends the
  request again, up to 3 times, then shows "Phone not responding".
- If the phone app restarts, it sends READY again. The watch replies with HELLO
  and repeats the request it was waiting for.
