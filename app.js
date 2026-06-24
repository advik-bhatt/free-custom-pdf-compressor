/*
 * Free Custom File Compressor
 * Fully client-side. No uploads, no servers.
 *
 * Strategy by file type:
 *   - image/*        -> re-encode (and scale down if needed) to hit a target byte size (lossy)
 *   - application/pdf -> rasterize pages and re-compress to approach a target size (lossy)
 *   - everything else -> lossless gzip via CompressionStream (cannot guarantee an exact size)
 */

const QUALITY_MIN = 0.06;   // lowest JPEG/WebP quality we'll allow before scaling down instead
const QUALITY_MAX = 0.95;
const MIN_DIMENSION = 24;   // never scale an image below this many px on its short side
const PDF_TARGET_DPI = 150; // initial render resolution for PDF pages
const PDF_MAX_RENDER_PIXELS = 4_000_000; // cap per-page raster size to protect memory

/* ------------------------------------------------------------------ *
 * Small helpers
 * ------------------------------------------------------------------ */

const $ = (id) => document.getElementById(id);

function fmtBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let n = bytes / 1024;
  let i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return `${n < 10 ? n.toFixed(2) : n.toFixed(1)} ${units[i]}`;
}

function targetBytes() {
  const v = parseFloat($("targetValue").value);
  if (!isFinite(v) || v <= 0) return NaN;
  return $("targetUnit").value === "MB" ? v * 1024 * 1024 : v * 1024;
}

function fileKind(file) {
  const name = (file.name || "").toLowerCase();
  const type = file.type || "";
  // SVG is XML, not a raster image — treat as generic so we don't silently rasterize it.
  if (type === "image/svg+xml" || name.endsWith(".svg")) return "generic";
  if (type.startsWith("image/")) return "image";
  if (type === "application/pdf" || name.endsWith(".pdf")) return "pdf";
  return "generic";
}

function stripExt(name) {
  const i = name.lastIndexOf(".");
  return i > 0 ? name.slice(0, i) : name;
}

function blobToDataURL(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(new Error("Could not read encoded image."));
    r.readAsDataURL(blob);
  });
}

/* ------------------------------------------------------------------ *
 * Core: encode a drawable to fit within a byte budget
 *
 * `draw(ctx, w, h)` paints the source onto a canvas of size w×h.
 * We binary-search quality; if even the lowest quality is too big, we
 * scale the canvas down and try again. Returns the best blob found.
 * ------------------------------------------------------------------ */
async function encodeToBudget({ draw, srcW, srcH, budget, mime }) {
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d");

  const encode = (w, h, q) =>
    new Promise((resolve, reject) => {
      canvas.width = w;
      canvas.height = h;
      ctx.clearRect(0, 0, w, h);
      if (mime === "image/jpeg") {
        // JPEG has no alpha channel — flatten onto white so transparency
        // doesn't turn black.
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, w, h);
      }
      draw(ctx, w, h);
      canvas.toBlob(
        (b) => (b ? resolve(b) : reject(new Error(`This browser can't encode ${mime}.`))),
        mime,
        q
      );
    });

  let scale = 1;
  for (let step = 0; step < 16; step++) {
    const w = Math.max(MIN_DIMENSION, Math.round(srcW * scale));
    const h = Math.max(MIN_DIMENSION, Math.round(srcH * scale));

    const floor = await encode(w, h, QUALITY_MIN);
    if (floor.size > budget) {
      // Can't fit at this resolution. Shrink, unless we're already tiny.
      if (w <= MIN_DIMENSION || h <= MIN_DIMENSION) {
        return { blob: floor, width: w, height: h, quality: QUALITY_MIN, reached: false };
      }
      scale *= 0.8;
      continue;
    }

    // Binary-search the highest quality that still fits the budget.
    let lo = QUALITY_MIN, hi = QUALITY_MAX, best = floor, bestQ = QUALITY_MIN;
    for (let i = 0; i < 8; i++) {
      const mid = (lo + hi) / 2;
      const blob = await encode(w, h, mid);
      if (blob.size <= budget) { best = blob; bestQ = mid; lo = mid; }
      else { hi = mid; }
    }
    return { blob: best, width: w, height: h, quality: bestQ, reached: true };
  }
  // Should be unreachable, but stay safe.
  const blob = await encode(MIN_DIMENSION, MIN_DIMENSION, QUALITY_MIN);
  return { blob, width: MIN_DIMENSION, height: MIN_DIMENSION, quality: QUALITY_MIN, reached: false };
}

/* ------------------------------------------------------------------ *
 * Image compression
 * ------------------------------------------------------------------ */
async function compressImage(file, budget, mime, onStatus) {
  onStatus("Reading image…");
  let bitmap;
  try {
    try {
      bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
    } catch {
      bitmap = await createImageBitmap(file); // older browsers ignore the options arg
    }
  } catch {
    throw new Error("This image format can't be decoded by your browser (HEIC/HEIF often can't). Convert it to JPEG or PNG first.");
  }
  const srcW = bitmap.width, srcH = bitmap.height;

  onStatus("Searching for the best quality that fits…");
  const out = await encodeToBudget({
    draw: (ctx, w, h) => ctx.drawImage(bitmap, 0, 0, w, h),
    srcW,
    srcH,
    budget,
    mime,
  });
  bitmap.close?.();

  const ext = mime === "image/webp" ? "webp" : "jpg";
  const filename = `${stripExt(file.name)}-compressed.${ext}`;
  const scaled = out.width !== srcW || out.height !== srcH;

  let note;
  if (!out.reached) {
    note = `Your target was smaller than this image can reach while staying viewable. This is the smallest we could make it (${out.width}×${out.height}px).`;
  } else if (scaled) {
    note = `Hit your target by lowering quality and resizing to ${out.width}×${out.height}px.`;
  } else {
    note = `Hit your target at ${out.width}×${out.height}px by adjusting quality (${Math.round(out.quality * 100)}%).`;
  }

  return { blob: out.blob, filename, note, reached: out.reached, previewable: true };
}

/* ------------------------------------------------------------------ *
 * PDF compression (rasterize + re-encode pages to approach a budget)
 * ------------------------------------------------------------------ */
async function compressPdf(file, budget, onStatus) {
  onStatus("Loading PDF engine…");
  const pdfjs = await import("./vendor/pdfjs/pdf.min.mjs");
  pdfjs.GlobalWorkerOptions.workerSrc = new URL("./vendor/pdfjs/pdf.worker.min.mjs", import.meta.url).href;
  const jspdfMod = await import("./vendor/jspdf/jspdf.es.min.js");
  const jsPDF = jspdfMod.jsPDF || jspdfMod.default?.jsPDF || jspdfMod.default;
  if (typeof jsPDF !== "function") throw new Error("PDF writer failed to load.");

  const data = new Uint8Array(await file.arrayBuffer());
  const pdf = await pdfjs.getDocument({ data }).promise;
  const pageCount = pdf.numPages;

  // Each page gets an equal slice of the byte budget. Leave a little headroom
  // for PDF structure overhead.
  const perPage = Math.max(8 * 1024, (budget * 0.92) / pageCount);

  let doc = null;
  let everScaled = false;
  let allReached = true;

  for (let p = 1; p <= pageCount; p++) {
    onStatus(`Compressing page ${p} of ${pageCount}…`);
    const page = await pdf.getPage(p);

    const base = page.getViewport({ scale: 1 }); // 1 unit = 1 pt (72 dpi)
    let renderScale = PDF_TARGET_DPI / 72;
    const pixels = base.width * renderScale * (base.height * renderScale);
    if (pixels > PDF_MAX_RENDER_PIXELS) {
      renderScale *= Math.sqrt(PDF_MAX_RENDER_PIXELS / pixels);
    }

    const viewport = page.getViewport({ scale: renderScale });
    const pageCanvas = document.createElement("canvas");
    pageCanvas.width = Math.max(1, Math.ceil(viewport.width));
    pageCanvas.height = Math.max(1, Math.ceil(viewport.height));
    const pctx = pageCanvas.getContext("2d");
    pctx.fillStyle = "#ffffff";
    pctx.fillRect(0, 0, pageCanvas.width, pageCanvas.height);
    await page.render({ canvasContext: pctx, viewport }).promise;

    const out = await encodeToBudget({
      draw: (ctx, w, h) => ctx.drawImage(pageCanvas, 0, 0, w, h),
      srcW: pageCanvas.width,
      srcH: pageCanvas.height,
      budget: perPage,
      mime: "image/jpeg",
    });
    if (!out.reached) allReached = false;
    if (out.width !== pageCanvas.width) everScaled = true;

    const jpeg = await blobToDataURL(out.blob);
    const wPt = base.width, hPt = base.height;
    const orientation = wPt > hPt ? "landscape" : "portrait";

    if (!doc) {
      doc = new jsPDF({ unit: "pt", format: [wPt, hPt], orientation, compress: true });
    } else {
      doc.addPage([wPt, hPt], orientation);
    }
    // Fill whatever dimensions jsPDF actually assigned the page (robust to
    // any orientation swapping). Aspect ratio matches, so the fit is correct.
    const pw = doc.internal.pageSize.getWidth();
    const ph = doc.internal.pageSize.getHeight();
    doc.addImage(jpeg, "JPEG", 0, 0, pw, ph, undefined, "FAST");

    page.cleanup();
  }

  pdf.destroy().catch(() => {}); // free the worker

  const blob = doc.output("blob");
  const filename = `${stripExt(file.name)}-compressed.pdf`;

  // Rasterizing a text-only PDF can make it bigger. Don't hand back something worse.
  if (blob.size >= file.size) {
    return {
      blob: file,
      filename: file.name,
      note: "This PDF is already efficiently stored — re-compressing would only make it larger, so the original is unchanged.",
      reached: false,
      previewable: false,
      unchanged: true,
    };
  }

  let note = "Pages were rasterized and re-compressed. Text is no longer selectable.";
  if (everScaled) note += " Some pages were downscaled to hit your target.";
  if (!allReached) note += " A few pages couldn't reach their share of the target while staying legible.";

  return { blob, filename, note, reached: allReached, previewable: false };
}

/* ------------------------------------------------------------------ *
 * Generic lossless compression (gzip)
 * ------------------------------------------------------------------ */
async function compressGeneric(file, budget, onStatus) {
  if (typeof CompressionStream === "undefined") {
    throw new Error("Your browser doesn't support in-browser gzip (CompressionStream).");
  }
  onStatus("Applying lossless gzip compression…");
  const stream = file.stream().pipeThrough(new CompressionStream("gzip"));
  const blob = await new Response(stream).blob();
  const filename = `${file.name}.gz`;

  const reached = !isNaN(budget) && blob.size <= budget;
  let note =
    "This file type can't be resized to an exact target without losing data, so it was compressed losslessly with gzip (no data lost). " +
    "Unzip with any standard tool (gunzip, 7-Zip, macOS Archive Utility…).";
  if (blob.size >= file.size * 0.98) {
    note =
      "This file was already highly compressed, so gzip couldn't shrink it meaningfully — that's expected for formats like ZIP, MP4, JPEG or DOCX. The (near-identical) gzip result is offered below.";
  }
  return { blob, filename, note, reached, previewable: false, lossless: true };
}

/* ------------------------------------------------------------------ *
 * UI controller
 * ------------------------------------------------------------------ */
const state = { file: null, kind: null, resultUrl: null };

function show(el) { $(el).classList.remove("hidden"); }
function hide(el) { $(el).classList.add("hidden"); }

function resetResultUI() {
  hide("status");
  hide("error");
  hide("result");
  const prev = $("preview");
  prev.classList.add("hidden");
  prev.removeAttribute("src");
  if (state.resultUrl) { URL.revokeObjectURL(state.resultUrl); state.resultUrl = null; }
}

function setProgress(pct, text) {
  show("status");
  $("barFill").style.width = `${Math.max(5, Math.min(100, pct))}%`;
  $("statusText").textContent = text;
}

function suggestTarget(file) {
  // Default to ~60% of the original, rounded to friendly units.
  const bytes = file.size * 0.6;
  if (bytes >= 1024 * 1024) {
    $("targetUnit").value = "MB";
    $("targetValue").value = Math.max(1, Math.round((bytes / (1024 * 1024)) * 10) / 10);
  } else {
    $("targetUnit").value = "KB";
    $("targetValue").value = Math.max(1, Math.round(bytes / 1024));
  }
}

const MODE_NOTES = {
  image: "🖼️ Image detected — it'll be re-encoded (and resized if needed) to hit your target size.",
  pdf: "📕 PDF detected — pages will be re-compressed to approach your target. Text becomes non-selectable.",
  generic: "🗂️ This file will be compressed losslessly with gzip. An exact target size isn't guaranteed for non-image files.",
};

async function selectFile(file) {
  if (!file) return;
  state.file = file;
  state.kind = fileKind(file);
  resetResultUI();

  // File summary
  $("fileName").textContent = file.name;
  $("fileMeta").textContent = `${file.type || "unknown type"} · ${fmtBytes(file.size)}`;
  $("modeNote").textContent = MODE_NOTES[state.kind];

  // Thumbnail for images
  const thumb = $("fileThumb");
  thumb.innerHTML = state.kind === "pdf" ? "📕" : state.kind === "image" ? "🖼️" : "🗂️";
  if (state.kind === "image") {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { thumb.innerHTML = ""; thumb.appendChild(img); };
    img.onerror = () => URL.revokeObjectURL(url);
    img.src = url;
    img.alt = "";
  }

  // Format selector only matters for images
  $("formatField").classList.toggle("hidden", state.kind !== "image");

  suggestTarget(file);
  hide("picker");
  show("fileCard");
}

async function runCompression() {
  const budget = targetBytes();
  const needsTarget = state.kind === "image" || state.kind === "pdf";
  if (needsTarget && isNaN(budget)) {
    showError("Please enter a target size greater than zero.");
    return;
  }

  hide("error");
  hide("result");
  $("compressBtn").disabled = true;
  $("changeFileBtn").disabled = true;
  setProgress(15, "Starting…");

  // Yield so the progress UI paints before heavy work begins.
  await new Promise((r) => setTimeout(r, 30));

  const onStatus = (text) => setProgress(55, text);

  try {
    let result;
    if (state.kind === "image" && !isNaN(budget) && budget >= state.file.size) {
      result = {
        blob: state.file, filename: state.file.name,
        note: "Your target is already larger than this file — it's good to go as-is.",
        reached: true, previewable: true, unchanged: true,
      };
    } else if (state.kind === "image") {
      result = await compressImage(state.file, budget, $("format").value, onStatus);
    } else if (state.kind === "pdf") {
      try {
        result = await compressPdf(state.file, budget, onStatus);
      } catch (pdfErr) {
        console.error("PDF path failed, falling back to gzip:", pdfErr);
        result = await compressGeneric(state.file, budget, onStatus);
        result.note = "Couldn't rasterize this PDF in-browser, so it was gzip-compressed losslessly instead. " + result.note;
      }
    } else {
      result = await compressGeneric(state.file, budget, onStatus);
    }

    setProgress(100, "Done");
    showResult(result, budget);
  } catch (err) {
    console.error(err);
    showError(err.message || "Something went wrong while compressing this file.");
    hide("status");
  } finally {
    $("compressBtn").disabled = false;
    $("changeFileBtn").disabled = false;
  }
}

function showResult(result, budget) {
  hide("status");

  if (state.resultUrl) URL.revokeObjectURL(state.resultUrl);
  state.resultUrl = URL.createObjectURL(result.blob);
  const dl = $("downloadBtn");
  dl.href = state.resultUrl;
  dl.download = result.filename;

  $("origSize").textContent = fmtBytes(state.file.size);
  $("newSize").textContent = fmtBytes(result.blob.size);

  const saved = state.file.size - result.blob.size;
  const pct = state.file.size > 0 ? Math.round((saved / state.file.size) * 100) : 0;
  $("saved").textContent = saved > 0 ? `${pct}%` : "0%";

  // Badge + title
  const badge = $("resultBadge");
  const title = $("resultTitle");
  const withinTarget = !isNaN(budget) && result.blob.size <= budget;
  if (result.unchanged) {
    badge.textContent = "Unchanged"; badge.classList.add("warn");
    title.textContent = "Left as-is";
  } else if (result.lossless) {
    badge.textContent = withinTarget ? "Compressed" : "Lossless"; badge.classList.toggle("warn", !withinTarget);
    title.textContent = "Losslessly compressed";
  } else if (withinTarget || result.reached) {
    badge.textContent = "Target met"; badge.classList.remove("warn");
    title.textContent = "Compressed to target";
  } else {
    badge.textContent = "Smallest possible"; badge.classList.add("warn");
    title.textContent = "Compressed as far as possible";
  }

  $("resultNote").textContent = result.note || "";

  const preview = $("preview");
  if (result.previewable && state.kind === "image") {
    preview.src = state.resultUrl;
    preview.classList.remove("hidden");
  } else {
    preview.classList.add("hidden");
  }

  show("result");
  $("result").scrollIntoView({ behavior: "smooth", block: "nearest" });
}

function showError(msg) {
  const box = $("error");
  box.textContent = msg;
  show("error");
}

function resetAll() {
  state.file = null;
  state.kind = null;
  resetResultUI();
  $("fileInput").value = "";
  hide("fileCard");
  show("picker");
}

/* ------------------------------------------------------------------ *
 * Wiring
 * ------------------------------------------------------------------ */
function init() {
  const input = $("fileInput");
  const drop = $("drop");

  input.addEventListener("change", (e) => selectFile(e.target.files[0]));

  // Keyboard support for the drop label
  drop.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") { e.preventDefault(); input.click(); }
  });

  ["dragenter", "dragover"].forEach((ev) =>
    drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add("dragover"); })
  );
  ["dragleave", "drop"].forEach((ev) =>
    drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove("dragover"); })
  );
  drop.addEventListener("drop", (e) => {
    const f = e.dataTransfer?.files?.[0];
    if (f) selectFile(f);
  });
  // Prevent the browser from opening a file dropped outside the zone.
  window.addEventListener("dragover", (e) => e.preventDefault());
  window.addEventListener("drop", (e) => e.preventDefault());

  $("compressBtn").addEventListener("click", runCompression);
  $("changeFileBtn").addEventListener("click", resetAll);
  $("resetBtn").addEventListener("click", resetAll);
}

init();
