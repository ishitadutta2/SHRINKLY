# Shrinkly — Universal File Compressor (browser-only build)

Make files smaller. Keep quality. Nothing ever leaves your device.

This is a **static site** — no backend, no build step. Every compression
engine runs client-side in the browser with the File/Canvas/Blob APIs plus
three small libraries (pdf.js, pdf-lib, JSZip) loaded from a CDN. That means
it deploys directly to **GitHub Pages**.

## Live features

| File type | What happens | Engine |
|---|---|---|
| JPG / PNG / WEBP | Re-encoded in-browser via `<canvas>`, quality + resolution tied to the slider. Live "estimated size" and a before/after preview update as you drag. | `js/image-compressor.js` |
| PDF | Each page is rendered to a canvas and re-embedded as a JPEG at a slider-controlled resolution/quality, then reassembled into a new PDF. **This flattens pages to images — text is no longer selectable.** If that would make the file bigger (common for text-only PDFs), the original is kept instead. | `js/pdf-tools.js` (pdf.js + pdf-lib) |
| DOCX / PPTX / XLSX | These are zip packages — Shrinkly opens the package, recompresses embedded PNG/JPEG media at the slider quality, and repacks everything else untouched. | `js/zip-tools.js` |
| Anything else (including video, GIF, BMP, TIFF, and unknown types) | Wrapped in a `.zip` with maximum deflate compression. **Video isn't re-encoded** — that needs a server or a WebAssembly encoder (ffmpeg.wasm), which this build intentionally leaves out to stay lightweight and dependency-free. Animated GIF/BMP/TIFF are archived rather than recompressed so animation/quality can't be silently broken. | `js/zip-tools.js` |

**Smart Compression** — as soon as a file is added, Shrinkly does a quick,
cheap analysis (image resolution vs. file size, PDF pages vs. file size,
or embedded-media share of an Office doc) and suggests a slider position
with a one-line reason. One click applies it.

**Target file size** — enter a target and hit *Aim for this size*; Shrinkly
binary-searches the slider (bounded to a handful of passes) to land at or
under that size, and says plainly if the target isn't reachable.

**Batch** — queue several files, `Compress all`, then `Download all` bundles
every result into one zip.

## Deploying to GitHub Pages

1. Push this folder to a GitHub repository (root of the repo, or a `/docs`
   folder — either works).
2. In the repo, go to **Settings → Pages**.
3. Under **Build and deployment**, set **Source** to "Deploy from a branch",
   pick your branch, and the folder (`/` or `/docs`).
4. Save — GitHub gives you a URL like `https://<username>.github.io/<repo>/`
   within a minute or two.

No build step, no `npm install`, no server config. Opening `index.html`
directly (e.g. via `file://`) also works for local testing, though some
browsers restrict `fetch`/worker loading on `file://` — running a tiny local
server avoids that:

```bash
python3 -m http.server 8000
# open http://localhost:8000
```

## Project layout

```
shrinkly/
├── index.html
├── README.md
├── favicon.ico
├── css/
│   └── style.css
├── js/
│   ├── app.js               # UI: dropzone, file cards, slider, downloads
│   ├── compressor.js        # routes each file to the right engine;
│   │                        # Smart Compression + Target File Size logic
│   ├── image-compressor.js  # canvas-based JPG/PNG/WEBP re-encoding
│   ├── pdf-tools.js         # pdf.js render → pdf-lib rebuild
│   ├── zip-tools.js         # JSZip: generic archiving + Office media recompression
│   └── utils.js             # formatting, file-type detection, small helpers
├── test/
│   └── e2e.js                # jsdom end-to-end test harness (31 tests, no
│                              # browser required) — mocks pdf.js/pdf-lib/JSZip
│                              # and exercises the real app.js/compressor.js
│                              # control flow: file intake, Smart Compression,
│                              # slider drag, compress, target search, batch,
│                              # and the XSS regression below. Run with
│                              # `npm install jsdom && node test/e2e.js`.
└── assets/
    ├── logo.svg
    └── icons/
```

## Privacy

Every engine above runs entirely in the tab that's open right now. There is
no upload endpoint anywhere in this codebase — search `js/` and you won't
find a `fetch`/`XMLHttpRequest` call that sends file contents anywhere. The
only network requests this site makes are the three CDN `<script>` tags in
`index.html` (the libraries themselves) and Google Fonts.

## Known limitations (read before reporting a "bug")

- **PDF compression rasterizes pages.** This is what makes image-heavy PDFs
  (scans, slide exports) shrink dramatically, but it means the output PDF
  has no selectable/searchable text. A text-heavy PDF with few images may
  come back unchanged (Shrinkly keeps the original if compression wouldn't
  help — see the safety check in `compressPdf()`).
- **Video is archived, not re-encoded.** True in-browser video compression
  needs ffmpeg.wasm (a large WebAssembly build) or a server. Out of scope
  for this lightweight static build.
- **Animated GIF, BMP, and TIFF are archived, not recompressed.** Canvas-based
  re-encoding in a browser only reliably handles a GIF's first frame (it
  would silently kill the animation) and most browsers can't decode TIFF at
  all — so both are zipped instead of risking a broken/corrupted result.
- **The Office-doc "embedded media share" estimate** used by Smart
  Compression reads a JSZip-internal field (`_data.uncompressedSize`).
  It's been stable across JSZip 3.x but isn't a guaranteed public API —
  worth a smoke test if you bump the JSZip version in `index.html`.
- **Very large files** (very high-resolution images, PDFs with dozens of
  pages) will be slower here than on a server, since everything — decode,
  encode, zip — competes for the main thread and the device's own CPU.
  There's no hard size limit, but expect the tab to feel busy on big jobs.

## Browser support

Needs `<canvas>.toBlob`, the File/Blob APIs, and (for the WEBP output path)
WEBP encode support — Chrome, Firefox, and Edge all support it; Safari's
WEBP *encode* support varies by version, in which case Shrinkly falls back
to PNG/JPEG automatically.

## Review pass: what changed

This build went through a focused review after the initial implementation
(the engines in `js/image-compressor.js`, `js/pdf-tools.js`, and
`js/zip-tools.js` were already careful and correct — OOXML repacking,
alpha-channel detection, and JSZip-internal-field caveats were all already
handled thoughtfully). What this pass found and changed:

**Fixed — a real, reproducible XSS gap.** `escapeHtml()` used a
`textContent` → `innerHTML` round-trip, which correctly escapes `&`, `<`,
`>` for *text-node* contexts but does **not** escape `"`. It was used for
`title="${escapeHtml(job.file.name)}"` — an *attribute* context. Since `"`
is a valid filename character on Linux/macOS, a file named
`x" onmouseover="alert(1)` could inject a live event-handler attribute
onto the card's DOM node. Reproduced with a minimal jsdom case before
fixing; `escapeHtml()` now manually escapes `&<>"'`, safe in both text and
attribute contexts. The same missing-escape also existed for the file
extension badge and the target-size input's `value` attribute (lower risk
in that specific spot, since browsers constrain `<input type="number">`
values, but fixed as defense-in-depth regardless).

**Fixed — an inconsistent double-click guard.** `downloadAllBtn` disabled
itself for the duration of its async zip step; `compressAllBtn` didn't,
so rapid double-clicks could in principle kick off overlapping batch
runs. Now matches the same disable/re-enable pattern.

**Changed — "Target size ≥ original" now returns something.** Previously
this case surfaced a note but no downloadable result. It now hands back
the original file directly (nothing to compress, nothing lost) so the
target-size flow always ends in something the user can download.

**Added — real PDF page-render progress.** `pdf-tools.js` already
accepted an `onProgress(current, total)` callback (used by Target File
Size's pass-level progress), but the plain "Compress" flow never passed
one — multi-page PDFs just showed a static "Compressing…" label. Now
wired up to a live "Rendering page X of Y…" line, scoped so it never
appears during an unrelated target-search run on the same card.

**Verified, not just read.** All of the above — plus the existing engine
logic — is now covered by `test/e2e.js`, a 31-check jsdom harness that
mocks the three CDN libraries and runs the actual `app.js`/`compressor.js`
code: adding files, Smart Compression, dragging the slider without
disrupting the drag gesture, compressing, target-searching, batch
operations, and the XSS case above (asserting no attribute injection and
that `window.__pwned` never gets set). Every fix listed here was
regression-tested, not just eyeballed.

**Visual pass.** Added `:focus-visible` states throughout (there were
none before — a real accessibility gap), elevation/shadow depth on cards
and panels, a busy-spinner state on both the per-card and "Compress all"
buttons, category-color-coded file-type icons, and a visual before/after
size-comparison bar in each result block. No existing class name or DOM
hook was removed, so none of this required touching the engines.

### Second pass

A follow-up review, going deeper than the first (static analysis with
ESLint across the whole codebase as it actually loads, plus fresh manual
review of every file):

**Fixed — an off-by-one in Target File Size's progress reporting.**
`searchTargetSize()`'s binary search can make at most `maxIterations`
total compression attempts (1 initial + up to `maxIterations - 1` more),
but reported the total as `maxIterations + 1` — so the progress text
would top out at e.g. "pass 4 of 5" (80%) and never show completion.
Traced mathematically, then confirmed with a test that spies on every
`onProgress(pass, total)` call and asserts the final pass reaches its own
total.

**Fixed — a missing guard for 0-page PDFs.** Mirrors the same edge case
already handled by an earlier reproduction test for a related tool: a
technically-valid-but-empty PDF would silently produce and save an
empty-page document with no explanatory error, rather than something the
user could act on. `compressPdf()` now throws a clear error for this case
before doing any work.

**Fixed — an unrelated card's background task could silently steal focus
from whatever the user was interacting with.** `renderAll()` already
special-cased `.target-input` to preserve focus/cursor position across a
full re-render (since e.g. a Smart Compression recommendation landing on
Card A shouldn't interrupt someone mid-keystroke on Card B) — but the same
protection didn't extend to an actively-focused `.compression-slider` or
`.target-unit` on a different card. Reproduced concretely with a test that
holds one card's analysis open via a controlled promise, focuses another
card's slider, then releases the analysis and checks what happens to
focus. (Note honestly: for a genuine in-progress *mouse drag*, the
browser's pointer-capture for that gesture is tied to the exact DOM node
and isn't recoverable via JS once that node is rebuilt — no fix at this
layer can undo that specific browser-level limit. What the fix does fully
guarantee: keyboard interaction keeps working, and focus is never silently
dropped — worst case, the rebuilt slider is correctly focused and
correctly valued, ready for the very next input.)

**Fixed — a minor logging inconsistency.** Every other error path in
`app.js` logs via `console.error(err)` before showing a user-facing
message; the image-preparation failure path didn't, making that specific
failure mode harder to debug. Now consistent.

**Also checked and found solid, not changed:** the `.slice(0)` defensive
copy before handing bytes to pdf.js (protects the later safety-net
fallback from a detached-buffer bug if pdf.js transfers the underlying
ArrayBuffer to its worker); the target-size binary search's use of
`Math.round` for the midpoint combined with its `mid === hi` break guard
(correctly prevents the theoretical stuck-loop case that rounding instead
of flooring could otherwise cause); `bundleResults()`'s duplicate-filename
handling; and JSZip's per-image safety net in `compressOffice()` sitting
alongside the whole-document one (intentional defense in depth, not
redundant dead logic).

Test count: 43 (was 31 after the first pass) — the new ones cover
everything listed above, including two dedicated to reproducing then
proving the two subtlest bugs (the progress off-by-one and the focus-theft
issue) rather than just asserting the fix's surface behavior.
