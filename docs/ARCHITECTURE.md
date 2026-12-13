# Architecture

```
 watch (C)                               phone: PebbleKit JS inside the Pebble app
 ───────────                             ─────────────────────────────────────────
 ui_home   ── LOOKUP 42100 ──────────►   index.js ─► lego_api ─► lego.com GraphQL
 ui_set    ◄─ SET_INFO ──────────────               (cached 14 days)
 ui_step   ── NAV loc, dir ──────────►   navigator ─► booklet ─► pdf_loader ─► CDN (Range)
           ◄─ STATUS "Finding steps…"                 │            PDF.js (in-thread)
           ◄─ IMG_BEGIN + IMG_DATA × n                ├─ step_detect (text + blobs)
 comm ─► cache (8 images, links)                       ├─ page_render ─► raster
 recents (persist)                                    └─ encode (1-bit / 16 colours, PackBits)
                                          store (localStorage: index, images, progress)
```

The watch only shows images and stores small state. All PDF work happens on
the phone.

## Phone side (`src/pkjs`)

| Module | Job |
|---|---|
| `index.js` | AppMessage in/out, job queue, image transfer, progress saving |
| `lego_api.js` | Set lookup via GraphQL, booklet list, cache |
| `http.js` | XHR wrapper, `getRange` with retries/timeouts, `HttpError` |
| `pdf_loader.js` | Loads PDF.js and opens a remote PDF through range requests. Handles heavy pages |
| `steps/booklet.js` | One PDF: calibration, per-page step index, rendering a step |
| `steps/navigator.js` | A set session: next/prev across pages and booklets, go-to-step |
| `steps/step_detect.js` | Finds steps and their crop rectangles on one page |
| `render/raster.js` | Canvas-free rasterizer for PDF.js operator lists |
| `render/page_render.js` | Renders a page region with the raster or a real canvas |
| `image/encode.js` | Dithering, palettes and PackBits for Pebble bitmaps |
| `store.js` | localStorage with an LRU image cache |
| `numparse.js` | Spoken or typed text → set number |

### Locations

A step is addressed by `(booklet, page, index on page)`, packed into one
integer `b<<20 | p<<8 | i`. Navigation always asks for the step *after* or
*before* a location (`DIR ±1`) and never for "step N+1". So it works even where
LEGO's numbering restarts, skips or repeats (sub-assemblies, second booklets,
bonus models).

### Loading a PDF with little traffic {#pdfjs}

`pdf_loader.RemotePdf` gives PDF.js a `PDFDataRangeTransport` backed by HTTP
range requests in 32 KB chunks; PDF.js merges neighbouring chunks into one
request. Three patches to PDF.js (applied by `tools/vendor-pdfjs.js`, each
must match exactly once) keep image data from being downloaded when only text
is needed:

1. `makeSubStream` doesn't prefetch image streams while
   `globalThis.__pdfjsLazyImages` is set, which happens only during text
   scans.
2. The `ObjectLoader` doesn't walk into image XObjects when its keys contain
   the marker `__noimg`.
3. `getTextContent` loads resources with that marker.

**Heavy pages.** While scanning a page's text, any single request over 700 KB
is held back and the scan fails with `heavy`. The page is then skipped for
calibration and gap filling. If step numbering has a gap where such a page
sits (`navigator._fillGap`), it is loaded fully. Held requests are released
when a page is actually opened, or by a watchdog if PDF.js stalls with
nothing else in flight.

Result for 42100: step 1 (page 14) costs about **4.1 MB** of download. Each
following page typically costs 100–400 KB (its images).

### Step detection

See the header of `steps/step_detect.js`. In short:

1. **Calibrate** once per booklet: scan text at 20/35/50/65/80% of the
   booklet. The step-number size is the largest numeric font size (≥ 12 pt)
   found on at least 40% as many pages as the most common one.
2. **Anchors**: numeric text items within ±12% of that size.
3. **Analysis raster**: render the page at scale 0.4, leaving out *backdrop*
   images: decorative scenery that some sets draw behind every page (10497's
   space scenery). These are the leading run of images that touch the page
   edge or lie flush against another backdrop tile. Step renders leave them
   out too, so steps appear on white. Find the background
   colour (the most common), build an ink mask, dilate it, and split it into
   connected blobs. Page numbers are erased first. Ruler-shaped blobs
   touching "1:1" text are ignored.
4. **Rules**: straight horizontal/vertical lines (≥ 20% of the region, thin,
   with at least one free end) are taken out of the ink mask before blobs are
   formed and become barriers. Otherwise a diagram touching a column rule
   merges with everything else the rule touches (42120 page 13). Callout box
   edges (rounded corners) and leader lines (ink at both ends) are not rules.
   Rules, and the "1:1" ruler with anything inside its box, are painted out
   of any crop that reaches them.
5. **Panels** containing ≥ 2 anchors are segmented recursively on their own
   background colour.
6. **Assignment**: each step's header is its number plus the callout blob just
   above it. Each other blob goes to the cheapest step: it should be below
   and/or right of the header, close, and not across a separator.
7. The crop is the union of the header and the blobs: any size, anywhere.

Each step is then rendered at the scale that fits the watch's content box (on
round screens a 0.8·D square), up to 2.5×. It is supersampled 2× (colour)
or 3× (B&W) and downsampled.

Booklets without step-number text (old scans) fall back to "page, top half /
bottom half".

The rasterizer does not draw glyphs. Anything painted through a text clip
(render modes 4–7: LEGO's gradient step numbers in newer sets) is skipped.
Numbers and part counts are redrawn from the text layer with a small stroke
font (`render/tinyfont.js`).

### Image encoding

- The detected page background colour becomes white.
- **1-bit**: unsharp mask; near-black and near-white are clamped; mid tones use
  a 4×4 Bayer ordered dither. Ordered dither keeps thin lines and
  edges stable, while error diffusion turns them into noise at this size.
- **16 colours**: an adaptive palette chosen from Pebble's 64 colours (always
  with black and white), then Floyd–Steinberg at 75% strength.
- **PackBits** compression, decoded by the watch while receiving. Typical
  sizes: 0.6–1.8 KB a step on flint, 4–8 KB on emery and gabbro.

### Caching (phone)

`localStorage` keys use the prefix `lg:`.

| Key | What |
|---|---|
| `set2:<num>` | lookup result (14 days) |
| `idx<version>:<pdfId>` | step size + per-page step rectangles and background (version = `DETECT_VERSION`) |
| `img:v<version>:<pdf>:<p>:<i>:<profile>` | encoded images, LRU, ~1.5 M characters in total |
| `progress:<set>` | last shown step |

A step shown before is sent without touching the network or PDF.js. Opening
a booklet again re-reads the PDF's cross-reference table (about 100 KB).

## Watch side (`src/c`)

| File | Job |
|---|---|
| `main.c` | init/deinit |
| `comm.c` | AppMessage, request queue + retries, image reception (streaming PackBits into a `GBitmap`) |
| `cache.c` | up to 8 images plus "from X going ±1 is Y" links. Prev/next is instant when cached |
| `recents.c` | up to 6 recent sets with progress, in persistent storage |
| `ui_home.c` | dictation / number entry / recents menu |
| `ui_number.c` | digit-by-digit number entry |
| `ui_set.c` | set info, booklets, continue, go to step |
| `ui_step.c` | viewer: navigation, prefetching, zoom and pan, label chip, toasts |

**Memory.** Images are allocated only after `cache_make_room()` has evicted
least-recently-used images to leave 4 KB spare. The image on screen is
pinned. Prefetching (next, previous, then two ahead) only runs while enough
heap is free. On 64 KB watches that usually means two or three images, on
128 KB watches up to eight. When an image does not fit (the heap is
fragmented by steps of different sizes), more cached steps are evicted until
it does. A zoom request first evicts all cached steps but the one shown,
measures the largest block `malloc` can give (binary search), and sends that
as `MAXB`. The phone shrinks the zoomed image to fit.

**Round screens.** The phone renders into a centred square for round screens
and the watch insets text by `ui_inset_for_round`.
