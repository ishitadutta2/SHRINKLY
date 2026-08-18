/**
 * pdf-tools.js — compresses a PDF entirely in the browser.
 *
 * Approach: render each page with pdf.js onto a canvas at a resolution
 * tied to the compression slider, re-encode that canvas as a JPEG, and
 * rebuild a new PDF (pdf-lib) from the images. This is the same technique
 * most browser-only PDF compressors use, and it's what makes large,
 * image-heavy PDFs (scans, slide exports) shrink dramatically.
 *
 * Trade-off, stated plainly: the output is a page-image PDF — text is no
 * longer selectable/searchable. For a PDF that's already mostly text and
 * vector content with few/no images, this can end up LARGER than the
 * original; compressPdf() detects that and returns the original bytes
 * instead (see the safety check at the end).
 *
 * Requires pdfjsLib and PDFLib to be loaded on the page (see index.html).
 */
Shrinkly.pdfTools = (() => {

  /** Render DPI-equivalent scale from the compression slider (0–100). */
  function scaleFromSlider(sliderValue) {
    // 0   -> 2.0x  (crisp, larger)
    // 50  -> 1.35x
    // 100 -> 0.85x (soft, smallest)
    const t = sliderValue / 100;
    return 2.0 - t * 1.15;
  }

  function qualityFromSlider(sliderValue) {
    const q = 1 - (sliderValue / 100) * 0.65;
    return Math.max(0.35, Math.min(0.92, q));
  }

  async function compressPdf(file, sliderValue, onProgress) {
    const originalBytes = await Shrinkly.utils.readAsArrayBuffer(file);

    const loadingTask = pdfjsLib.getDocument({ data: originalBytes.slice(0) });
    const pdfDoc = await loadingTask.promise;
    const pageCount = pdfDoc.numPages;

    if (!pageCount || pageCount < 1) {
      throw new Error("This PDF has no pages to compress.");
    }

    const scale = scaleFromSlider(sliderValue);
    const quality = qualityFromSlider(sliderValue);

    const outDoc = await PDFLib.PDFDocument.create();

    for (let i = 1; i <= pageCount; i++) {
      const page = await pdfDoc.getPage(i);
      const viewport = page.getViewport({ scale });

      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(viewport.width));
      canvas.height = Math.max(1, Math.round(viewport.height));
      const ctx = canvas.getContext("2d");
      // PDFs can have transparent regions; flatten onto white like paper.
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      await page.render({ canvasContext: ctx, viewport }).promise;

      const jpegDataUrl = canvas.toDataURL("image/jpeg", quality);
      const jpegBytes = dataUrlToBytes(jpegDataUrl);
      const jpegImage = await outDoc.embedJpg(jpegBytes);

      // Keep the page's original physical size (in points) so the
      // compressed PDF prints/displays at the same dimensions.
      const originalViewport = page.getViewport({ scale: 1 });
      const outPage = outDoc.addPage([originalViewport.width, originalViewport.height]);
      outPage.drawImage(jpegImage, {
        x: 0,
        y: 0,
        width: originalViewport.width,
        height: originalViewport.height,
      });

      if (onProgress) onProgress(i, pageCount);

      // Free canvas memory before the next page.
      canvas.width = 0;
      canvas.height = 0;
    }

    const outBytes = await outDoc.save();

    // Safety net: never hand back something bigger than the original —
    // text-heavy / vector-heavy PDFs sometimes don't shrink this way.
    if (outBytes.byteLength >= originalBytes.byteLength) {
      return { blob: new Blob([originalBytes], { type: "application/pdf" }), rasterized: false };
    }

    return { blob: new Blob([outBytes], { type: "application/pdf" }), rasterized: true };
  }

  function dataUrlToBytes(dataUrl) {
    const base64 = dataUrl.split(",")[1];
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  return { compressPdf };
})();
