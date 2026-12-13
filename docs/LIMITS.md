# Known limits, risks and next steps

## Tested

- **Node** (`tools/harness.js`) against live lego.com:
  - 42100 (Technic, 2019): 1-, 2- and 4-step layouts, sub-assembly panels,
    two-column pages, "1:1" rulers;
  - 10497 (Galaxy Explorer, 2022): three-column pages, decorative scenery
    backdrop, bag-start pages, gradient step numbers drawn through text clips;
  - the rendering matches PDF.js's canvas output.
- **Emulators** (pebble-tool 5.2 / SDK 4.44, pypkjs):
  - flint, emery, gabbro and chalk;
  - full flow: number entry, live lookup, booklet 1 and 2, next/prev, zoom
    and pan, go to step 120, round layouts.
  - First step about 4 s after opening a booklet. Go-to-step 120 about 2 s.

## Not yet verified

- **Real phones.** The Pebble app's PebbleKit JS engine on iOS and Android
  was not tested. Risks:
  - Memory: PDF.js's `ChunkedStream` allocates one `Uint8Array` of the
    whole file length (~150 MB for 42100), though only fetched chunks are
    written. On most engines untouched pages cost no real memory, but a
    strict engine could refuse the allocation. The fix would be a patch giving
    `ChunkedStream` sparse chunk storage.
  - Speed: the rasterizer is plain JS. It takes 15–40 ms per step in Node,
    and analysing a page about 100–300 ms. Expect several times that on a phone.
  - Background limits: iOS may suspend PebbleKit JS while the Pebble app is
    in the background.
- **Real watches.** Bluetooth throughput, and the dictation result format on
  the Pebble 2 Duo and Round 2.
- Other sets. Only 42100, 10497 and 42120 were tested in depth.

## Known limits

- **Aplite** (original Pebble, Steel) is not built. With 24 KB of app RAM, a
  1-bit 144×168 image (3 KB) plus the UI and AppMessage buffers leaves no
  room (`gbitmap_create_blank` failed in the emulator with 2.6 KB free).
  Supporting it would need images drawn in strips without a full bitmap.
- **Old booklets without a text layer** fall back to half pages. OCR or
  image-only number detection would be needed.
- **Heavy pages**: a page with a single object over 700 KB is skipped unless
  step numbering shows a gap there. A step on such a page that does not
  create a numbering gap would be missed.
- **Detection heuristics** can misassign a blob, for example an arrow far
  from its step, or a callout between two steps. Zoom shows the full step
  area but cannot recover a wrongly assigned blob.
- **Sub-assembly numbering** (16 pt) is shown as part of the main step.
- **The first open of a booklet** downloads about 4 MB for 42100 and about
  12 MB for 10497, whose heavy intro pages share objects with the first steps.
  The phone's own network/data limits apply.
- **The lookup API is unofficial** and may change without notice.

## Ideas

- Sparse `ChunkedStream` (see above).
- Persist the PDF cross-reference table to skip ~100 KB on reopen.
- Precompute the next booklet's calibration in the background.
- Send larger zoom images as tiles, so 64 KB watches get full 2× zoom.
- A config page (Clay) for cache size, dither choice and prefetch depth.
