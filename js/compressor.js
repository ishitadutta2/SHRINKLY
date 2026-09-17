/**
 * compressor.js — the "automatic detection" router described in the spec.
 * Given a queued file and a slider position, picks the right engine and
 * returns a uniform result shape the UI can render without caring which
 * engine ran.
 */
Shrinkly.compressor = (() => {

  function finalize(file, blob, outExt, note) {
    const currentExt = Shrinkly.utils.extOf(file.name);
    const downloadFilename = outExt === currentExt
      ? file.name
      : `${Shrinkly.utils.baseName(file.name)}.${outExt}`;

    const originalSize = file.size;
    const compressedSize = blob.size;
    const savedBytes = Math.max(0, originalSize - compressedSize);
    const reductionPct = originalSize ? Math.round((savedBytes / originalSize) * 1000) / 10 : 0;

    return {
      blob,
      downloadFilename,
      originalSize,
      compressedSize,
      savedBytes,
      reductionPct,
      note: note || null,
    };
  }

  async function compressJob(job, sliderValue, onProgress) {
    const { file, category } = job;

    switch (category) {
      case "image": {
        const prepared = job.prepared || await Shrinkly.imageCompressor.prepare(file);
        const { blob, outExt } = await Shrinkly.imageCompressor.encode(prepared, sliderValue);
        return finalize(file, blob, outExt);
      }

      case "pdf": {
        // pdf-tools now reports its own note, because which strategy it used
        // (image recompression vs. rasterizing vs. leaving it alone) is the
        // single most useful thing to tell the user about a compressed PDF.
        const { blob, note } = await Shrinkly.pdfTools.compressPdf(file, sliderValue, onProgress);
        return finalize(file, blob, "pdf", note);
      }

      case "office": {
        const { blob, outExt, unchanged } = await Shrinkly.zipTools.compressOffice(file, sliderValue);
        const note = unchanged ? "No embedded images we could shrink further — kept as-is." : null;
        return finalize(file, blob, outExt, note);
      }

      case "video": {
        const { blob, outExt } = await Shrinkly.zipTools.archiveFile(file);
        return finalize(file, blob, outExt, "Video re-encoding needs a server or WebAssembly encoder — this browser-only build archives the file instead of shrinking it.");
      }

      case "image-static": {
        const { blob, outExt } = await Shrinkly.zipTools.archiveFile(file);
        return finalize(file, blob, outExt, "Animated GIFs, BMP, and TIFF are archived rather than recompressed here, so nothing breaks.");
      }

      case "generic":
      default: {
        const { blob, outExt } = await Shrinkly.zipTools.archiveFile(file);
        return finalize(file, blob, outExt, "No specialized in-browser compressor for this file type — archived with maximum zip compression.");
      }
    }
  }

  // -----------------------------------------------------------------
  // Smart Compression — quick, cheap analysis that suggests a slider
  // position instead of making the user guess. Never runs the full
  // compression itself, just enough inspection to reason about it.
  // -----------------------------------------------------------------
  async function analyzeJob(job) {
    const { file, category } = job;

    if (category === "image" && job.prepared) {
      const { width, height, originalSize } = job.prepared;
      const bytesPerPixel = originalSize / Math.max(1, width * height);

      if (bytesPerPixel > 3) {
        return { sliderValue: 45, reason: "This image is barely compressed (looks like a raw screenshot or bitmap) — a moderate setting will cut it down a lot without visible loss." };
      }
      if (originalSize > 4 * 1024 * 1024) {
        return { sliderValue: 70, reason: "Large photo — higher compression is recommended." };
      }
      if (originalSize < 300 * 1024) {
        return { sliderValue: 25, reason: "Already fairly small — light compression preserves quality." };
      }
      return { sliderValue: 55, reason: "A balanced setting fits this image well." };
    }

    if (category === "pdf") {
      let doc = null;
      try {
        const buf = await Shrinkly.utils.readAsArrayBuffer(file);
        doc = await pdfjsLib.getDocument({ data: buf }).promise;
        const pageCount = Math.max(1, doc.numPages);
        const avgBytesPerPage = file.size / pageCount;

        if (avgBytesPerPage > 400 * 1024) {
          return { sliderValue: 70, reason: `Looks image-heavy (~${Shrinkly.utils.humanSize(avgBytesPerPage)}/page — scans or large graphics) — aggressive compression should shrink this a lot.` };
        }
        if (avgBytesPerPage < 60 * 1024) {
          return { sliderValue: 20, reason: "Mostly text — this PDF is likely already compact, so compression may not help much." };
        }
        return { sliderValue: 45, reason: "A balanced setting fits this PDF well." };
      } catch (e) {
        return null;
      } finally {
        // pdf.js holds a worker port and a page cache open until told not to.
        if (doc) { try { await doc.destroy(); } catch (e) { /* ignore */ } }
      }
    }

    if (category === "office") {
      try {
        const buf = await Shrinkly.utils.readAsArrayBuffer(file);
        const zip = await JSZip.loadAsync(buf);
        let mediaBytes = 0;
        const mediaPrefixes = ["word/media/", "ppt/media/", "xl/media/"];
        for (const path of Object.keys(zip.files)) {
          if (mediaPrefixes.some((p) => path.startsWith(p))) {
            const meta = zip.files[path];
            // _data.uncompressedSize is JSZip-internal but reliable across versions in browsers.
            mediaBytes += (meta._data && meta._data.uncompressedSize) || 0;
          }
        }
        const ratio = file.size ? mediaBytes / file.size : 0;

        if (ratio > 0.5) {
          return { sliderValue: 70, reason: "Most of this file's size comes from embedded images — high compression will help a lot." };
        }
        if (ratio < 0.1) {
          return { sliderValue: 25, reason: "Not much embedded image data here — savings will be limited." };
        }
        return { sliderValue: 45, reason: "A balanced setting fits this document well." };
      } catch (e) {
        return null;
      }
    }

    return null; // video / image-static / generic have no tunable setting
  }

  // -----------------------------------------------------------------
  // Target File Size
  //
  // PDFs get a dedicated path. The generic binary search below re-runs the
  // whole compressor for every guess, which for a PDF meant re-rendering
  // every page up to four times — the reason "aim for this size" used to
  // crawl. Shrinkly.pdfTools does its own search internally against cached,
  // already-decoded pixels, so it renders the document once.
  // -----------------------------------------------------------------
  async function searchTargetSize(job, targetBytes, onProgress) {
    if (targetBytes >= job.file.size) {
      const result = finalize(
        job.file,
        job.file,
        Shrinkly.utils.extOf(job.file.name),
        "Target is already at or above the original file size — nothing to compress. Here's your original file."
      );
      return { achieved: true, note: null, result, sliderValue: job.sliderValue, searched: false };
    }

    if (job.category === "pdf") {
      const outcome = await Shrinkly.pdfTools.compressPdfToTarget(job.file, targetBytes, onProgress);
      const result = finalize(job.file, outcome.blob, "pdf", outcome.note);
      return {
        achieved: outcome.achieved,
        note: outcome.note,
        result,
        sliderValue: outcome.sliderValue,
      };
    }

    const maxIterations = job.category === "image" ? 7 : 4;
    // Total tryValue() calls that can ever happen: 1 initial call at
    // slider=100, plus at most (maxIterations - 1) more inside the loop
    // below — i.e. exactly maxIterations, never maxIterations + 1.
    const totalPasses = maxIterations;
    let pass = 0;

    const tryValue = async (v) => {
      pass++;
      if (onProgress) onProgress(pass, totalPasses, `Searching… pass ${pass} of ${totalPasses}`);
      return compressJob(job, v);
    };

    const maxResult = await tryValue(100);
    if (maxResult.compressedSize > targetBytes) {
      return {
        achieved: false,
        note: `Even maximum compression only reaches ${formatSize(maxResult.compressedSize)} — that's the smallest this file can get in this build.`,
        result: maxResult,
        sliderValue: 100,
      };
    }

    let lo = 0, hi = 100;
    let best = { sliderValue: 100, result: maxResult };

    for (let i = 0; i < maxIterations - 1; i++) {
      if (lo >= hi) break;
      const mid = Math.round((lo + hi) / 2);
      if (mid === hi) break;
      const midResult = await tryValue(mid);
      if (midResult.compressedSize <= targetBytes) {
        hi = mid;
        best = { sliderValue: mid, result: midResult };
      } else {
        lo = mid + 1;
      }
    }

    return { achieved: true, note: null, result: best.result, sliderValue: best.sliderValue };
  }

  function formatSize(bytes) {
    return Shrinkly.utils.humanSize(bytes);
  }

  return { compressJob, analyzeJob, searchTargetSize };
})();
