/**
 * utils.js — shared helpers: byte formatting, extension/category detection.
 * No dependencies. Loaded first.
 */

const Shrinkly = window.Shrinkly || {};
window.Shrinkly = Shrinkly;

Shrinkly.utils = (() => {

  /** File extension categories this app knows how to compress in-browser. */
  const IMAGE_EXTS = new Set(["jpg", "jpeg", "png", "webp"]);
  const NO_RECODE_IMAGE_EXTS = new Set(["gif", "bmp", "tiff", "tif"]); // real images, but not safely
                                                                        // re-encodable in-browser
                                                                        // (animation / no decoder) — archived instead
  const PDF_EXTS = new Set(["pdf"]);
  const OFFICE_EXTS = new Set(["docx", "pptx", "xlsx"]);
  const VIDEO_EXTS = new Set(["mp4", "mov", "mkv", "avi", "webm"]);

  function extOf(filename) {
    const parts = filename.toLowerCase().split(".");
    return parts.length > 1 ? parts.pop() : "";
  }

  /**
   * Returns one of: "image", "pdf", "office", "video", "generic".
   * "video" and the no-recode image types still resolve here for labeling,
   * but the compressor routes them to the generic archiver — see compressor.js.
   */
  function detectCategory(filename) {
    const ext = extOf(filename);
    if (IMAGE_EXTS.has(ext)) return "image";
    if (PDF_EXTS.has(ext)) return "pdf";
    if (OFFICE_EXTS.has(ext)) return "office";
    if (VIDEO_EXTS.has(ext)) return "video";
    if (NO_RECODE_IMAGE_EXTS.has(ext)) return "image-static";
    return "generic";
  }

  function humanSize(bytes) {
    if (bytes === 0) return "0 B";
    const units = ["B", "KB", "MB", "GB"];
    let i = 0;
    let n = bytes;
    while (n >= 1024 && i < units.length - 1) {
      n /= 1024;
      i++;
    }
    const decimals = i === 0 ? 0 : 1;
    return `${n.toFixed(decimals)} ${units[i]}`;
  }

  function extLabel(filename) {
    const ext = extOf(filename);
    return ext ? ext.toUpperCase().slice(0, 4) : "FILE";
  }

  function baseName(filename) {
    const idx = filename.lastIndexOf(".");
    return idx > 0 ? filename.slice(0, idx) : filename;
  }

  function categoryLabel(category) {
    return {
      image: "Image",
      pdf: "PDF",
      office: "Office document",
      video: "Video",
      "image-static": "Image (archived, not recompressed)",
      generic: "Will be archived",
    }[category] || category;
  }

  /** Reads a File as an ArrayBuffer, promise-based. */
  function readAsArrayBuffer(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error);
      reader.readAsArrayBuffer(file);
    });
  }

  /** Reads a File/Blob as a data URL, promise-based. */
  function readAsDataURL(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(file);
    });
  }

  /** Loads an HTMLImageElement from a File/Blob. Caller must revoke the URL. */
  function loadImage(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => resolve({ img, url });
      img.onerror = (e) => {
        URL.revokeObjectURL(url);
        reject(e);
      };
      img.src = url;
    });
  }

  /** Parses a target-size input ("5", unit "MB") into bytes, or null if invalid. */
  function parseSizeInput(valueStr, unit) {
    const n = parseFloat(valueStr);
    if (!isFinite(n) || n <= 0) return null;
    const mult = unit === "KB" ? 1024 : unit === "GB" ? 1024 * 1024 * 1024 : 1024 * 1024;
    return Math.round(n * mult);
  }

  function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    // Give the browser a tick to start the download before revoking.
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }

  return {
    extOf,
    detectCategory,
    humanSize,
    extLabel,
    baseName,
    categoryLabel,
    readAsArrayBuffer,
    readAsDataURL,
    loadImage,
    parseSizeInput,
    downloadBlob,
    IMAGE_EXTS,
    NO_RECODE_IMAGE_EXTS,
    PDF_EXTS,
    OFFICE_EXTS,
    VIDEO_EXTS,
  };
})();
