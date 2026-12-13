# Leggle: LEGO building instructions on your Pebble

Leggle finds a LEGO set's official building instructions and shows them on the
watch **one step at a time**: up/down for the previous/next step, select to zoom.

It is one watchapp (C) plus its PebbleKit JS. There is no companion app and no
server: the PebbleKit JS, running inside the normal Pebble phone app, does
everything. It looks the set up on lego.com, streams the instruction PDF with
HTTP range requests, finds the steps, crops and dithers them, and sends small
images over Bluetooth.

| Platform | Watches | Screen | Images |
|---|---|---|---|
| flint | Pebble 2 Duo | 144×168 B&W | 1-bit, ~0.6–1.8 KB a step |
| emery | Pebble Time 2 | 200×228 colour | 16-colour palette, ~4–8 KB |
| gabbro | Pebble Round 2 | 260×260 round colour | 16-colour palette |
| basalt / chalk / diorite | Pebble Time (Steel), Time Round, Pebble 2 | | |

Aplite (original Pebble/Steel, 24 KB of app RAM) is not built. A 1-bit step
image alone does not fit next to the UI; see [docs/LIMITS.md](docs/LIMITS.md).

## Using it

1. **Speak set no.** (watches with a mic) or **Enter set no.** Enter digits
   with up/down and select; *hold* select when the number is complete.
2. The set screen shows the name, year and pieces. Pick **Continue**, a
   **Booklet**, or **Go to step…** (by printed step number).
3. In the viewer:
   - **Up / Down**: previous / next step. Crosses pages and booklets.
   - **Select**: zoom (twice the resolution). In zoom, up/down pan and select
     pans sideways. **Back** leaves zoom.
   - **Hold select**: go to a step number.
   - **Touch** (Pebble Time 2, Round 2): double-tap to zoom in or out at that
     point, drag to look around a zoomed step, swipe for the next/previous
     step, tap to show the step label.
   - **Back**: leave. Progress is saved per set on the watch and the phone.
4. Recent sets are listed on the home screen; hold select on one to forget it.

The first step of a set takes a few seconds: the phone downloads about 4 MB of
the 130–150 MB PDF (only the pages it needs). The next steps are prefetched,
so they normally appear instantly.

## Building

Requires the Pebble SDK (pebble-tool 5.x, SDK 4.4x).

```sh
pebble build                     # or tools/build.sh (in WSL), which filters output
pebble install --emulator flint
```

`tools/emu.sh` scripts the emulator (install, button presses, screenshots).
`tools/contact_sheet.py` puts screenshots side by side.

### Trying the phone pipeline without a watch

`tools/harness.js` runs the same PebbleKit JS modules in Node against the
real LEGO servers and writes the images the watch would get as PNG files to
`build/harness/`. It needs only Node (16+), no packages:

```sh
node tools/harness.js 42100 --profile flint --count 10
node tools/harness.js 42100 --profile gabbro --goto 120
```

### PDF.js

`src/pkjs/vendor/` holds pdfjs-dist 2.6.347 (ES5 build), with three small
patches, as string modules. Regenerate it with
`node tools/vendor-pdfjs.js <path to node_modules/pdfjs-dist>`.
See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#pdfjs) for why.

## Publishing

- `store/` has the app store assets: `icon_80.png`, `icon_144.png`,
  `banner.png` (720×320), screenshots per platform in `store/screenshots/`,
  and the listing text in [store/LISTING.md](store/LISTING.md).
- `python tools/make_icons.py` (needs Pillow) redraws the launcher icons
  (`resources/images/menu_icon~color.png` / `~bw.png`), the store icons and
  the banner.
- Upload `build/leggle.pbw` from `pebble build` to the developer portal.

## Documentation

- [docs/RESEARCH.md](docs/RESEARCH.md): what we found about LEGO's API, the
  PDFs, the Pebble SDK and the PebbleKit JS runtime.
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): modules, data flow, step
  detection, image encoding and caching.
- [docs/PROTOCOL.md](docs/PROTOCOL.md): the AppMessage protocol.
- [docs/LIMITS.md](docs/LIMITS.md): known limits, risks and next steps.

LEGO® is a trademark of the LEGO Group, which does not sponsor or endorse this
app. Leggle only displays the instructions LEGO publishes, fetched directly
from lego.com by the user's own phone.

## License

Leggle is released under the MIT License ([LICENSE](LICENSE)). The vendored
PDF.js in `src/pkjs/vendor/` is © Mozilla Foundation, Apache License 2.0.
