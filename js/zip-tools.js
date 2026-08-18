/**
 * zip-tools.js — everything that goes through JSZip:
 *   - generic archiving for file types with no specialized in-browser
 *     compressor (this is the same "wrap it in a zip" fallback the spec
 *     describes for arbitrary files)
 *   - DOCX/PPTX/XLSX: these are themselves zip packages, so we open them,
 *     recompress the embedded raster images, and repack
 *   - bundling multiple compression results into one "Download all" zip
 *
 * Requires JSZip to be loaded on the page (see index.html).
 */
Shrinkly.zipTools = (() => {

  const OFFICE_MEDIA_PREFIXES = ["word/media/", "ppt/media/", "xl/media/"];
  const RECOMPRESSIBLE_MEDIA_EXTS = new Set(["png", "jpg", "jpeg"]);

  /** Wraps a single file in a ZIP archive (the generic fallback). */
  async function archiveFile(file) {
    const zip = new JSZip();
    const buf = await Shrinkly.utils.readAsArrayBuffer(file);
    zip.file(file.name, buf);
    const blob = await zip.generateAsync({ type: "blob", compression: "DEFLATE", compressionOptions: { level: 9 } });
    return { blob, outExt: "zip" };
  }

  /**
   * Recompresses embedded PNG/JPEG images inside a DOCX/PPTX/XLSX and
   * repacks the OOXML zip. Non-image parts pass through untouched.
   */
  async function compressOffice(file, sliderValue) {
    const buf = await Shrinkly.utils.readAsArrayBuffer(file);
    const inZip = await JSZip.loadAsync(buf);
    const outZip = new JSZip();

    const entries = Object.keys(inZip.files);
    for (const path of entries) {
      const entry = inZip.files[path];
      if (entry.dir) {
        outZip.folder(path);
        continue;
      }

      const isMedia = OFFICE_MEDIA_PREFIXES.some((p) => path.startsWith(p));
      const ext = Shrinkly.utils.extOf(path);

      if (isMedia && RECOMPRESSIBLE_MEDIA_EXTS.has(ext)) {
        try {
          const data = await entry.async("blob");
          const recompressed = await Shrinkly.imageCompressor.recompressBlob(data, ext, sliderValue);

          // recompressBlob returns null when the format can't be safely
          // re-encoded (e.g. WEBP without browser encode support) — keep
          // the original bytes rather than drop the image.
          if (recompressed && recompressed.outExt === ext && recompressed.blob.size < data.size) {
            outZip.file(path, await recompressed.blob.arrayBuffer());
            continue;
          }
          // Recompression didn't help, wasn't possible, or (defensively)
          // would have changed the extension — keep the original bytes.
          // Renaming a media part breaks the OOXML content-type/relationship
          // references that point at it by exact filename.
          outZip.file(path, await entry.async("arraybuffer"));
          continue;
        } catch (e) {
          // If anything about this image fails, keep it untouched rather
          // than risk a corrupt document.
          outZip.file(path, await entry.async("arraybuffer"));
          continue;
        }
      }

      outZip.file(path, await entry.async("arraybuffer"));
    }

    const outBytes = await outZip.generateAsync({ type: "arraybuffer", compression: "DEFLATE", compressionOptions: { level: 9 } });

    if (outBytes.byteLength >= buf.byteLength) {
      return { blob: new Blob([buf]), outExt: Shrinkly.utils.extOf(file.name), unchanged: true };
    }

    return { blob: new Blob([outBytes]), outExt: Shrinkly.utils.extOf(file.name) };
  }

  /** Bundles multiple {filename, blob} results into one "Download all" zip. */
  async function bundleResults(results) {
    const zip = new JSZip();
    const usedNames = new Set();

    for (const r of results) {
      let name = r.downloadFilename;
      // Guard against duplicate names across a batch.
      let counter = 1;
      const base = Shrinkly.utils.baseName(name);
      const ext = Shrinkly.utils.extOf(name);
      while (usedNames.has(name)) {
        name = `${base} (${counter}).${ext}`;
        counter++;
      }
      usedNames.add(name);
      zip.file(name, await r.blob.arrayBuffer());
    }

    return zip.generateAsync({ type: "blob", compression: "DEFLATE", compressionOptions: { level: 9 } });
  }

  return { archiveFile, compressOffice, bundleResults };
})();
