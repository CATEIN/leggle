# Research notes

These were checked against the live services and the installed SDK in
December 2026. Anything marked *unverified* was not tested on real hardware.

## LEGO building instructions

### Lookup: GraphQL

LEGO's own Building Instructions page (`https://www.lego.com/service/building-instructions/<set>`)
calls a public GraphQL endpoint. Leggle sends the same operation:

```
POST https://www.lego.com/api/graphql
Content-Type: application/json

{ "operationName": "getSetBuildingInstructions",
  "variables": { "setNumber": "42100" },
  "query": "query getSetBuildingInstructions($setNumber: String!) { customerService {
             getBuildingInstructionsForSet(setNumber: $setNumber) { status data { name setNumber
             year setPieceCount theme { themeName } buildingInstructions {
             isAdditionalInfoBooklet sequence { total element } pdf { pdfUrl fileSize } } } } } }" }
```

- No authentication, cookies or API key are needed.
- An unknown set gives `status: "Not Found"` and no booklets. A malformed
  number such as `42100-1` gives a GraphQL `errors` array. Both are shown as
  "set not found".
- Some sets list *additional info* booklets (ads, sticker sheets) and duplicate
  language variants. Leggle drops `isAdditionalInfoBooklet`, keeps one booklet
  per `sequence.element`, and sorts by sequence.
- The query is unofficial: LEGO can change it at any time. Everything that
  depends on it is in `src/pkjs/lego_api.js`.

For 42100 (Liebherr R 9800 Excavator, 2019, 4108 pieces) the result is two
booklets: `6324103.pdf` (148,131,574 B) and `6324716.pdf` (133,168,348 B).

### PDFs: CDN

`https://www.lego.com/cdn/product-assets/product.bi.core.pdf/<id>.pdf`

- Supports `Range` requests (206 Partial Content) and CORS for the `range`
  header. Downloading a 150 MB file to a phone over Bluetooth tethering, just
  to show step 1, is not an option. Range requests are what make Leggle usable.
- Files are not linearized. PDF.js has to read the cross-reference table at
  the end first, then the objects of the pages it opens.

### PDF structure (42100, typical of 2015+ LEGO PDFs)

- 368 landscape pages of 765×544 pt.
- **Step numbers are real text** in one font size per booklet: 26 pt. Other
  numbers have other sizes: part counts ("2x") 8 pt, sub-assembly step numbers
  16 pt, page numbers 10 pt, the "1:1" ruler 24 pt. This makes text-layer step
  detection reliable. OCR is not needed for modern booklets.
- The diagrams are **raster images** (JPEG/Flate, several per page) with
  vector frames, arrows and callout boxes on top. Frames are often drawn as
  ring-shaped clip paths over a filled rectangle, not as stroked lines.
- Intro pages (2–9: safety notes, the LEGO app advert) have huge uncompressed
  vector content streams of 0.8–5.6 MB each. Opening them costs more than
  everything else needed for step 1 combined, so Leggle avoids them (see
  ARCHITECTURE.md, *heavy pages*).
- Layouts vary within one booklet:
  - 1 to 4+ steps per page, in rows, columns or grids;
  - sub-assembly panels (a coloured box with its own 1, 2, 3 numbering);
  - full-page steps;
  - "1:1" rulers, pages with no steps (parts lists, adverts).

### Other layouts seen (10497 Galaxy Explorer, 2022)

- 164 pages. Step numbers are 26 pt, and **bag numbers** are 32 pt but only on
  bag-start pages. Calibration therefore prefers the largest size that appears
  on nearly as many pages as the most common one.
- Every page has a **decorative backdrop** (sky and dunes) made of image tiles
  that cover the page edge to edge. They are cut around the content images,
  so a diagram can sit flush against a tile. They are always painted first.
- Step numbers are **gradient images clipped to the glyphs**
  (`TextClip` marked content, text render mode 7). Part counts are ordinary
  text.
- Column rules are 1-pt-wide *images*, not strokes.
- Booklet file names: the URL's folder is also named `….pdf`
  (`product.bi.core.pdf/6424846.pdf`). Take the last path segment as the id.

### OCR

Not used. Every set tried has a text layer with step numbers. OCR (e.g.
Tesseract.js) would add megabytes to PebbleKit JS and seconds per page. Old
scanned booklets without text fall back to page halves (see LIMITS.md).

## Pebble SDK (Core Devices / RePebble)

- SDK 4.4x through `pebble-tool` 5.x. Platforms: aplite, basalt, chalk,
  diorite, emery, **flint** (Pebble 2 Duo: 144×168 B&W, mic), **gabbro**
  (Pebble Round 2: 260×260 round colour, mic). Pebble Time 2 is **emery**
  (200×228 colour).
- App heap: aplite 24 KB, basalt/chalk/diorite/flint 64 KB, emery/gabbro 128 KB.
- `app_message_inbox_size_maximum()` is about 8 KB. Leggle opens the inbox
  at min(maximum, 4 KB on B&W, 8 KB on colour) and tells the phone the size.
- `gbitmap_create_blank_with_palette(GBitmapFormat4BitPalette)` gives
  16-colour images. 4-bit rows put the leftmost pixel in the **high**
  nibble. 1-bit rows put the leftmost pixel in the **least significant**
  bit. Both were confirmed in the emulators.
- **Dictation**: `dictation_session_create(buffer_size, callback, ctx)` and
  `dictation_session_start()`, available where `PBL_MICROPHONE` is defined.
  It needs the phone app and an internet connection. The result is free text,
  so the phone side parses spoken numbers: "forty two one hundred" → 42100,
  "ten four nine seven" → 10497.
- **Manifest version 2** (pebble-tool 5.2): PebbleKit JS gets only the
  permissions declared in `usesPermissions`. Leggle declares
  `Internet` for `www.lego.com` only.

## PebbleKit JS runtime

- The SDK bundles `src/pkjs/**/*.js` with **webpack 1 / acorn 3**, so the
  code must be **ES5**: no arrow functions, `let` or classes. ES2015 runtime
  APIs (Promise, typed arrays) are fine.
- Very large single source files are read **truncated** by webpack when the
  project is on a Windows drive mounted in WSL (`/mnt/c`). The same file parses
  fine from the Linux file system. The vendored PDF.js is therefore split into
  ≤200 KB modules.
- The emulator's PebbleKit JS (pypkjs, V8, no DOM) supports
  `XMLHttpRequest` with `responseType = 'arraybuffer'`, request headers,
  `localStorage`, and Promise. There is no `<canvas>`, so Leggle has its own
  rasterizer.
- The phone apps' JS engines (iOS JavaScriptCore; Android) are *unverified*
  with this workload. See LIMITS.md.

## PDF.js

- pdfjs-dist **2.6.347** is the newest release with an official ES5 build.
  Later versions need ES2017+.
- It runs without a Web Worker by setting `globalThis.pdfjsWorker` (the "fake
  worker"), and without a DOM if fonts are not rendered
  (`disableFontFace`) and nothing is drawn to a canvas.
- Custom loading: `PDFDataRangeTransport` + `requestDataRange(begin, end)`
  → `onDataRange(begin, bytes)`. PDF.js matches replies by exact `begin`. You
  cannot answer part of a request.
- `getOperatorList()` gives the drawing operations, which Leggle's rasterizer
  executes. `getTextContent()` gives text items with transforms, used for
  step numbers.
