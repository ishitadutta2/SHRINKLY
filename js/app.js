/**
 * app.js — wires up the UI: dropzone, per-file cards with a live
 * compression slider, and results. All state lives in the `jobs` array;
 * everything else is DOM rendering off of it.
 */
(() => {
  "use strict";

  // pdf.js needs to know where its worker script lives — same version/CDN
  // as the main library loaded in index.html.
  if (window.pdfjsLib) {
    pdfjsLib.GlobalWorkerOptions.workerSrc =
      "https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/legacy/build/pdf.worker.min.js";
  }

  const { humanSize, extLabel, categoryLabel, detectCategory, downloadBlob } = Shrinkly.utils;

  const dropzone = document.getElementById("dropzone");
  const fileInput = document.getElementById("fileInput");
  const chooseFileBtn = document.getElementById("chooseFileBtn");
  const addMoreBtn = document.getElementById("addMoreBtn");
  const compressAllBtn = document.getElementById("compressAllBtn");

  const queueSection = document.getElementById("queueSection");
  const fileCards = document.getElementById("fileCards");
  const fileCount = document.getElementById("fileCount");

  const batchBar = document.getElementById("batchBar");
  const downloadAllBtn = document.getElementById("downloadAllBtn");

  /** @type {Array<Object>} */
  let jobs = [];
  let jobSeq = 0;
  const estimateTimers = new Map(); // jobId -> setTimeout handle

  const CATEGORY_NOTES = {
    video: "Video needs a server or WebAssembly encoder to re-encode. This build archives it into a .zip instead of shrinking it.",
    "image-static": "Animated GIFs, BMP, and TIFF are archived rather than recompressed, so animation and quality aren't broken.",
    generic: "No specialized in-browser compressor for this file type — it'll be archived with maximum zip compression.",
  };

  const SLIDER_CATEGORIES = new Set(["image", "pdf", "office"]);
  const LIVE_ESTIMATE_CATEGORIES = new Set(["image"]);

  // ---------------------------------------------------------------
  // Dropzone interactions
  // ---------------------------------------------------------------
  chooseFileBtn.addEventListener("click", (e) => { e.stopPropagation(); fileInput.click(); });
  dropzone.addEventListener("click", () => fileInput.click());
  addMoreBtn.addEventListener("click", () => fileInput.click());

  ["dragenter", "dragover"].forEach((evt) =>
    dropzone.addEventListener(evt, (e) => {
      e.preventDefault();
      dropzone.classList.add("drag-over");
    })
  );
  ["dragleave", "drop"].forEach((evt) =>
    dropzone.addEventListener(evt, (e) => {
      e.preventDefault();
      dropzone.classList.remove("drag-over");
    })
  );
  dropzone.addEventListener("drop", (e) => {
    if (e.dataTransfer.files.length) addFiles(e.dataTransfer.files);
  });

  fileInput.addEventListener("change", () => {
    if (fileInput.files.length) addFiles(fileInput.files);
    fileInput.value = "";
  });

  // ---------------------------------------------------------------
  // Queue management
  // ---------------------------------------------------------------
  function addFiles(fileListObj) {
    for (const file of fileListObj) {
      if (!file.name || file.size === 0) continue;
      const category = detectCategory(file.name);
      const job = {
        id: `f${++jobSeq}`,
        file,
        category,
        sliderValue: 60,
        status: "queued", // queued -> preparing -> ready -> compressing -> done | error
        prepared: null,
        result: null,
        error: null,
        recommendation: null,       // { sliderValue, reason } from Smart Compression
        recommendationApplied: false,
        previewAfterURL: null,      // updates live as the slider moves (images only)
        targetValue: "",
        targetUnit: "MB",
        targetStatus: "idle",       // idle -> searching -> done | error
        targetNote: null,
        targetProgressText: "",
        compressProgressText: "",
        activeOperation: null, // 'compress' | 'targetSearch' | null — distinguishes which async op owns the "compressing" status, so each operation's progress UI only shows for its own operation
      };
      jobs.push(job);

      if (category === "image") {
        job.status = "preparing";
        Shrinkly.imageCompressor.prepare(file)
          .then((prepared) => {
            job.prepared = prepared;
            job.status = "ready";
            renderAll();
            scheduleEstimate(job);
            runAnalysis(job);
          })
          .catch((err) => {
            console.error(err);
            job.status = "error";
            job.error = "Couldn't read this image — it may be corrupted or in an unsupported format.";
            renderAll();
          });
      } else {
        job.status = "ready";
        if (SLIDER_CATEGORIES.has(category)) runAnalysis(job);
      }
    }
    renderAll();
    queueSection.classList.remove("hidden");
  }

  function removeJob(id) {
    clearTimeout(estimateTimers.get(id));
    estimateTimers.delete(id);
    jobs = jobs.filter((j) => j.id !== id);
    if (jobs.length === 0) {
      queueSection.classList.add("hidden");
    }
    renderAll();
  }

  // ---------------------------------------------------------------
  // Rendering
  // ---------------------------------------------------------------
  // A full re-render (jobs.map(renderCard).join("")) happens whenever a
  // background task resolves — e.g. a Smart Compression recommendation for
  // one card can land while the user is mid-keystroke typing a target size,
  // or dragging the compression slider, on a DIFFERENT card. Since innerHTML
  // replace tears down and rebuilds every interactive element, that
  // interaction would otherwise be silently interrupted. Save/restore
  // focus (and, for text inputs, cursor position) around the rebuild.
  //
  // Note on the slider case specifically: if the user has an actual mouse
  // button held down mid-drag, the browser's pointer-capture for that
  // gesture is tied to the exact DOM node and is NOT recoverable via JS
  // once that node is destroyed — no restore-after-rebuild can fix an
  // already-in-flight drag gesture. What this DOES fully fix: keyboard
  // interaction (arrow-key nudging) continues working, and the user never
  // silently loses focus outright — worst case with an interrupted mouse
  // drag, the freshly-rebuilt slider is still correctly focused and
  // showing the right value, ready for their very next input.
  const FOCUS_PRESERVE_SELECTOR = ".target-input, .compression-slider, .target-unit";

  function renderAll() {
    const active = document.activeElement;
    let restore = null;
    if (active && fileCards.contains(active) && active.matches(FOCUS_PRESERVE_SELECTOR)) {
      restore = {
        id: active.dataset.id,
        selector: active.classList.contains("target-input") ? ".target-input"
          : active.classList.contains("compression-slider") ? ".compression-slider"
          : ".target-unit",
        start: typeof active.selectionStart === "number" ? active.selectionStart : null,
        end: typeof active.selectionEnd === "number" ? active.selectionEnd : null,
      };
    }

    fileCount.textContent = `${jobs.length} file${jobs.length === 1 ? "" : "s"}`;
    fileCards.innerHTML = jobs.map(renderCard).join("");
    updateBatchBar();

    if (restore) {
      const el = fileCards.querySelector(`${restore.selector}[data-id="${restore.id}"]`);
      if (el) {
        el.focus();
        if (restore.start !== null) {
          try { el.setSelectionRange(restore.start, restore.end); } catch (e) { /* no-op — not all input types support this */ }
        }
      }
    }
  }

  // Escapes a string for safe interpolation into innerHTML — in EITHER a
  // text-node context or an attribute-value context (e.g. title="...").
  // A textContent->innerHTML round-trip only escapes &, <, > (sufficient
  // for text nodes) but leaves " unescaped, which is unsafe for attribute
  // contexts: a filename containing a literal " (a valid character on
  // Linux/macOS filesystems) could break out of title="${...}" and inject
  // arbitrary attributes, e.g. onmouseover="...". Escaping quotes here
  // covers both contexts safely.
  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function renderCard(job) {
    const cat = job.category;
    const showSlider = SLIDER_CATEGORIES.has(cat) && job.status !== "error";
    const showLiveEstimate = LIVE_ESTIMATE_CATEGORIES.has(cat);

    let body = "";

    if (job.status === "error") {
      body = `<p class="card-error">${escapeHtml(job.error)}</p>`;
    } else if (job.status === "preparing") {
      body = `<p class="card-hint">Reading file…</p>`;
    } else if (showSlider) {
      const recommendation = (job.recommendation && !job.recommendationApplied)
        ? `<div class="recommend-banner">
             <span>✨ Recommended: ${escapeHtml(job.recommendation.reason)}</span>
             <button class="btn btn-ghost btn-tiny" data-action="applyRecommendation" data-id="${job.id}">Apply (${job.recommendation.sliderValue}%)</button>
           </div>`
        : "";

      const previewRow = cat === "image" && job.prepared
        ? `<div class="preview-row">
             <div class="preview-col">
               <img class="preview-img" src="${job.prepared.previewURL}" alt="Original preview">
               <span class="preview-label">Before</span>
             </div>
             <div class="preview-col">
               <img class="preview-img preview-after" data-id="${job.id}" src="${job.previewAfterURL || job.prepared.previewURL}" alt="Compressed preview">
               <span class="preview-label">After</span>
             </div>
           </div>`
        : "";

      const disabled = job.status === "compressing" ? "disabled" : "";
      const targetBlock = `
        <div class="target-block">
          <span class="setting-label">Target size (optional)</span>
          <div class="target-row">
            <input type="number" min="0.01" step="0.1" class="target-input" data-id="${job.id}" placeholder="e.g. 5" value="${escapeHtml(job.targetValue)}" ${disabled}>
            <select class="target-unit" data-id="${job.id}" ${disabled}>
              <option value="KB" ${job.targetUnit === "KB" ? "selected" : ""}>KB</option>
              <option value="MB" ${job.targetUnit === "MB" ? "selected" : ""}>MB</option>
            </select>
            <button class="btn btn-ghost btn-small" data-action="targetSearch" data-id="${job.id}" ${disabled}>Aim for this size</button>
          </div>
          ${job.targetStatus === "searching" ? `<p class="target-progress" data-id="${job.id}">${job.targetProgressText}</p>` : ""}
          ${job.targetStatus !== "searching" && job.targetNote ? `<p class="target-note ${job.targetStatus === "error" ? "target-note-warn" : ""}">${escapeHtml(job.targetNote)}</p>` : ""}
        </div>`;

      body = `
        ${recommendation}
        ${previewRow}
        <div class="slider-block">
          <div class="slider-label-row">
            <span class="setting-label">Compression</span>
            <span class="slider-pct">${job.sliderValue}%</span>
          </div>
          <input type="range" min="0" max="100" value="${job.sliderValue}" class="compression-slider" data-id="${job.id}" ${disabled}>
          <div class="slider-scale"><span>Low</span><span>High</span></div>
          <div class="estimate-row">
            ${showLiveEstimate
              ? `Estimated size <strong class="estimate-value" data-id="${job.id}">${job.estimateText || "calculating…"}</strong>`
              : `<span class="muted-inline">Estimated size shown after compressing</span>`}
          </div>
        </div>
        ${targetBlock}`;
    } else if (CATEGORY_NOTES[cat]) {
      body = `<p class="card-note">${CATEGORY_NOTES[cat]}</p>`;
    }

    let resultBlock = "";
    if (job.status === "done" && job.result) {
      const r = job.result;
      // Visual bar widths — compressed relative to original, floor of 4%
      // so a near-total reduction still shows a visible sliver.
      const compressedPct = r.originalSize > 0
        ? Math.max(4, Math.min(100, Math.round((r.compressedSize / r.originalSize) * 100)))
        : 100;
      resultBlock = `
        <div class="result-block">
          <div class="result-bars" aria-hidden="true">
            <div class="result-bar-track"><div class="result-bar result-bar-before" style="width:100%"></div></div>
            <div class="result-bar-track"><div class="result-bar result-bar-after" style="width:${compressedPct}%"></div></div>
          </div>
          <div class="result-row"><span>Original</span><strong>${humanSize(r.originalSize)}</strong></div>
          <div class="result-row"><span>Compressed</span><strong>${humanSize(r.compressedSize)}</strong></div>
          <div class="result-row highlight"><span>Reduction</span><strong>${r.reductionPct > 0 ? r.reductionPct + "%" : "0%"}</strong></div>
          ${r.note ? `<p class="result-note">${escapeHtml(r.note)}</p>` : ""}
        </div>`;
    }

    let actionLabel = "Compress";
    if (job.status === "compressing") actionLabel = "Compressing…";
    else if (job.status === "done") actionLabel = "Recompress";

    const canCompress = job.status === "ready" || job.status === "done";
    const canDownload = job.status === "done" && job.result;
    const showCompressProgress = job.status === "compressing" && cat === "pdf" && job.activeOperation === "compress";

    return `
      <li class="file-card" data-id="${job.id}">
        <div class="card-head">
          <div class="file-icon file-icon-${cat}">${escapeHtml(extLabel(job.file.name))}</div>
          <div class="file-meta">
            <div class="file-name" title="${escapeHtml(job.file.name)}">${escapeHtml(job.file.name)}</div>
            <div class="file-sub">${humanSize(job.file.size)} · ${categoryLabel(cat)}</div>
          </div>
          <button class="file-remove" data-action="remove" data-id="${job.id}" aria-label="Remove file" ${job.status === "compressing" ? "disabled" : ""}>✕</button>
        </div>

        ${body}
        ${resultBlock}
        ${showCompressProgress ? `<p class="compress-progress" data-id="${job.id}">${escapeHtml(job.compressProgressText)}</p>` : ""}

        <div class="card-actions">
          <button class="btn btn-primary btn-block ${job.status === "compressing" ? "is-busy" : ""}" data-action="compress" data-id="${job.id}" ${canCompress ? "" : "disabled"}>${actionLabel}</button>
          ${canDownload ? `<button class="btn btn-ghost btn-block" data-action="download" data-id="${job.id}">Download</button>` : ""}
        </div>
      </li>`;
  }

  function updateBatchBar() {
    const doneJobs = jobs.filter((j) => j.status === "done" && j.result);
    if (jobs.length < 2 || doneJobs.length === 0) {
      batchBar.classList.add("hidden");
      return;
    }
    const totalOriginal = doneJobs.reduce((s, j) => s + j.result.originalSize, 0);
    const totalCompressed = doneJobs.reduce((s, j) => s + j.result.compressedSize, 0);
    const savedPct = totalOriginal ? Math.round(((totalOriginal - totalCompressed) / totalOriginal) * 1000) / 10 : 0;

    document.getElementById("batchOriginal").textContent = humanSize(totalOriginal);
    document.getElementById("batchCompressed").textContent = humanSize(totalCompressed);
    document.getElementById("batchPct").textContent = `${savedPct}%`;
    batchBar.classList.remove("hidden");
  }

  // ---------------------------------------------------------------
  // Slider live-estimate (images only — cheap to re-encode from cache)
  // ---------------------------------------------------------------
  function scheduleEstimate(job) {
    if (!LIVE_ESTIMATE_CATEGORIES.has(job.category) || !job.prepared) return;
    clearTimeout(estimateTimers.get(job.id));
    const timer = setTimeout(async () => {
      try {
        const { blob } = await Shrinkly.imageCompressor.encode(job.prepared, job.sliderValue);
        job.estimateText = `~${humanSize(blob.size)}`;
        job.previewAfterURL = await Shrinkly.imageCompressor.thumbnailFromBlob(blob);
      } catch (e) {
        job.estimateText = "unavailable";
      }
      const el = fileCards.querySelector(`.estimate-value[data-id="${job.id}"]`);
      if (el) el.textContent = job.estimateText;
      const afterImg = fileCards.querySelector(`.preview-after[data-id="${job.id}"]`);
      if (afterImg && job.previewAfterURL) afterImg.src = job.previewAfterURL;
    }, 150);
    estimateTimers.set(job.id, timer);
  }

  /** Smart Compression: quick analysis that suggests a slider position. */
  async function runAnalysis(job) {
    try {
      const rec = await Shrinkly.compressor.analyzeJob(job);
      if (rec) {
        job.recommendation = rec;
        renderAll();
      }
    } catch (e) {
      // Recommendation is a nice-to-have — fail silently.
    }
  }

  function applyRecommendation(job) {
    if (!job.recommendation) return;
    job.sliderValue = job.recommendation.sliderValue;
    job.recommendationApplied = true;
    renderAll();
    scheduleEstimate(job);
  }

  /** Target File Size: binary-searches the slider toward a requested size. */
  async function runTargetSearch(job) {
    const bytes = Shrinkly.utils.parseSizeInput(job.targetValue, job.targetUnit);
    if (!bytes) {
      job.targetNote = "Enter a valid target size first.";
      renderAll();
      return;
    }

    job.targetStatus = "searching";
    job.status = "compressing";
    job.activeOperation = "targetSearch";
    job.targetProgressText = "Searching…";
    renderAll();

    try {
      const search = await Shrinkly.compressor.searchTargetSize(job, bytes, (pass, total, label) => {
        job.targetProgressText = label || `Searching… pass ${pass} of ${total}`;
        const el = fileCards.querySelector(`.target-progress[data-id="${job.id}"]`);
        if (el) el.textContent = job.targetProgressText;
      });

      job.sliderValue = search.sliderValue;
      job.targetStatus = search.achieved ? "done" : "error";
      job.targetNote = search.note || (search.result && search.searched !== false
        ? `Reached your target using ${search.sliderValue}% compression.`
        : null);
      if (search.result) {
        job.result = search.result;
        job.status = "done";
        if (job.category === "image") {
          try {
            job.previewAfterURL = await Shrinkly.imageCompressor.thumbnailFromBlob(search.result.blob);
          } catch (e) { /* cosmetic only */ }
        }
      } else {
        job.status = "ready";
      }
    } catch (err) {
      console.error(err);
      job.targetStatus = "error";
      job.targetNote = "Target search failed for this file.";
      job.status = "ready";
    }
    job.activeOperation = null;
    renderAll();
  }

  // ---------------------------------------------------------------
  // Compression actions
  // ---------------------------------------------------------------
  async function compressJob(job) {
    job.status = "compressing";
    job.activeOperation = "compress";
    job.compressProgressText = job.category === "pdf" ? "Loading PDF…" : "";
    renderAll();
    try {
      // The PDF engine now reports what it's actually doing (reading images,
      // tuning quality, rendering pages), so prefer its label when it sends one.
      const result = await Shrinkly.compressor.compressJob(job, job.sliderValue, (current, total, label) => {
        job.compressProgressText = label || `Rendering page ${current} of ${total}…`;
        const el = fileCards.querySelector(`.compress-progress[data-id="${job.id}"]`);
        if (el) el.textContent = job.compressProgressText;
      });
      job.result = result;
      job.status = "done";
      job.compressProgressText = "";
      job.activeOperation = null;
      if (job.category === "image") {
        try {
          job.previewAfterURL = await Shrinkly.imageCompressor.thumbnailFromBlob(result.blob);
        } catch (e) { /* preview is cosmetic — ignore failures */ }
      }
    } catch (err) {
      console.error(err);
      job.status = "error";
      job.compressProgressText = "";
      job.activeOperation = null;
      job.error = "Compression failed for this file. Try a different quality setting or file.";
    }
    renderAll();
  }

  compressAllBtn.addEventListener("click", async () => {
    const targets = jobs.filter((j) => j.status === "ready" || j.status === "done");
    if (targets.length === 0) return;
    compressAllBtn.disabled = true;
    compressAllBtn.classList.add("is-busy");
    try {
      for (const job of targets) {
        await compressJob(job); // sequential — keeps memory/CPU predictable
      }
    } finally {
      compressAllBtn.disabled = false;
      compressAllBtn.classList.remove("is-busy");
    }
  });

  downloadAllBtn.addEventListener("click", async () => {
    const doneJobs = jobs.filter((j) => j.status === "done" && j.result);
    if (doneJobs.length === 0) return;
    downloadAllBtn.disabled = true;
    downloadAllBtn.textContent = "Zipping…";
    try {
      const blob = await Shrinkly.zipTools.bundleResults(
        doneJobs.map((j) => ({ downloadFilename: j.result.downloadFilename, blob: j.result.blob }))
      );
      downloadBlob(blob, "shrinkly_compressed_files.zip");
    } finally {
      downloadAllBtn.disabled = false;
      downloadAllBtn.textContent = "Download all";
    }
  });

  // Event delegation for dynamic card contents
  fileCards.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-action]");
    if (!btn) return;
    const id = btn.dataset.id;
    const job = jobs.find((j) => j.id === id);
    if (!job) return;

    if (btn.dataset.action === "remove") removeJob(id);
    else if (btn.dataset.action === "compress") compressJob(job);
    else if (btn.dataset.action === "download" && job.result) downloadBlob(job.result.blob, job.result.downloadFilename);
    else if (btn.dataset.action === "applyRecommendation") applyRecommendation(job);
    else if (btn.dataset.action === "targetSearch") runTargetSearch(job);
  });

  fileCards.addEventListener("input", (e) => {
    const slider = e.target.closest(".compression-slider");
    if (slider) {
      const job = jobs.find((j) => j.id === slider.dataset.id);
      if (!job) return;
      job.sliderValue = Number(slider.value);
      job.recommendationApplied = true; // manual move — stop nudging them toward the suggestion
      const card = slider.closest(".file-card");
      const pctEl = card.querySelector(".slider-pct");
      if (pctEl) pctEl.textContent = `${job.sliderValue}%`;
      scheduleEstimate(job);
      return;
    }

    const targetInput = e.target.closest(".target-input");
    if (targetInput) {
      const job = jobs.find((j) => j.id === targetInput.dataset.id);
      if (job) job.targetValue = targetInput.value;
      return;
    }
  });

  fileCards.addEventListener("change", (e) => {
    const unitSelect = e.target.closest(".target-unit");
    if (unitSelect) {
      const job = jobs.find((j) => j.id === unitSelect.dataset.id);
      if (job) job.targetUnit = unitSelect.value;
    }
  });

})();
