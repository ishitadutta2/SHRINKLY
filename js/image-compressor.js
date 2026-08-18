/**
 * image-compressor.js — recompresses JPG/PNG/WEBP entirely in the browser
 * using the Canvas API. No upload, no server.
 *
 * Design:
 *  - `prepare(file)` decodes the image once and detects transparency —
 *    call this when a file is added to the queue.
 *  - `encode(prepared, sliderValue)` re-encodes from the cached canvas on
 *    every slider move, so the live size estimate is cheap (no re-decode).
 *
 * Slider semantics (0–100, matches the "Low ── High" Compression control):
 *   0   = highest quality, least size reduction
 *   100 = smallest file, most aggressive quality/resolution trade-off
 */
Shrinkly.imageCompressor = (() => {

  let webpEncodeSupported = null; // cached feature-detection result

  function detectWebPEncodeSupport() {
    if (webpEncodeSupported !== null) return Promise.resolve(webpEncodeSupported);
    return new Promise((resolve) => {
      const c = document.createElement("canvas");
      c.width = 1;
      c.height = 1;
      c.toBlob((blob) => {
        webpEncodeSupported = !!blob && blob.type === "image/webp";
        resolve(webpEncodeSupported);
      }, "image/webp");
    });
  }

  /** Quality (0.1–1.0) from the compression slider. */
  function qualityFromSlider(sliderValue) {
    const q = 1 - (sliderValue / 100) * 0.75;
    return Math.max(0.12, Math.min(1, q));
  }

  /** Downscale factor (0.55–1.0) — only kicks in past the slider midpoint. */
  function scaleFromSlider(sliderValue) {
    if (sliderValue <= 60) return 1.0;
    const t = (sliderValue - 60) / 40; // 0..1 across the 60..100 range
    return 1.0 - t * 0.45;
  }

  /**
   * Decodes the file once, draws it to an offscreen canvas at full
   * resolution, and checks for an alpha channel. Returns everything
   * `encode()` needs to run repeatedly without re-decoding.
   */
  async function prepare(file) {
    const { img, url } = await Shrinkly.utils.loadImage(file);
    const canvas = document.createElement("canvas");
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    const ctx = canvas.getContext("2d");
    ctx.drawImage(img, 0, 0);
    URL.revokeObjectURL(url);

    const ext = Shrinkly.utils.extOf(file.name);
    const canHaveAlpha = ext === "png" || ext === "webp";
    // Default to "assume transparent" for formats that support alpha — if
    // detection fails below, we'd rather keep a (larger) lossless PNG than
    // silently flatten real transparency to a solid background.
    let hasAlpha = canHaveAlpha;
    try {
      if (canHaveAlpha) {
        hasAlpha = false;
        const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
        for (let i = 3; i < data.length; i += 4 * 37) { // sample, don't scan every pixel
          if (data[i] < 255) { hasAlpha = true; break; }
        }
      }
    } catch (e) {
      // getImageData can throw (huge canvas, tainted canvas, etc.) — fail
      // safe by keeping the conservative "assume transparent" default set above.
      hasAlpha = canHaveAlpha;
    }

    await detectWebPEncodeSupport();

    return {
      canvas,
      hasAlpha,
      originalExt: ext,
      width: canvas.width,
      height: canvas.height,
      originalSize: file.size,
      previewURL: thumbnailFromCanvas(canvas),
    };
  }

  /** Small JPEG data URL for before/after preview thumbnails. */
  function thumbnailFromCanvas(sourceCanvas, maxDim = 200) {
    const ratio = Math.min(1, maxDim / Math.max(sourceCanvas.width, sourceCanvas.height));
    const w = Math.max(1, Math.round(sourceCanvas.width * ratio));
    const h = Math.max(1, Math.round(sourceCanvas.height * ratio));
    const c = document.createElement("canvas");
    c.width = w;
    c.height = h;
    const ctx = c.getContext("2d");
    // Checkerboard-free flatten for transparent images in the preview only.
    ctx.fillStyle = "#1e2731";
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(sourceCanvas, 0, 0, w, h);
    return c.toDataURL("image/jpeg", 0.72);
  }

  /** Same as above, but decodes a Blob first (used for the "after" preview). */
  function thumbnailFromBlob(blob, maxDim = 200) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => {
        const c = document.createElement("canvas");
        const ratio = Math.min(1, maxDim / Math.max(img.naturalWidth, img.naturalHeight));
        c.width = Math.max(1, Math.round(img.naturalWidth * ratio));
        c.height = Math.max(1, Math.round(img.naturalHeight * ratio));
        const ctx = c.getContext("2d");
        ctx.fillStyle = "#1e2731";
        ctx.fillRect(0, 0, c.width, c.height);
        ctx.drawImage(img, 0, 0, c.width, c.height);
        URL.revokeObjectURL(url);
        resolve(c.toDataURL("image/jpeg", 0.72));
      };
      img.onerror = (e) => { URL.revokeObjectURL(url); reject(e); };
      img.src = url;
    });
  }

  function scaledCanvas(sourceCanvas, scale) {
    if (scale >= 0.999) return sourceCanvas;
    const w = Math.max(1, Math.round(sourceCanvas.width * scale));
    const h = Math.max(1, Math.round(sourceCanvas.height * scale));
    const c = document.createElement("canvas");
    c.width = w;
    c.height = h;
    c.getContext("2d").drawImage(sourceCanvas, 0, 0, w, h);
    return c;
  }

  function canvasToBlob(canvas, mime, quality) {
    return new Promise((resolve, reject) => {
      canvas.toBlob((blob) => {
        if (blob) resolve(blob);
        else reject(new Error("Canvas encoding failed"));
      }, mime, quality);
    });
  }

  /**
   * Encodes the prepared image at the given slider position.
   * Returns { blob, outExt }.
   */
  async function encode(prepared, sliderValue) {
    const quality = qualityFromSlider(sliderValue);
    const scale = scaleFromSlider(sliderValue);
    const canvas = scaledCanvas(prepared.canvas, scale);

    if (prepared.hasAlpha) {
      // Prefer lossy WEBP (keeps alpha, much smaller) when the browser
      // supports encoding it; otherwise fall back to lossless PNG with
      // just the resolution trade-off applied.
      if (webpEncodeSupported) {
        const blob = await canvasToBlob(canvas, "image/webp", quality);
        return { blob, outExt: "webp" };
      }
      const blob = await canvasToBlob(canvas, "image/png");
      return { blob, outExt: "png" };
    }

    if (prepared.originalExt === "webp" && webpEncodeSupported) {
      const blob = await canvasToBlob(canvas, "image/webp", quality);
      return { blob, outExt: "webp" };
    }

    // Opaque JPEG/PNG/WEBP-without-alpha all compress well as JPEG.
    const blob = await canvasToBlob(canvas, "image/jpeg", quality);
    return { blob, outExt: "jpg" };
  }

  /**
   * Same as encode(), but never changes the output format — always
   * re-encodes to the SAME extension it started with. `encode()` converts
   * opaque PNGs to JPEG for better standalone compression, which is fine
   * for a downloaded image but NOT safe inside a DOCX/PPTX/XLSX package:
   * renaming an embedded media file breaks the OOXML content-type
   * declarations and relationship references that point at it by exact
   * filename, and can make the document fail to open ("needs repair").
   * Returns null if the format can't be safely re-encoded at all (e.g.
   * WEBP on a browser that can't encode WEBP) — caller should keep the
   * original bytes in that case.
   */
  async function encodeSameFormat(prepared, sliderValue) {
    const quality = qualityFromSlider(sliderValue);
    const scale = scaleFromSlider(sliderValue);
    const canvas = scaledCanvas(prepared.canvas, scale);
    const ext = prepared.originalExt;

    if (ext === "jpg" || ext === "jpeg") {
      const blob = await canvasToBlob(canvas, "image/jpeg", quality);
      return { blob, outExt: ext };
    }
    if (ext === "png") {
      // PNG is lossless in Canvas — only the resolution trade-off applies.
      const blob = await canvasToBlob(canvas, "image/png");
      return { blob, outExt: "png" };
    }
    if (ext === "webp") {
      if (!webpEncodeSupported) return null;
      const blob = await canvasToBlob(canvas, "image/webp", quality);
      return { blob, outExt: "webp" };
    }
    return null;
  }

  /**
   * One-shot recompress for a raw image Blob (used by zip-tools.js when
   * recompressing images embedded inside DOCX/PPTX/XLSX packages) —
   * decodes, encodes once, no caching, since each embedded image is only
   * touched a single time. Always preserves the original format/extension
   * — see encodeSameFormat() above for why.
   */
  async function recompressBlob(blob, ext, sliderValue) {
    // Zip entries come back with no reliable MIME type — set it explicitly
    // from the file extension so the browser's image decoder doesn't have
    // to guess.
    const mime = ext === "png" ? "image/png" : ext === "webp" ? "image/webp" : "image/jpeg";
    const prepared = await prepare(new File([blob], `embedded.${ext}`, { type: mime }));
    return encodeSameFormat(prepared, sliderValue);
  }

  return { prepare, encode, recompressBlob, thumbnailFromBlob };
})();
