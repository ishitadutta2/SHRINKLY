/**
 * pdf-tools.js — compresses a PDF entirely in the browser.
 *
 * Two strategies, tried in order:
 *
 *   TIER 1 — "smart" / image-only recompression (default).
 *     Open the PDF with pdf-lib, walk its indirect objects, and re-encode
 *     ONLY the embedded raster images (JPEG/Flate bitmaps). Everything else
 *     — text, fonts, vector art, links, outlines — is left byte-for-byte
 *     alone. Text stays selectable, searchable, and razor sharp at any zoom.
 *     This is what the good server-side compressors do, and it is the main
 *     reason their output looks better than a naive rasterizer at the same
 *     file size.
 *
 *   TIER 2 — rasterize (fallback only).
 *     Render pages to canvas and rebuild the PDF from JPEGs. Destroys text,
 *     so it only runs when Tier 1 physically cannot reach the requested size
 *     (e.g. a vector-heavy brochure with no compressible bitmaps).
 *
 * Performance notes (this is what made "aim for a size" slow before):
 *   - Nothing is ever rendered more than once per output. The old code re-ran
 *     the ENTIRE pipeline for every binary-search guess.
 *   - Size search runs against cheap re-encodes of already-decoded bitmaps and
 *     an arithmetic size estimate, not a full `PDFDocument.save()` per guess.
 *   - JPEG bytes come from `canvas.toBlob()`, not `toDataURL()` + `atob()`.
 *     The old path base64-encoded every page and then decoded it back one
 *     character at a time in a JS loop, on the main thread.
 *   - The main thread is yielded between pages so the tab stays responsive.
 *
 * Requires pdfjsLib and PDFLib on the page (see index.html).
 */
Shrinkly.pdfTools = (() => {
  "use strict";

  // ---------------------------------------------------------------
  // Tunables
  // ---------------------------------------------------------------

  /** Browsers refuse very large canvases; stay well under every vendor cap. */
  const MAX_CANVAS_PIXELS = 20 * 1024 * 1024;
  /** How many decoded image pixels we keep alive between search passes. */
  const BITMAP_CACHE_PIXELS = 32 * 1024 * 1024;
  /** Images smaller than this aren't worth touching. */
  const MIN_IMAGE_BYTES = 6 * 1024;
  const MIN_IMAGE_PIXELS = 10000;
  /** Pages sampled to calibrate the rasterizer before the real pass. */
  const CALIBRATION_PAGES = 3;
  /** Aim slightly under the target so container overhead doesn't push us over. */
  const TARGET_HEADROOM = 0.95;

  /**
   * Quality ladders, ordered from "biggest / best looking" to
   * "smallest / roughest".
   *
   * The important design decision is that RESOLUTION IS HELD HIGH AND
   * QUALITY IS SPENT FIRST. Downsampling is what makes compressed PDFs look
   * mushy — a 150 DPI page at JPEG q0.6 is dramatically more readable than a
   * 72 DPI page at q0.9, even though they weigh about the same. The old code
   * did the opposite: it scaled pages down to 0.85x (≈61 DPI, below the PDF's
   * own 72 DPI point grid) while keeping quality relatively high.
   */
  const PAGE_LADDER = [
    { dpi: 200, q: 0.90 },
    { dpi: 200, q: 0.82 },
    { dpi: 175, q: 0.80 },
    { dpi: 150, q: 0.82 },
    { dpi: 150, q: 0.72 },
    { dpi: 144, q: 0.66 },
    { dpi: 130, q: 0.66 },
    { dpi: 120, q: 0.62 },
    { dpi: 110, q: 0.60 },
    { dpi: 100, q: 0.62 },
    { dpi: 100, q: 0.52 },
    { dpi: 96,  q: 0.48 },
    { dpi: 88,  q: 0.48 },
    { dpi: 80,  q: 0.44 },
    { dpi: 72,  q: 0.46 },
    { dpi: 72,  q: 0.36 },
    { dpi: 72,  q: 0.28 },
  ];

  /** Embedded images can afford more resolution — they're not the whole page. */
  const IMAGE_LADDER = [
    { dpi: 300, q: 0.92 },
    { dpi: 260, q: 0.88 },
    { dpi: 225, q: 0.84 },
    { dpi: 200, q: 0.80 },
    { dpi: 180, q: 0.78 },
    { dpi: 160, q: 0.75 },
    { dpi: 150, q: 0.72 },
    { dpi: 150, q: 0.64 },
    { dpi: 130, q: 0.62 },
    { dpi: 120, q: 0.58 },
    { dpi: 110, q: 0.54 },
    { dpi: 96,  q: 0.50 },
    { dpi: 88,  q: 0.44 },
    { dpi: 80,  q: 0.38 },
  ];

  const N = (s) => PDFLib.PDFName.of(s);

  // ---------------------------------------------------------------
  // Small helpers
  // ---------------------------------------------------------------

  /**
   * Hand the main thread back so the UI can paint. `setTimeout(0)` is
   * throttled to 1s in background tabs, which would stall a long job the
   * moment the user switches tabs — MessageChannel isn't.
   */
  const yieldToUI = (() => {
    if (typeof scheduler !== "undefined" && typeof scheduler.yield === "function") {
      return () => scheduler.yield();
    }
    if (typeof MessageChannel === "function") {
      return () =>
        new Promise((resolve) => {
          const ch = new MessageChannel();
          ch.port1.onmessage = () => { ch.port1.close(); resolve(); };
          ch.port2.postMessage(0);
        });
    }
    return () => new Promise((r) => setTimeout(r, 0));
  })();

  /** pdf.js page objects hold on to decoded fonts/images until released. */
  function releasePage(page) {
    if (page && typeof page.cleanup === "function") {
      try { page.cleanup(); } catch (e) { /* ignore */ }
    }
  }

  function makeCanvas(w, h, allowOffscreen) {
    const width = Math.max(1, Math.round(w));
    const height = Math.max(1, Math.round(h));
    if (allowOffscreen !== false && typeof OffscreenCanvas === "function") {
      try { return new OffscreenCanvas(width, height); } catch (e) { /* fall through */ }
    }
    const c = document.createElement("canvas");
    c.width = width;
    c.height = height;
    return c;
  }

  /** Drops a canvas's backing store immediately instead of waiting on GC. */
  function releaseCanvas(canvas) {
    try { canvas.width = 1; canvas.height = 1; } catch (e) { /* ignore */ }
  }

  function canvasToBlob(canvas, quality) {
    if (typeof canvas.convertToBlob === "function") {
      return canvas.convertToBlob({ type: "image/jpeg", quality });
    }
    return new Promise((resolve, reject) => {
      canvas.toBlob(
        (b) => (b ? resolve(b) : reject(new Error("JPEG encoding failed."))),
        "image/jpeg",
        quality
      );
    });
  }

  async function encodeJpeg(canvas, quality) {
    const blob = await canvasToBlob(canvas, quality);
    return new Uint8Array(await blob.arrayBuffer());
  }

  /** Shrink factor needed to keep a canvas under the browser's area limit. */
  function pixelCapScale(w, h) {
    const px = w * h;
    return px <= MAX_CANVAS_PIXELS ? 1 : Math.sqrt(MAX_CANVAS_PIXELS / px);
  }

  /** Draws `source` into a new canvas of the given size, with good filtering. */
  function drawScaled(source, w, h) {
    const canvas = makeCanvas(w, h);
    const ctx = canvas.getContext("2d");
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    // Flatten transparency onto white — JPEG has no alpha channel, and a
    // transparent region would otherwise come out black.
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
    return canvas;
  }

  function clampIndex(i, ladder) {
    return Math.max(0, Math.min(ladder.length - 1, i));
  }

  /** Maps the 0–100 UI slider onto a ladder rung. */
  function rungFromSlider(sliderValue, ladder) {
    const t = Math.max(0, Math.min(100, Number(sliderValue) || 0)) / 100;
    return clampIndex(Math.round(t * (ladder.length - 1)), ladder);
  }

  /** Rough slider position that corresponds to a chosen rung, for the UI. */
  function sliderFromRung(index, ladder) {
    if (ladder.length <= 1) return 50;
    return Math.round((index / (ladder.length - 1)) * 100);
  }

  // ---------------------------------------------------------------
  // JPEG header sniffing
  //
  // Browsers cannot reliably decode CMYK / YCCK JPEGs (they come out
  // inverted in some engines, and fail outright in others), so we look at
  // the SOF marker's component count and leave 4-channel images alone
  // rather than silently wrecking their colours.
  // ---------------------------------------------------------------
  function jpegComponentCount(bytes) {
    if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
    let i = 2;
    while (i < bytes.length - 1) {
      if (bytes[i] !== 0xff) { i++; continue; }
      let marker = bytes[i + 1];
      while (marker === 0xff && i + 2 < bytes.length) { i++; marker = bytes[i + 1]; }
      // Standalone markers carry no length payload.
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
      if (marker === 0xd9 || marker === 0xda) return null; // hit scan data, no SOF found
      if (i + 3 >= bytes.length) return null;
      const len = (bytes[i + 2] << 8) | bytes[i + 3];
      const isSOF =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSOF) {
        // SOF payload: precision(1) height(2) width(2) components(1)
        if (i + 9 >= bytes.length) return null;
        return bytes[i + 9];
      }
      if (len < 2) return null;
      i += 2 + len;
    }
    return null;
  }

  // ---------------------------------------------------------------
  // TIER 1 — image-only recompression
  // ---------------------------------------------------------------

  function filterNames(dict) {
    const f = dict.get(N("Filter"));
    if (!f) return [];
    if (f instanceof PDFLib.PDFArray) return f.asArray().map((x) => String(x));
    return [String(f)];
  }

  function numberOf(dict, key) {
    const v = dict.get(N(key));
    return v && typeof v.asNumber === "function" ? v.asNumber() : null;
  }

  function hasPredictor(dict) {
    const dp = dict.get(N("DecodeParms")) || dict.get(N("DP"));
    const check = (d) => {
      if (!d || typeof d.get !== "function") return false;
      const p = d.get(N("Predictor"));
      return !!(p && typeof p.asNumber === "function" && p.asNumber() > 1);
    };
    if (dp instanceof PDFLib.PDFArray) return dp.asArray().some(check);
    return check(dp);
  }

  /**
   * Maps every image XObject ref to the largest page it appears on, so we
   * can turn "300 DPI" into a concrete pixel budget. Walks one level into
   * Form XObjects, which is where images in headers/stamps usually live.
   */
  function buildImagePageMap(doc) {
    const map = new Map();
    const note = (ref, w, h) => {
      if (!(ref instanceof PDFLib.PDFRef)) return;
      const prev = map.get(ref.tag);
      const dim = Math.max(w, h);
      if (!prev || dim > prev) map.set(ref.tag, dim);
    };

    const walkResources = (resources, pageDim, depth) => {
      if (!resources || depth > 2 || typeof resources.lookupMaybe !== "function") return;
      let xobjects;
      try { xobjects = resources.lookupMaybe(N("XObject"), PDFLib.PDFDict); } catch (e) { return; }
      if (!xobjects) return;
      for (const [, value] of xobjects.entries()) {
        note(value, pageDim, pageDim);
        if (depth >= 2) continue;
        try {
          const stream = doc.context.lookup(value);
          if (stream && stream.dict && stream.dict.get(N("Subtype")) === N("Form")) {
            const nested = stream.dict.lookupMaybe(N("Resources"), PDFLib.PDFDict);
            walkResources(nested, pageDim, depth + 1);
          }
        } catch (e) { /* malformed resource, skip */ }
      }
    };

    let largestPage = 612;
    for (const page of doc.getPages()) {
      const dim = Math.max(page.getWidth(), page.getHeight());
      if (dim > largestPage) largestPage = dim;
      let resources;
      try { resources = page.node.Resources(); } catch (e) { resources = null; }
      walkResources(resources, dim, 1);
    }
    return { map, largestPage };
  }

  /**
   * Opens a PDF and collects every image we can safely re-encode.
   * Returns null when the document can't be processed this way at all.
   */
  async function openImageSession(bytes) {
    let doc;
    try {
      doc = await PDFLib.PDFDocument.load(bytes, {
        ignoreEncryption: true,
        updateMetadata: false,
      });
    } catch (e) {
      return null;
    }

    // pdf-lib can open an encrypted PDF but not decrypt its streams — any
    // image we "recompressed" would be garbage. Leave those to Tier 2.
    if (doc.isEncrypted) return null;

    const { map, largestPage } = buildImagePageMap(doc);
    const images = [];

    for (const [ref, obj] of doc.context.enumerateIndirectObjects()) {
      if (!(obj instanceof PDFLib.PDFRawStream)) continue;
      const dict = obj.dict;
      if (dict.get(N("Subtype")) !== N("Image")) continue;

      // Stencil masks and soft masks are 1-bit or alpha data; recompressing
      // them as JPEG would be wrong, and they're tiny anyway.
      if (dict.get(N("ImageMask")) || dict.get(N("Decode"))) continue;

      const width = numberOf(dict, "Width");
      const height = numberOf(dict, "Height");
      if (!width || !height || width * height < MIN_IMAGE_PIXELS) continue;

      const size = obj.getContentsSize();
      if (size < MIN_IMAGE_BYTES) continue;

      const filters = filterNames(dict);
      const colorSpace = String(dict.get(N("ColorSpace")) || "");
      const bpc = numberOf(dict, "BitsPerComponent");

      let kind = null;
      if (filters.length === 1 && filters[0] === "/DCTDecode") {
        const components = jpegComponentCount(obj.getContents());
        // 4 components == CMYK/YCCK. Browsers mangle those.
        if (components === 4 || colorSpace === "/DeviceCMYK") continue;
        kind = "jpeg";
      } else if (
        filters.length === 1 &&
        (filters[0] === "/FlateDecode" || filters[0] === "/LZWDecode") &&
        bpc === 8 &&
        (colorSpace === "/DeviceRGB" || colorSpace === "/DeviceGray") &&
        !hasPredictor(dict)
      ) {
        kind = "raw";
      }
      // Everything else — JPXDecode, CCITTFaxDecode, JBIG2Decode, indexed
      // palettes, 1/16-bit samples — is either already optimal for its
      // content or unsafe to touch, so we leave it exactly as it is.
      if (!kind) continue;

      images.push({
        ref,
        dict,
        stream: obj,
        kind,
        width,
        height,
        channels: colorSpace === "/DeviceGray" ? 1 : 3,
        originalBytes: size,
        pageDim: map.get(ref.tag) || largestPage,
        bitmap: null,
        encoded: null,
      });
    }

    // Biggest first: if we have to give up on caching, give up on the
    // images that matter least.
    images.sort((a, b) => b.originalBytes - a.originalBytes);

    const imageBytesTotal = images.reduce((sum, img) => sum + img.originalBytes, 0);
    return { doc, images, imageBytesTotal, originalSize: bytes.byteLength };
  }

  async function decodeImage(img) {
    if (img.bitmap) return img.bitmap;

    let bitmap;
    if (img.kind === "jpeg") {
      const blob = new Blob([img.stream.getContents()], { type: "image/jpeg" });
      bitmap = await createImageBitmap(blob);
    } else {
      const raw = PDFLib.decodePDFRawStream(img.stream).decode();
      const expected = img.width * img.height * img.channels;
      if (raw.length < expected) throw new Error("Truncated image stream.");
      const rgba = new Uint8ClampedArray(img.width * img.height * 4);
      if (img.channels === 1) {
        for (let i = 0, p = 0; i < img.width * img.height; i++, p += 4) {
          rgba[p] = rgba[p + 1] = rgba[p + 2] = raw[i];
          rgba[p + 3] = 255;
        }
      } else {
        for (let i = 0, s = 0, p = 0; i < img.width * img.height; i++, s += 3, p += 4) {
          rgba[p] = raw[s];
          rgba[p + 1] = raw[s + 1];
          rgba[p + 2] = raw[s + 2];
          rgba[p + 3] = 255;
        }
      }
      bitmap = await createImageBitmap(new ImageData(rgba, img.width, img.height));
    }
    return bitmap;
  }

  /**
   * Re-encodes every candidate image at the given rung and returns the
   * ESTIMATED size of the finished PDF.
   *
   * The estimate is just `original − (bytes we replaced) + (bytes we wrote)`,
   * which is accurate to within a rounding error because nothing else in the
   * file changes. That's the trick that makes the size search fast: we never
   * call `PDFDocument.save()` until we've settled on an answer.
   */
  async function encodeImagesAtRung(session, rung, onStep) {
    let replacedOriginal = 0;
    let replacedNew = 0;
    let cachedPixels = 0;
    let done = 0;

    for (const img of session.images) {
      done++;
      try {
        const bitmap = await decodeImage(img);

        const maxEdge = Math.max(64, Math.round((img.pageDim / 72) * rung.dpi));
        const longest = Math.max(img.width, img.height);
        let scale = Math.min(1, maxEdge / longest);
        scale = Math.min(scale, pixelCapScale(img.width * scale, img.height * scale));

        const targetW = Math.max(1, Math.round(img.width * scale));
        const targetH = Math.max(1, Math.round(img.height * scale));

        const canvas = drawScaled(bitmap, targetW, targetH);
        const bytes = await encodeJpeg(canvas, rung.q);
        releaseCanvas(canvas);

        // Never make an image bigger than it already was.
        if (bytes.length < img.originalBytes) {
          img.encoded = { bytes, width: targetW, height: targetH };
          replacedOriginal += img.originalBytes;
          replacedNew += bytes.length;
        } else {
          img.encoded = null;
        }

        // Keep decoded bitmaps around for the next search pass, but only
        // while they fit in a sane memory budget.
        const px = img.width * img.height;
        if (cachedPixels + px <= BITMAP_CACHE_PIXELS) {
          img.bitmap = bitmap;
          cachedPixels += px;
        } else {
          img.bitmap = null;
          if (bitmap.close) bitmap.close();
        }
      } catch (e) {
        // One unreadable image shouldn't sink the whole document.
        img.encoded = null;
        img.bitmap = null;
      }

      if (onStep) onStep(done, session.images.length);
      if (done % 3 === 0) await yieldToUI();
    }

    const estimate = session.originalSize - replacedOriginal + replacedNew;
    return { estimate, replacedOriginal, replacedNew };
  }

  /** Commits the last `encodeImagesAtRung()` result and serialises the PDF. */
  async function saveImageSession(session) {
    const ctx = session.doc.context;
    let replaced = 0;

    for (const img of session.images) {
      if (!img.encoded) continue;
      const dict = img.dict;
      dict.set(N("Width"), PDFLib.PDFNumber.of(img.encoded.width));
      dict.set(N("Height"), PDFLib.PDFNumber.of(img.encoded.height));
      // canvas.toBlob() always emits a 3-component (YCbCr) JPEG, so the
      // colour space MUST be DeviceRGB even when the source was greyscale.
      // Declaring DeviceGray over 3-component data produces a PDF that
      // Acrobat rejects and other viewers render as garbage.
      dict.set(N("ColorSpace"), N("DeviceRGB"));
      dict.set(N("BitsPerComponent"), PDFLib.PDFNumber.of(8));
      dict.set(N("Filter"), N("DCTDecode"));
      dict.set(N("Length"), PDFLib.PDFNumber.of(img.encoded.bytes.length));
      dict.delete(N("DecodeParms"));
      dict.delete(N("DP"));
      dict.delete(N("Decode"));
      ctx.assign(img.ref, PDFLib.PDFRawStream.of(dict, img.encoded.bytes));
      replaced++;
    }

    const out = await session.doc.save({ useObjectStreams: true, addDefaultPage: false });
    return { bytes: out, replaced };
  }

  /** Re-serialise without touching images — sometimes trims a little slack. */
  async function repackOnly(bytes) {
    try {
      const doc = await PDFLib.PDFDocument.load(bytes, {
        ignoreEncryption: true,
        updateMetadata: false,
      });
      if (doc.isEncrypted) return null;
      return await doc.save({ useObjectStreams: true, addDefaultPage: false });
    } catch (e) {
      return null;
    }
  }

  // ---------------------------------------------------------------
  // TIER 2 — rasterization
  // ---------------------------------------------------------------

  async function openRasterSession(bytes) {
    const doc = await pdfjsLib.getDocument({ data: bytes.slice(0) }).promise;
    const pageCount = doc.numPages;
    if (!pageCount) throw new Error("This PDF has no pages to compress.");

    const sizes = [];
    let totalArea = 0;
    for (let i = 1; i <= pageCount; i++) {
      const page = await doc.getPage(i);
      const vp = page.getViewport({ scale: 1 });
      const area = vp.width * vp.height;
      sizes.push({ width: vp.width, height: vp.height, area });
      totalArea += area;
      releasePage(page);
    }
    return { doc, pageCount, sizes, totalArea };
  }

  async function renderPage(session, pageNumber, dpi) {
    const page = await session.doc.getPage(pageNumber);
    let scale = dpi / 72;
    const probe = page.getViewport({ scale });
    scale *= pixelCapScale(probe.width, probe.height);
    const viewport = page.getViewport({ scale });

    // pdf.js writes through a 2D context; a detached DOM canvas is the
    // best-supported target across its builds.
    const canvas = makeCanvas(viewport.width, viewport.height, false);
    const ctx = canvas.getContext("2d", { alpha: false });
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, viewport }).promise;
    releasePage(page);
    return canvas;
  }

  /**
   * Renders a handful of representative pages once, then prices every rung
   * against those cached pixels. Constant cost regardless of page count —
   * the old code paid a full render of EVERY page for EVERY guess.
   */
  async function calibrateRaster(session, onStep) {
    const count = Math.min(CALIBRATION_PAGES, session.pageCount);
    const picks = [];
    for (let i = 0; i < count; i++) {
      // Spread the samples across the document: a cover page alone is a
      // terrible predictor for a 200-page scan.
      picks.push(1 + Math.round((i * (session.pageCount - 1)) / Math.max(1, count - 1)));
    }

    const topDpi = PAGE_LADDER[0].dpi;
    const samples = [];
    let sampleArea = 0;

    for (const pageNumber of picks) {
      const canvas = await renderPage(session, pageNumber, topDpi);
      samples.push({ canvas, pageNumber });
      sampleArea += session.sizes[pageNumber - 1].area;
      if (onStep) onStep(samples.length, count);
      await yieldToUI();
    }

    // Price one rung: sum the encoded bytes of the sample pages.
    const priceRung = async (index) => {
      const rung = PAGE_LADDER[index];
      let total = 0;
      for (const sample of samples) {
        const page = session.sizes[sample.pageNumber - 1];
        let scale = rung.dpi / 72;
        scale *= pixelCapScale(page.width * scale, page.height * scale);
        const scaled = drawScaled(sample.canvas, page.width * scale, page.height * scale);
        const bytes = await encodeJpeg(scaled, rung.q);
        releaseCanvas(scaled);
        total += bytes.length;
      }
      // One yield per rung, not per sample: these are downscales of pixels we
      // already have, so they're cheap compared with a real page render.
      await yieldToUI();
      return total;
    };

    return {
      sampleArea,
      priceRung,
      dispose: () => samples.forEach((s) => releaseCanvas(s.canvas)),
    };
  }

  /** Extrapolates sample bytes to the whole document. */
  function projectSize(sampleBytes, calibration, session) {
    const perArea = sampleBytes / Math.max(1, calibration.sampleArea);
    const overhead = 1200 + 260 * session.pageCount;
    return perArea * session.totalArea + overhead;
  }

  /**
   * Final pass: render every page exactly once at the chosen rung, with a
   * light feedback loop that nudges quality if the running total is drifting
   * away from the byte budget.
   */
  async function rasterizeDocument(session, startIndex, budgetBytes, onProgress) {
    const outDoc = await PDFLib.PDFDocument.create();
    let index = startIndex;
    let written = 0;
    let areaDone = 0;

    for (let i = 1; i <= session.pageCount; i++) {
      const rung = PAGE_LADDER[clampIndex(index, PAGE_LADDER)];
      const page = session.sizes[i - 1];

      const canvas = await renderPage(session, i, rung.dpi);
      const bytes = await encodeJpeg(canvas, rung.q);
      releaseCanvas(canvas);

      const embedded = await outDoc.embedJpg(bytes);
      const outPage = outDoc.addPage([page.width, page.height]);
      outPage.drawImage(embedded, { x: 0, y: 0, width: page.width, height: page.height });

      written += bytes.length;
      areaDone += page.area;

      // Feedback: compare what we've spent against the share of the budget
      // this much of the document was entitled to.
      if (budgetBytes && i < session.pageCount) {
        const entitled = budgetBytes * (areaDone / session.totalArea);
        if (written > entitled * 1.06) {
          index = clampIndex(index + 1, PAGE_LADDER);
        } else if (written < entitled * 0.8 && i < session.pageCount * 0.7) {
          index = clampIndex(Math.max(startIndex - 2, index - 1), PAGE_LADDER);
        }
      }

      if (onProgress) onProgress(i, session.pageCount);
      await yieldToUI();
    }

    const out = await outDoc.save({ useObjectStreams: true, addDefaultPage: false });
    return out;
  }

  // ---------------------------------------------------------------
  // Public API
  // ---------------------------------------------------------------

  function pdfBlob(bytes) {
    return new Blob([bytes], { type: "application/pdf" });
  }

  /**
   * Slider-driven compression. Tries Tier 1 first and only rasterizes if
   * the slider is pushed hard AND image recompression barely helped.
   */
  async function compressPdf(file, sliderValue, onProgress) {
    const original = new Uint8Array(await Shrinkly.utils.readAsArrayBuffer(file));
    const report = (done, total, label) => { if (onProgress) onProgress(done, total, label); };

    const session = await openImageSession(original.slice(0));
    if (session && session.images.length) {
      const rung = IMAGE_LADDER[rungFromSlider(sliderValue, IMAGE_LADDER)];
      report(0, session.images.length, "Recompressing embedded images…");
      await encodeImagesAtRung(session, rung, (d, t) =>
        report(d, t, `Recompressing image ${d} of ${t}…`)
      );
      const saved = await saveImageSession(session);

      if (saved.bytes.byteLength < original.byteLength * 0.97) {
        return {
          blob: pdfBlob(saved.bytes),
          rasterized: false,
          method: "images",
          note: `Recompressed ${saved.replaced} embedded image${saved.replaced === 1 ? "" : "s"} — text and vector graphics are untouched and still selectable.`,
        };
      }
    }

    // Nothing worth recompressing. Try a plain repack before doing anything
    // destructive — a text-only PDF should never be turned into pictures
    // just because the slider was dragged to the right.
    const repacked = await repackOnly(original.slice(0));
    const repackWins = repacked && repacked.byteLength < original.byteLength * 0.97;

    const aggressive = Number(sliderValue) >= 55;
    if (!aggressive) {
      if (repackWins) {
        return {
          blob: pdfBlob(repacked),
          rasterized: false,
          method: "repack",
          note: "Restructured the file's internals. No images needed recompressing, so quality is identical to the original.",
        };
      }
      return {
        blob: pdfBlob(original),
        rasterized: false,
        method: "unchanged",
        note: "This PDF is already tightly packed — there was nothing left to remove without degrading it, so the original was kept.",
      };
    }

    // Aggressive setting on a PDF with no compressible images: rasterize.
    // No calibration pass here — the slider already tells us which rung to
    // use, so every page is rendered exactly once.
    const raster = await openRasterSession(original.slice(0));
    const index = rungFromSlider(sliderValue, PAGE_LADDER);
    const bytes = await rasterizeDocument(raster, index, 0, (d, t) =>
      report(d, t, `Rendering page ${d} of ${t}…`)
    );

    const best = repackWins && repacked.byteLength < bytes.byteLength ? repacked : bytes;
    if (best.byteLength >= original.byteLength) {
      return {
        blob: pdfBlob(original),
        rasterized: false,
        method: "unchanged",
        note: "Every compression route came out larger than the original, so your original file was kept.",
      };
    }
    if (best === repacked) {
      return {
        blob: pdfBlob(repacked),
        rasterized: false,
        method: "repack",
        note: "Restructured the file's internals without touching quality.",
      };
    }
    return {
      blob: pdfBlob(bytes),
      rasterized: true,
      method: "raster",
      note: "This PDF had no recompressible images, so pages were flattened to pictures — text is no longer selectable.",
    };
  }

  /**
   * Size-targeted compression.
   *
   * Strategy: binary-search the image ladder using cheap re-encodes and an
   * arithmetic estimate, verify with one real save, and only fall back to
   * rasterizing if image recompression genuinely cannot get there.
   */
  async function compressPdfToTarget(file, targetBytes, onProgress) {
    const original = new Uint8Array(await Shrinkly.utils.readAsArrayBuffer(file));
    const report = (done, total, label) => { if (onProgress) onProgress(done, total, label); };
    const budget = Math.floor(targetBytes * TARGET_HEADROOM);

    // ---- Tier 1 ----
    const session = await openImageSession(original.slice(0));
    if (session && session.images.length) {
      report(0, 1, "Reading embedded images…");

      // Cheapest rung first tells us whether Tier 1 can reach the target at
      // all, and warms the bitmap cache for every pass after this one.
      const floor = IMAGE_LADDER.length - 1;
      const floorResult = await encodeImagesAtRung(session, IMAGE_LADDER[floor], (d, t) =>
        report(d, t, `Reading image ${d} of ${t}…`)
      );

      if (floorResult.estimate <= targetBytes) {
        // Reachable — now find the HIGHEST quality rung that still fits.
        let lo = 0;
        let hi = floor;
        let bestIndex = floor;
        let passes = 0;
        const maxPasses = Math.ceil(Math.log2(IMAGE_LADDER.length)) + 1;

        while (lo < hi) {
          const mid = Math.floor((lo + hi) / 2);
          passes++;
          report(passes, maxPasses, `Tuning quality (pass ${passes} of ~${maxPasses})…`);
          const result = await encodeImagesAtRung(session, IMAGE_LADDER[mid]);
          if (result.estimate <= budget) {
            bestIndex = mid;
            hi = mid;
          } else {
            lo = mid + 1;
          }
        }

        report(maxPasses, maxPasses, "Writing PDF…");
        if (bestIndex !== floor) await encodeImagesAtRung(session, IMAGE_LADDER[bestIndex]);
        let saved = await saveImageSession(session);

        // The estimate ignores container overhead. If the real file came out
        // just over, step down once rather than declaring failure.
        if (saved.bytes.byteLength > targetBytes && bestIndex < floor) {
          const retry = await openImageSession(original.slice(0));
          if (retry) {
            await encodeImagesAtRung(retry, IMAGE_LADDER[clampIndex(bestIndex + 1, IMAGE_LADDER)]);
            saved = await saveImageSession(retry);
            bestIndex = clampIndex(bestIndex + 1, IMAGE_LADDER);
          }
        }

        if (saved.bytes.byteLength <= targetBytes) {
          return {
            blob: pdfBlob(saved.bytes),
            achieved: true,
            rasterized: false,
            method: "images",
            sliderValue: sliderFromRung(bestIndex, IMAGE_LADDER),
            note: `Hit your target by recompressing ${saved.replaced} embedded image${saved.replaced === 1 ? "" : "s"}. Text and vector graphics are untouched and still selectable.`,
          };
        }
      }
    }

    // ---- Tier 2 ----
    const raster = await openRasterSession(original.slice(0));
    report(0, 1, "Analysing pages…");
    const calibration = await calibrateRaster(raster, (d, t) =>
      report(d, t, `Analysing page ${d} of ${t}…`)
    );

    // Binary-search the page ladder against the cached sample renders.
    let lo = 0;
    let hi = PAGE_LADDER.length - 1;
    let chosen = hi;
    let reachable = false;
    let passes = 0;
    const maxPasses = Math.ceil(Math.log2(PAGE_LADDER.length)) + 1;

    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      passes++;
      report(passes, maxPasses, `Tuning quality (pass ${passes} of ~${maxPasses})…`);
      const projected = projectSize(await calibration.priceRung(mid), calibration, raster);
      if (projected <= budget) {
        chosen = mid;
        reachable = true;
        hi = mid - 1;
      } else {
        lo = mid + 1;
      }
    }

    calibration.dispose();

    const bytes = await rasterizeDocument(
      raster,
      chosen,
      reachable ? budget : 0,
      (d, t) => report(d, t, `Rendering page ${d} of ${t}…`)
    );

    if (bytes.byteLength >= original.byteLength) {
      return {
        blob: pdfBlob(original),
        achieved: false,
        rasterized: false,
        method: "unchanged",
        sliderValue: 100,
        note: "This PDF can't be made smaller in the browser without destroying it — your original file was kept.",
      };
    }

    const achieved = bytes.byteLength <= targetBytes;
    return {
      blob: pdfBlob(bytes),
      achieved,
      rasterized: true,
      method: "raster",
      sliderValue: sliderFromRung(chosen, PAGE_LADDER),
      note: achieved
        ? "Reaching this size meant flattening pages to images, so text is no longer selectable. Try a slightly larger target to keep text intact."
        : `The smallest this file gets in the browser is ${Shrinkly.utils.humanSize(bytes.byteLength)}, even with pages flattened to images.`,
    };
  }

  return { compressPdf, compressPdfToTarget };
})();
