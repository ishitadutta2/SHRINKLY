/**
 * End-to-end test harness for Shrinkly, run under jsdom with pdfjsLib,
 * PDFLib, and JSZip mocked out (no real PDF/zip parsing — that's tested
 * conceptually via the source review; this harness exercises the actual
 * app.js/compressor.js control flow and DOM rendering, which is where
 * state-machine bugs live).
 */
const { JSDOM } = require('jsdom');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const indexHtml = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');

// Strip the three CDN <script> tags (jsdom can't fetch them, and we mock
// their globals ourselves) but keep the local js/*.js <script> tags —
// jsdom's runScripts:'dangerously' + resources:'usable' with a file:// base
// can load those directly from disk.
const htmlForTest = indexHtml.replace(
  /<script src="https:\/\/cdn\.jsdelivr\.net[^"]*"><\/script>\n/g,
  ''
);

const dom = new JSDOM(htmlForTest, {
  runScripts: 'dangerously',
  resources: undefined,
  pretendToBeVisual: true,
  url: 'file://' + ROOT + '/index.html',
});
const { window } = dom;

// ---------------------------------------------------------------------
// Canvas mocking — jsdom has no real <canvas> 2D context or image decode.
// ---------------------------------------------------------------------
window.HTMLCanvasElement.prototype.getContext = function () {
  return {
    fillStyle: '', fillRect() {}, drawImage() {}, putImageData() {},
    imageSmoothingEnabled: true, imageSmoothingQuality: 'high',
    getImageData(x, y, w, h) {
      return { data: new Uint8ClampedArray(Math.max(4, w * h * 4)).fill(255) };
    },
  };
};
window.HTMLCanvasElement.prototype.toDataURL = function (mime, quality) {
  // Approximates real JPEG behavior well enough for testing control flow:
  // bigger canvas (more pixels) and higher quality -> bigger output. This
  // lets pdf-tools.js's scale/quality-from-slider formulas actually produce
  // different output sizes for different slider values in these tests,
  // rather than every compression attempt yielding identical bytes.
  const q = typeof quality === 'number' ? quality : 0.92;
  const pixels = Math.max(1, this.width * this.height);
  const approxBytes = Math.max(200, Math.round(pixels * q * 0.02));
  const buf = Buffer.alloc(approxBytes, 65); // fill with 'A'
  const base64 = buf.toString('base64');
  return `data:${mime || 'image/png'};base64,${base64}`;
};
window.HTMLCanvasElement.prototype.toBlob = function (cb, mime, quality) {
  // Approximate real JPEG behaviour: more pixels and higher quality -> more
  // bytes. pdf-tools.js searches a (dpi, quality) ladder, so a constant-size
  // stub would make every rung look identical and the search meaningless.
  const q = typeof quality === 'number' ? quality : 0.92;
  const pixels = Math.max(1, this.width * this.height);
  const approxBytes = Math.max(200, Math.round(pixels * q * 0.02));
  cb(new window.Blob([new Uint8Array(approxBytes)], { type: mime || 'image/jpeg' }));
};

// Fake Image element that "loads" successfully with a fixed size.
class FakeImage {
  constructor() { this.naturalWidth = 800; this.naturalHeight = 600; }
  set src(v) { setTimeout(() => this.onload && this.onload(), 0); }
}
window.Image = FakeImage;

// ---------------------------------------------------------------------
// pdfjsLib mock — a controllable page count / bytes-per-page via a global
// hook the test can adjust per-file (keyed by a marker in the ArrayBuffer).
// ---------------------------------------------------------------------
let mockPdfPageCount = 3;
// Counts page renders. This is the thing the "aim for a size" performance fix
// is really about: the old pipeline re-rendered every page once per binary
// search guess, so a 3-page PDF cost 12 renders to hit a target.
let mockRenderCount = 0;
window.pdfjsLib = {
  GlobalWorkerOptions: {},
  getDocument: () => ({
    promise: Promise.resolve({
      numPages: mockPdfPageCount,
      destroy: () => Promise.resolve(),
      getPage: () => Promise.resolve({
        getViewport: ({ scale }) => ({ width: 612 * scale, height: 792 * scale }),
        render: () => { mockRenderCount++; return { promise: Promise.resolve() }; },
        cleanup: () => {},
      }),
    }),
  }),
};

// ---------------------------------------------------------------------
// PDFLib mock — save() sums up the (now slider-realistic, see toDataURL
// above) embedded JPEG sizes plus a small fixed per-page overhead, so
// output size genuinely varies with sliderValue like the real pipeline.
// ---------------------------------------------------------------------
// NOTE: no PDFDocument.load / PDFName / PDFRawStream here, so pdf-tools.js's
// image-only recompression tier bails out and the rasterizing fallback is what
// gets exercised below — which is the slow path, and the one worth testing.
window.PDFLib = {
  PDFDocument: {
    create: async () => {
      let totalImageBytes = 0;
      return {
        addPage: () => { return { drawImage() {} }; },
        embedJpg: async (bytes) => { totalImageBytes += bytes.length; return {}; },
        save: async () => new Uint8Array(Math.max(20000, totalImageBytes + 5000)),
      };
    },
  },
};

// ---------------------------------------------------------------------
// JSZip mock — enough to satisfy archiveFile / compressOffice / bundleResults
// ---------------------------------------------------------------------
class FakeJSZip {
  constructor() { this.files = {}; this._added = []; }
  file(name, data) { this.files[name] = { async: async () => data, dir: false }; this._added.push(name); return this; }
  folder(name) { this.files[name] = { dir: true }; return this; }
  static async loadAsync(buf) {
    const z = new FakeJSZip();
    // Pretend it's a minimal OOXML package with one media image + one xml part.
    z.files['word/media/image1.png'] = { dir: false, _data: { uncompressedSize: 500000 }, async: async () => new window.Blob([new Uint8Array(500000)]) };
    z.files['word/document.xml'] = { dir: false, _data: { uncompressedSize: 2000 }, async: async () => new ArrayBuffer(2000) };
    return z;
  }
  async generateAsync({ type }) {
    const totalBytes = this._added.length * 1000 + 5000;
    const buf = new Uint8Array(totalBytes);
    return type === 'blob' ? new window.Blob([buf]) : buf.buffer;
  }
}
window.JSZip = FakeJSZip;

// ---------------------------------------------------------------------
// URL.createObjectURL / revokeObjectURL — jsdom doesn't implement these.
// ---------------------------------------------------------------------
let objectUrlCounter = 0;
const liveObjectUrls = new Set();
window.URL.createObjectURL = (blob) => { const u = 'blob:mock-' + (++objectUrlCounter); liveObjectUrls.add(u); return u; };
window.URL.revokeObjectURL = (u) => { liveObjectUrls.delete(u); };

// Now that every global the app scripts expect is mocked, run them in order.
const scriptFiles = ['js/utils.js', 'js/image-compressor.js', 'js/pdf-tools.js', 'js/zip-tools.js', 'js/compressor.js', 'js/app.js'];
for (const f of scriptFiles) {
  window.eval(fs.readFileSync(path.join(ROOT, f), 'utf8'));
}

// =======================================================================
// Test runner
// =======================================================================
const results = [];
function check(label, cond) { results.push({ label, pass: !!cond }); }
function makeFile(name, size, type) {
  return new window.File([new Uint8Array(size)], name, { type: type || '' });
}

async function tick(ms = 30) { await new Promise((r) => setTimeout(r, ms)); }

async function main() {
  const doc = window.document;
  const fileInput = doc.getElementById('fileInput');

  function setFiles(files) {
    Object.defineProperty(fileInput, 'files', { value: files, configurable: true });
    fileInput.dispatchEvent(new window.Event('change'));
  }

  // ---- 1. Initial empty state ----
  check('queue section hidden initially', doc.getElementById('queueSection').classList.contains('hidden'));

  // ---- 1.5. Reproduction check: does an UNRELATED card's background task
  //           (Smart Compression analysis landing) destroy/replace a
  //           DIFFERENT card's DOM elements mid-interaction? renderAll()
  //           already special-cases .target-input focus preservation for
  //           exactly this class of problem — check whether the same
  //           protection is needed (and present) for an actively-focused
  //           compression slider on an unrelated card. ----
  {
    let releaseSlowAnalysis;
    const slowAnalysisGate = new Promise((resolve) => { releaseSlowAnalysis = resolve; });
    const realAnalyzeJob = window.Shrinkly.compressor.analyzeJob;
    window.Shrinkly.compressor.analyzeJob = async function (job) {
      if (job.file.name === 'slow-analysis.pdf') {
        await slowAnalysisGate; // held open until the test releases it below
      }
      return realAnalyzeJob(job);
    };

    setFiles([makeFile('slow-analysis.pdf', 500000, 'application/pdf')]);
    await tick(20); // runAnalysis() has started and is now blocked on the gate

    setFiles([makeFile('control-image.jpg', 2_000_000, 'image/jpeg')]);
    await tick(50); // control-image.jpg's own (unpatched, fast) analysis completes

    const cardsPreRelease = doc.querySelectorAll('.file-card');
    const controlCard = [...cardsPreRelease].find((c) => c.textContent.includes('control-image.jpg'));
    const sliderBeforeRelease = controlCard.querySelector('.compression-slider');
    sliderBeforeRelease.focus();
    const controlJob_expectedSliderValue = sliderBeforeRelease.value;
    check('control slider is genuinely focused before the unrelated analysis resolves', doc.activeElement === sliderBeforeRelease);

    releaseSlowAnalysis(); // let slow-analysis.pdf's runAnalysis() proceed -> renderAll()
    await tick(30);

    const cardsPostRelease = doc.querySelectorAll('.file-card');
    const controlCardAfter = [...cardsPostRelease].find((c) => c.textContent.includes('control-image.jpg'));
    const sliderAfterRelease = controlCardAfter.querySelector('.compression-slider');
    // Note: the underlying DOM node is legitimately rebuilt (this architecture
    // does a full innerHTML replace, not a virtual-DOM diff) — that part is
    // an accepted trade-off, not what's being fixed here. What matters, and
    // what these two checks verify, is that the user-visible interaction
    // state (focus, and — for a real mouse drag — at minimum a correctly
    // valued, refocused control ready for the next input) survives the
    // rebuild instead of silently vanishing.
    check(
      'the freshly-rebuilt slider for the control job still reflects its correct value (not reset/corrupted by the unrelated rebuild)',
      sliderAfterRelease.value === String(controlJob_expectedSliderValue)
    );
    check(
      'focus is preserved on the control slider after an UNRELATED card\'s renderAll() (previously: silently lost, breaking keyboard interaction)',
      doc.activeElement === sliderAfterRelease
    );

    window.Shrinkly.compressor.analyzeJob = realAnalyzeJob;
    // Clean slate for the rest of the suite — remove jobs the same way a
    // real user would. Re-query fresh before each click: clicking one
    // remove button triggers renderAll(), which replaces fileCards'
    // innerHTML and would orphan any other pre-captured button reference.
    let removeBtn;
    let safety = 10;
    while ((removeBtn = doc.querySelector('button[data-action="remove"]')) && safety-- > 0) {
      removeBtn.click();
      await tick(10);
    }
    check('queue cleared back to empty before the rest of the suite runs', doc.querySelectorAll('.file-card').length === 0);
  }

  // ---- 2. Add an image file ----
  setFiles([makeFile('photo.jpg', 2_000_000, 'image/jpeg')]);
  await tick(50);
  check('queue section shown after adding a file', !doc.getElementById('queueSection').classList.contains('hidden'));
  check('file count shows 1 file', doc.getElementById('fileCount').textContent.includes('1 file'));
  let card = doc.querySelector('.file-card');
  check('image card renders a compression slider', !!card.querySelector('.compression-slider'));
  check('image card shows live estimate row', card.querySelector('.estimate-row').textContent.includes('Estimated') || card.querySelector('.estimate-value'));

  // Smart Compression recommendation should land for a "raw-looking" image
  // (bytesPerPixel = 2,000,000 / (800*600) ≈ 4.17 > 3 threshold)
  await tick(50);
  card = doc.querySelector('.file-card');
  check('smart-compression recommendation banner appears for a high-bpp image', !!card.querySelector('.recommend-banner'));

  // ---- 3. Drag the compression slider — must NOT trigger a full re-render
  //         (that would break an in-progress native drag gesture) ----
  const sliderBefore = card.querySelector('.compression-slider');
  sliderBefore.value = 80;
  sliderBefore.dispatchEvent(new window.Event('input', { bubbles: true }));
  await tick(200); // let the debounced live-estimate resolve
  const sliderAfter = doc.querySelector('.compression-slider');
  check('slider element identity preserved across an input event (no full DOM rebuild mid-drag)', sliderBefore === sliderAfter);
  check('slider-pct label updates to reflect the dragged value', doc.querySelector('.slider-pct').textContent === '80%');
  const estValue = doc.querySelector('.estimate-value');
  check('live estimate updates after drag (image category)', estValue && estValue.textContent !== 'calculating…');

  // ---- 4. Reject a 0-byte file silently (addFiles skips it) ----
  setFiles([makeFile('empty.jpg', 0, 'image/jpeg')]);
  await tick(30);
  check('0-byte files are skipped, count stays at 1', doc.getElementById('fileCount').textContent.includes('1 file'));

  // ---- 5. Add a PDF file, run Smart Compression, then Compress it ----
  setFiles([makeFile('scan.pdf', 3_000_000, 'application/pdf')]);
  await tick(80);
  check('2 files now queued', doc.getElementById('fileCount').textContent.includes('2 files'));
  let pdfCard = doc.querySelectorAll('.file-card')[1];
  check('PDF card shows a compression slider', !!pdfCard.querySelector('.compression-slider'));

  const compressBtn = pdfCard.querySelector('button[data-action="compress"]');
  check('compress button enabled for a ready PDF job', !compressBtn.disabled);
  compressBtn.click();
  // compressJob()'s synchronous prefix (through its first renderAll()) runs
  // as part of this click dispatch, before we even reach the next line —
  // so the *original* pdfCard reference is already a stale/detached node.
  // Requery immediately rather than reusing it.
  pdfCard = doc.querySelectorAll('.file-card')[1];
  check('compress-progress element exists as soon as PDF compression starts', !!pdfCard.querySelector('.compress-progress'));
  mockRenderCount = 0;
  await tick(400);
  check('slider compression renders each page exactly once (no wasted passes)', mockRenderCount <= mockPdfPageCount);
  pdfCard = doc.querySelectorAll('.file-card')[1];
  check('PDF job reaches done status', !!pdfCard.querySelector('.result-block'));
  check('compress-progress element removed once compression finishes', !pdfCard.querySelector('.compress-progress'));
  check('download button appears after successful compression', !!pdfCard.querySelector('button[data-action="download"]'));

  // ---- 6. Target File Size on the (now-compressed) PDF: target above the
  //         original size should hand back the original file, not an
  //         empty/no-result state ----
  pdfCard = doc.querySelectorAll('.file-card')[1]; // requery — stale after compress's renderAll
  const targetInput = pdfCard.querySelector('.target-input');
  targetInput.value = '10';
  targetInput.dispatchEvent(new window.Event('input', { bubbles: true }));
  const targetUnit = pdfCard.querySelector('.target-unit');
  targetUnit.value = 'MB';
  targetUnit.dispatchEvent(new window.Event('change', { bubbles: true }));
  pdfCard.querySelector('button[data-action="targetSearch"]').click();
  await tick(100);
  pdfCard = doc.querySelectorAll('.file-card')[1];
  const resultNoteEl = pdfCard.querySelector('.result-note');
  check('target >= original size yields a usable result with an explanatory note', !!resultNoteEl && resultNoteEl.textContent.includes('already at or above'));
  check('no redundant duplicate note also shown in the target-block', !pdfCard.querySelector('.target-note'));
  check('a download button is still available in the target->original case', !!pdfCard.querySelector('button[data-action="download"]'));
  check('compress-progress paragraph does NOT appear during target-search (activeOperation isolation)', !pdfCard.querySelector('.compress-progress'));

  // ---- 7. A real target-size binary search (target below original) ----
  pdfCard = doc.querySelectorAll('.file-card')[1]; // requery — stale after step 6's renderAll
  const targetInput2 = pdfCard.querySelector('.target-input');
  targetInput2.value = '0.5';
  targetInput2.dispatchEvent(new window.Event('input', { bubbles: true }));

  // Spy directly on the (pass, total) pairs passed to onProgress — far more
  // reliable than trying to observe DOM side-effects through jsdom's
  // mutation-record batching, and tests the actual algorithmic property
  // (the off-by-one bug) rather than its DOM rendering.
  const progressCalls = [];
  const progressLabels = [];
  const realSearchTargetSize = window.Shrinkly.compressor.searchTargetSize;
  window.Shrinkly.compressor.searchTargetSize = function (job, targetBytes, onProgress) {
    return realSearchTargetSize(job, targetBytes, (pass, total, label) => {
      progressCalls.push([pass, total]);
      if (label) progressLabels.push(label);
      if (onProgress) onProgress(pass, total, label);
    });
  };

  mockRenderCount = 0;
  pdfCard.querySelector('button[data-action="targetSearch"]').click();
  await tick(900);
  window.Shrinkly.compressor.searchTargetSize = realSearchTargetSize;
  pdfCard = doc.querySelectorAll('.file-card')[1];
  check('binary-search target completes without throwing', !!pdfCard.querySelector('.result-block'));

  check('progress callback fired at least once', progressCalls.length > 0);
  if (progressCalls.length > 0) {
    const [lastPass, lastTotal] = progressCalls[progressCalls.length - 1];
    check(`final progress pass count reaches its own total (no off-by-one) — saw pass ${lastPass} of ${lastTotal}`, lastPass === lastTotal);
    // The engine now runs several differently-shaped phases (sampling pages,
    // tuning quality, then the single real render pass) instead of one fixed
    // run of N identical passes, so the contract is per-phase sanity rather
    // than a single hardcoded total.
    check('no progress report ever exceeds its own total', progressCalls.every(([pass, total]) => total > 0 && pass <= total));
    check('progress reports carry a human-readable label', progressLabels.length > 0 && progressLabels.every((l) => typeof l === 'string' && l.length > 0));
  }

  // THE performance regression guard. The target search must render the
  // document roughly once — a fixed sampling overhead plus one real pass —
  // NOT once per binary-search guess. The old implementation re-ran the whole
  // pipeline up to 4 times, which is what made "aim for this size" crawl on
  // anything longer than a few pages.
  check(
    `target search renders the document about once, not once per guess — saw ${mockRenderCount} renders for ${mockPdfPageCount} pages`,
    mockRenderCount > 0 && mockRenderCount <= mockPdfPageCount * 2 + 3
  );

  // ---- 8. XSS hardening: a maliciously-named file must render as inert
  //         text, not inject attributes/scripts ----
  const evilName = 'weird" onmouseover="window.__pwned=true' + '.pdf';
  setFiles([makeFile(evilName, 100000, 'application/pdf')]);
  await tick(50);
  const cards = doc.querySelectorAll('.file-card');
  const evilCard = cards[cards.length - 1];
  check('malicious filename does not inject an onmouseover attribute', !evilCard.querySelector('[onmouseover]'));
  check('malicious filename renders as literal (escaped) text', evilCard.querySelector('.file-name').textContent === evilName);
  check('window.__pwned was never set', window.__pwned === undefined);

  // ---- 9. Generic/office/video routing sanity (no slider, has a note) ----
  setFiles([makeFile('archive.rar', 500000, '')]);
  await tick(30);
  let genericCard = doc.querySelectorAll('.file-card')[doc.querySelectorAll('.file-card').length - 1];
  check('unknown file type shows the generic archiving note, no slider', !genericCard.querySelector('.compression-slider') && genericCard.textContent.includes('archived'));

  // ---- 10. Remove a job ----
  const countBefore = doc.querySelectorAll('.file-card').length;
  const removeBtn = genericCard.querySelector('button[data-action="remove"]');
  removeBtn.click();
  await tick(20);
  check('job removed decreases card count by 1', doc.querySelectorAll('.file-card').length === countBefore - 1);

  // ---- 11. Batch bar only appears with 2+ done jobs ----
  // (jobs 1 and 2 (image, pdf) — compress the image too, then check batch bar)
  const imageCompressBtn = doc.querySelectorAll('.file-card')[0].querySelector('button[data-action="compress"]');
  imageCompressBtn.click();
  await tick(100);
  check('batch bar appears once 2+ jobs are done', !doc.getElementById('batchBar').classList.contains('hidden'));
  check('batch bar shows non-placeholder totals', doc.getElementById('batchOriginal').textContent !== '—');

  // ---- 12. is-busy spinner class is actually applied during compression ----
  // (add a fresh PDF so we have a clean 'ready' -> 'compressing' transition to observe)
  setFiles([makeFile('spinner-check.pdf', 200000, 'application/pdf')]);
  await tick(40);
  let cardsNow = doc.querySelectorAll('.file-card');
  let spinnerCard = cardsNow[cardsNow.length - 1];
  const spinnerBtn = spinnerCard.querySelector('button[data-action="compress"]');
  spinnerBtn.click();
  cardsNow = doc.querySelectorAll('.file-card');
  spinnerCard = cardsNow[cardsNow.length - 1];
  check('is-busy class applied to the button while compressing', spinnerCard.querySelector('button[data-action="compress"]').classList.contains('is-busy'));
  await tick(400);
  cardsNow = doc.querySelectorAll('.file-card');
  spinnerCard = cardsNow[cardsNow.length - 1];
  check('is-busy class removed once compression finishes', !spinnerCard.querySelector('button[data-action="compress"]').classList.contains('is-busy'));

  // ---- 13. compressAllBtn disables itself for the duration of the batch run ----
  setFiles([makeFile('batch-a.pdf', 200000, 'application/pdf'), makeFile('batch-b.pdf', 200000, 'application/pdf')]);
  await tick(60);
  const compressAllBtn = doc.getElementById('compressAllBtn');
  const clickPromise = (async () => { compressAllBtn.click(); })();
  await tick(5); // right after the click, before the batch loop resolves
  check('compressAllBtn disables itself during the batch run', compressAllBtn.disabled === true);
  await clickPromise;
  await tick(1200); // let the whole sequential batch finish
  check('compressAllBtn re-enables itself once the batch run finishes', compressAllBtn.disabled === false);

  // ---- 14. A 0-page PDF fails gracefully (clear error, no crash, no
  //          broken empty-page download) rather than silently succeeding
  //          with a corrupt/empty result ----
  mockPdfPageCount = 0;
  setFiles([makeFile('zero-pages.pdf', 50000, 'application/pdf')]);
  await tick(40);
  let zeroPageCards = doc.querySelectorAll('.file-card');
  let zeroPageCard = zeroPageCards[zeroPageCards.length - 1];
  const zeroPageCompressBtn = zeroPageCard.querySelector('button[data-action="compress"]');
  zeroPageCompressBtn.click();
  await tick(400);
  zeroPageCards = doc.querySelectorAll('.file-card');
  zeroPageCard = zeroPageCards[zeroPageCards.length - 1];
  check('0-page PDF does not crash the app (card still renders)', !!zeroPageCard);
  check('0-page PDF shows a clear error instead of a fake success', !!zeroPageCard.querySelector('.card-error'));
  check('0-page PDF does not produce a downloadable (broken/empty) result', !zeroPageCard.querySelector('button[data-action="download"]'));
  mockPdfPageCount = 3; // restore for any tests added after this one

  // =====================================================================
  console.log('\n=== SHRINKLY END-TO-END TEST RESULTS ===\n');
  let allPass = true;
  for (const r of results) {
    console.log(`[${r.pass ? 'PASS' : 'FAIL'}] ${r.label}`);
    if (!r.pass) allPass = false;
  }
  console.log(allPass ? '\nALL PASS' : '\nSOME FAILURES');
  process.exit(allPass ? 0 : 1);
}

main().catch((err) => {
  console.error('TEST HARNESS CRASHED:', err);
  process.exit(1);
});
