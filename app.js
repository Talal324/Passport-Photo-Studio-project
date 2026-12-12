/* Passport Photo Studio — client-side only. No uploads, no tracking. */
(() => {
'use strict';

/* ---------- helpers ---------- */
const $ = id => document.getElementById(id);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const num = (id, d = 0) => { const v = parseFloat($(id).value); return Number.isFinite(v) ? v : d; };
const mm2px = (mm, dpi) => Math.max(1, Math.round(mm / 25.4 * dpi));
const rafOnce = fn => { let q = false; return () => { if (q) return; q = true; requestAnimationFrame(() => { q = false; fn(); }); }; };
const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };
const sleep = ms => new Promise(r => setTimeout(r, ms));

let toastTimer;
function toast(msg, isErr = false, ms = 3800) {
  const t = $('toast');
  t.textContent = msg; t.className = 'toast' + (isErr ? ' err' : ''); t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}

/* ---------- state ---------- */
const PRESETS = { '35x45': [35, 45], '2x2': [50.8, 50.8], '33x48': [33, 48], '40x60': [40, 60], '30x40': [30, 40], '35x35': [35, 35], '50x70': [50, 70] };
const PAPERS = { a4: [210, 297], letter: [215.9, 279.4], '4x6': [101.6, 152.4], '5x7': [127, 177.8], a5: [148, 210] };
const WORK_MAX = 2000;           // longest side of the working copy
const PREVIEW_H = 780;           // preview canvas height (px)
const SHEET_PREVIEW_DPI = 110;

const S = {
  name: '',
  work: null,       // canvas: working copy of the photo
  alpha: null,      // Uint8ClampedArray (w*h): raw background-removal matte
  layer: null,      // canvas: work + refined alpha (cut-out)
  bbox: null,       // subject bounding box in work coordinates
  srcId: 0,         // bumps whenever the drawable source changes
  adj: { key: '', canvas: null },
  bg: '#ffffff',
  rot90: 0,
  flip: false,
  sheetDX: 0, sheetDY: 0,   // mm
  busy: false,
  showOrig: false
};

const photoCanvas = $('photoCanvas'), pctx = photoCanvas.getContext('2d');
const sheetCanvas = $('sheetCanvas');

/* ---------- photo size ---------- */
function photoMM() {
  const v = $('preset').value;
  if (v === 'custom') return [clamp(num('customW', 35), 10, 150), clamp(num('customH', 45), 10, 200)];
  return PRESETS[v];
}
const fmt = n => (Math.round(n * 10) / 10).toString();

function updateDimensionUI() {
  const [w, h] = photoMM();
  $('photoDimensions').textContent = `${fmt(w)} × ${fmt(h)} mm`;
  $('summaryPhoto').textContent = `${fmt(w)} × ${fmt(h)} mm`;
  const frame = $('photoFrame');
  frame.style.setProperty('--ratio', (w / h).toString());
  frame.style.setProperty('--ratio-str', `${w}/${h}`);
  photoCanvas.height = PREVIEW_H;
  photoCanvas.width = Math.round(PREVIEW_H * w / h);
  const dpi = num('dpi', 300);
  $('pixelInfo').textContent = `${mm2px(w, dpi)} × ${mm2px(h, dpi)} px @ ${dpi} DPI`;
  redraw();
}

/* ---------- image adjustments (cached) ---------- */
const FILTER_OK = (() => {
  try { const c = document.createElement('canvas').getContext('2d'); if (!('filter' in c)) return false; c.filter = 'brightness(110%)'; return c.filter === 'brightness(110%)'; }
  catch { return false; }
})();

function baseSource() { return S.layer || S.work; }

function adjustedSource() {
  const src = baseSource();
  const b = num('brightness', 100), c = num('contrast', 100), s = num('saturation', 100);
  if (b === 100 && c === 100 && s === 100) return src;
  const key = `${S.srcId}|${b}|${c}|${s}`;
  if (S.adj.key === key && S.adj.canvas) return S.adj.canvas;
  const out = document.createElement('canvas'); out.width = src.width; out.height = src.height;
  const ctx = out.getContext('2d');
  if (FILTER_OK) {
    ctx.filter = `brightness(${b}%) contrast(${c}%) saturate(${s}%)`;
    ctx.drawImage(src, 0, 0);
  } else {                                   // Safari fallback
    ctx.drawImage(src, 0, 0);
    const im = ctx.getImageData(0, 0, out.width, out.height), d = im.data;
    const bf = b / 100, cf = c / 100, sf = s / 100;
    for (let i = 0; i < d.length; i += 4) {
      let r = d[i] * bf, g = d[i + 1] * bf, bl = d[i + 2] * bf;
      r = (r - 128) * cf + 128; g = (g - 128) * cf + 128; bl = (bl - 128) * cf + 128;
      const y = 0.299 * r + 0.587 * g + 0.114 * bl;
      d[i] = y + (r - y) * sf; d[i + 1] = y + (g - y) * sf; d[i + 2] = y + (bl - y) * sf;
    }
    ctx.putImageData(im, 0, 0);
  }
  S.adj = { key, canvas: out };
  return out;
}

/* ---------- core renderer: used by preview, sheet and exports ---------- */
const OFFSET_UNIT = 0.005; // 1 slider unit = 0.5 % of the frame size

function transformFor(cw, ch, src) {
  const rotOdd = S.rot90 % 2 !== 0;
  const ew = rotOdd ? src.height : src.width, eh = rotOdd ? src.width : src.height;
  const scale = Math.max(cw / ew, ch / eh) * (num('zoom', 100) / 100);
  const rad = (S.rot90 * 90 + num('angle', 0)) * Math.PI / 180;
  return {
    scale, rad,
    tx: cw / 2 + num('moveX', 0) * OFFSET_UNIT * cw,
    ty: ch / 2 + num('moveY', 0) * OFFSET_UNIT * ch
  };
}

function paintInto(ctx, cw, ch, useOriginal = false) {
  ctx.fillStyle = S.bg; ctx.fillRect(0, 0, cw, ch);
  if (!S.work) return;
  const src = useOriginal ? S.work : adjustedSource();
  const t = transformFor(cw, ch, src);
  ctx.save();
  ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
  ctx.translate(t.tx, t.ty);
  ctx.rotate(t.rad);
  ctx.scale(S.flip ? -t.scale : t.scale, t.scale);
  ctx.drawImage(src, -src.width / 2, -src.height / 2);
  ctx.restore();
}

function paintPhoto(canvas, cw, ch) {
  canvas.width = cw; canvas.height = ch;
  paintInto(canvas.getContext('2d'), cw, ch);
}

function drawPreview() { paintInto(pctx, photoCanvas.width, photoCanvas.height, S.showOrig && !!S.layer); }

/* ---------- print sheet layout ---------- */
function paperMM() {
  const d = PAPERS[$('paper').value].slice();
  if ($('orientation').value === 'landscape') d.reverse();
  return d;
}

function computeLayout() {
  const [pw, ph] = paperMM(), [w, h] = photoMM();
  const margin = clamp(num('margin', 8), 0, 60), gap = clamp(num('gap', 3), 0, 60);
  const count = clamp(Math.round(num('copies', 8)), 1, 200);
  const usableW = pw - 2 * margin, usableH = ph - 2 * margin;
  const maxCols = Math.max(0, Math.floor((usableW + gap + 1e-6) / (w + gap)));
  const maxRows = Math.max(0, Math.floor((usableH + gap + 1e-6) / (h + gap)));
  let cols = Math.round(num('columns', 0));
  if (cols <= 0) { const mc = Math.max(1, maxCols); cols = Math.ceil(count / Math.ceil(count / mc)); }
  cols = clamp(cols, 1, 20);
  const rows = Math.ceil(count / cols);
  const gridW = cols * w + (cols - 1) * gap, gridH = rows * h + (rows - 1) * gap;
  const fit = gridW <= usableW + 1e-6 && gridH <= usableH + 1e-6;
  return { pw, ph, w, h, margin, gap, count, cols, rows, gridW, gridH, fit, maxCols, maxRows };
}

function renderSheet(target, dpi) {
  const L = computeLayout();
  const sw = mm2px(L.pw, dpi), sh = mm2px(L.ph, dpi);
  target.width = sw; target.height = sh;
  const ctx = target.getContext('2d');
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, sw, sh);
  if (!S.work) return L;

  const fw = mm2px(L.w, dpi), fh = mm2px(L.h, dpi), g = L.gap / 25.4 * dpi;
  const photo = document.createElement('canvas');
  paintPhoto(photo, fw, fh);

  const offX = S.sheetDX / 25.4 * dpi, offY = S.sheetDY / 25.4 * dpi;
  const gridH = L.rows * fh + (L.rows - 1) * g;
  const top = (sh - gridH) / 2 + offY;
  const guide = $('cutLines').value;
  const lw = Math.max(1, dpi / 200);
  let placed = 0;
  for (let r = 0; r < L.rows; r++) {
    const n = Math.min(L.cols, L.count - r * L.cols);
    const rowW = n * fw + (n - 1) * g;
    const left = (sw - rowW) / 2 + offX;                 // every row (incl. the last) is centred
    for (let c = 0; c < n; c++) {
      const x = Math.round(left + c * (fw + g)), y = Math.round(top + r * (fh + g));
      ctx.drawImage(photo, x, y, fw, fh);
      drawGuide(ctx, guide, x, y, fw, fh, dpi, lw);
      placed++;
    }
  }
  return L;
}

function drawGuide(ctx, kind, x, y, w, h, dpi, lw) {
  if (kind === 'none') return;
  ctx.save();
  ctx.strokeStyle = '#8a94a6'; ctx.lineWidth = lw;
  if (kind === 'marks') {
    const m = mm2px(2.5, dpi), o = Math.max(1, lw);
    ctx.beginPath();
    [[x, y, -1, -1], [x + w, y, 1, -1], [x, y + h, -1, 1], [x + w, y + h, 1, 1]].forEach(([cx, cy, sx, sy]) => {
      ctx.moveTo(cx + sx * o, cy); ctx.lineTo(cx + sx * (o + m), cy);
      ctx.moveTo(cx, cy + sy * o); ctx.lineTo(cx, cy + sy * (o + m));
    });
    ctx.stroke();
  } else {
    if (kind === 'dash') ctx.setLineDash([mm2px(1, dpi), mm2px(1, dpi)]);
    ctx.strokeRect(x + lw / 2, y + lw / 2, w - lw, h - lw);
  }
  ctx.restore();
}

function drawSheetPreview() {
  const empty = !S.work;
  $('sheetEmpty').hidden = !empty;
  const L = renderSheet(sheetCanvas, SHEET_PREVIEW_DPI);
  $('summaryCount').textContent = L.count;
  $('summaryPaper').textContent = `${$('paper').value.toUpperCase()} ${$('orientation').value}`;
  $('summaryLayout').textContent = `${L.cols} × ${L.rows}`;
  $('layoutWarning').hidden = L.fit;
  $('sheetOffsetOut').textContent = `${fmt(S.sheetDX)} mm, ${fmt(S.sheetDY)} mm`;
  return L;
}

const redraw = rafOnce(() => { drawPreview(); drawSheetPreview(); });
const redrawSoon = debounce(() => redraw(), 0);

/* ---------- loading images ---------- */
function loadFile(file) {
  if (!file) return;
  if (!file.type.startsWith('image/')) return toast('Please choose an image file (JPG, PNG, WEBP).', true);
  const url = URL.createObjectURL(file);
  const img = new Image();
  img.onload = () => {
    const k = Math.min(1, WORK_MAX / Math.max(img.naturalWidth, img.naturalHeight));
    const w = Math.max(1, Math.round(img.naturalWidth * k)), h = Math.max(1, Math.round(img.naturalHeight * k));
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    const ctx = c.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, w, h);
    URL.revokeObjectURL(url);
    S.work = c; S.name = file.name; S.alpha = null; S.layer = null; S.bbox = null; S.srcId++;
    S.rot90 = 0; S.flip = false;
    resetPosition();
    $('emptyState').hidden = true;
    setStatus(`Loaded: ${file.name} (${img.naturalWidth}×${img.naturalHeight})`);
    redraw();
  };
  img.onerror = () => { URL.revokeObjectURL(url); toast('This image could not be opened. Try another file.', true); };
  img.src = url;
}

function setStatus(t) { $('previewStatus').textContent = t; }

/* ---------- position / zoom (single code path for buttons, keys, drag) ---------- */
function setVal(id, v) {
  const el = $(id), min = +el.min, max = +el.max;
  el.value = clamp(Math.round(v * 100) / 100, min, max);
  syncOutputs();
}

function syncOutputs() {
  $('zoomOut').textContent = $('zoom').value + '%';
  $('moveXOut').textContent = fmt(+$('moveX').value);
  $('moveYOut').textContent = fmt(+$('moveY').value);
  $('angleOut').textContent = fmt(+$('angle').value) + '°';
  ['brightness', 'contrast', 'saturation'].forEach(id => $(id + 'Out').textContent = $(id).value);
  $('softenOut').textContent = (+$('soften').value).toFixed(1);
  $('trimOut').textContent = (+$('trim').value).toFixed(1);
  $('tolOut').textContent = $('tolerance').value;
}

function nudge(dx, dy) {
  const step = num('stepSize', 2);
  if (dx) setVal('moveX', num('moveX') + dx * step);
  if (dy) setVal('moveY', num('moveY') + dy * step);
  redraw();
}

/** Where does the subject's horizontal centre land when offsets are 0? Returns the moveX that centres it. */
function subjectCenterMoveX() {
  if (!S.bbox || !S.layer) return 0;
  const src = S.layer, cw = photoCanvas.width, ch = photoCanvas.height;
  const t = transformFor(cw, ch, src);
  const vx = ((S.bbox.x0 + S.bbox.x1) / 2 - src.width / 2) * (S.flip ? -1 : 1);
  const vy = ((S.bbox.y0 + S.bbox.y1) / 2 - src.height / 2);
  const x = (vx * Math.cos(t.rad) - vy * Math.sin(t.rad)) * t.scale;
  return -x / (cw * OFFSET_UNIT);
}

/** Offset (px from frame centre) at which image point (px,py) lands for offsets 0. */
function pointVec(src, px, py, t) {
  const vx = (px - src.width / 2) * (S.flip ? -1 : 1), vy = py - src.height / 2;
  return [(vx * Math.cos(t.rad) - vy * Math.sin(t.rad)) * t.scale, (vx * Math.sin(t.rad) + vy * Math.cos(t.rad)) * t.scale];
}

/** Estimate head top / chin / centre from the cut-out silhouette (row-width profile). */
function estimateHead() {
  if (!S.layer || !S.bbox) return null;
  const w = S.work.width, a = S.alpha, { x0, x1, y0, y1 } = S.bbox, H = y1 - y0 + 1;
  const wid = new Float32Array(H), cen = new Float32Array(H);
  for (let y = 0; y < H; y++) {
    let l = -1, r = -1; const o = (y0 + y) * w;
    for (let x = x0; x <= x1; x++) if (a[o + x] > 128) { if (l < 0) l = x; r = x; }
    wid[y] = l < 0 ? 0 : r - l + 1; cen[y] = l < 0 ? 0 : (l + r) / 2;
  }
  const win = Math.max(2, Math.round(H * 0.012)), sm = new Float32Array(H);
  for (let y = 0; y < H; y++) { let s = 0, n = 0; for (let k = -win; k <= win; k++) { const i = y + k; if (i >= 0 && i < H) { s += wid[i]; n++; } } sm[y] = s / n; }
  let peak = 0, peakY = 0; const lim = Math.round(H * 0.4);
  for (let y = 0; y < lim; y++) if (sm[y] > peak) { peak = sm[y]; peakY = y; }
  let neckY = -1, minW = Infinity;
  for (let y = peakY; y < Math.round(H * 0.7); y++) if (sm[y] < minW) { minW = sm[y]; neckY = y; }
  let headH = neckY - 0;
  if (neckY < 0 || minW > peak * 0.92 || headH / H < 0.15 || headH / H > 0.65) headH = H * 0.36;   // fallback: typical head share of a head-and-shoulders shot
  const rows = Math.max(1, Math.min(H, Math.round(headH))); let cs = 0, cn = 0;
  for (let y = 0; y < rows; y++) if (wid[y] > 0) { cs += cen[y]; cn++; }
  return { top: y0, chin: y0 + headH, cx: cn ? cs / cn : (x0 + x1) / 2 };
}

function autoFitHead() {
  if (!S.work) return toast('Upload a photo first.', true);
  if (!S.layer) { autoCenter(); return toast('Tip: remove the background first, then Auto-fit can size the head too.'); }
  const hd = estimateHead(); if (!hd) return autoCenter();
  const cw = photoCanvas.width, ch = photoCanvas.height;
  setVal('angle', 0);
  const base = transformFor(cw, ch, S.layer); const cover = base.scale / (num('zoom', 100) / 100);
  const target = 0.72 * ch, scale = target / (hd.chin - hd.top);
  setVal('zoom', scale / cover * 100);
  const t = transformFor(cw, ch, S.layer), unit = OFFSET_UNIT;
  const top = pointVec(S.layer, hd.cx, hd.top, t);
  setVal('moveX', -top[0] / (cw * unit));
  setVal('moveY', (0.09 * ch - top[1] - ch / 2) / (ch * unit));
  redraw(); setStatus('Auto-fit: head sized to ~72% of the frame — fine-tune with the arrows');
}

function centerH() { setVal('moveX', subjectCenterMoveX()); redraw(); }
function centerV() { setVal('moveY', 0); redraw(); }
function autoCenter() { setVal('moveX', subjectCenterMoveX()); setVal('moveY', 0); redraw(); }
function resetPosition() {
  setVal('zoom', 100); setVal('angle', 0); setVal('moveX', 0); setVal('moveY', 0);
}
function fitAndCenter() { resetPosition(); S.rot90 = 0; S.flip = false; autoCenter(); }
const reCenterIfCut = () => { if (S.bbox) autoCenter(); else redraw(); };

/* press-and-hold repeat for the arrow pads */
function bindPad(padId, onMove, onCenter) {
  const pad = $(padId);
  let timer = null, rep = null;
  const stop = () => { clearTimeout(timer); clearInterval(rep); timer = rep = null; };
  pad.addEventListener('pointerdown', e => {
    const b = e.target.closest('button'); if (!b) return;
    e.preventDefault();
    if (b.dataset.center) { onCenter(); return; }
    const dx = +b.dataset.dx, dy = +b.dataset.dy;
    onMove(dx, dy);
    timer = setTimeout(() => { rep = setInterval(() => onMove(dx, dy), 55); }, 380);
  });
  ['pointerup', 'pointerleave', 'pointercancel'].forEach(ev => pad.addEventListener(ev, stop));
  pad.addEventListener('keydown', e => {            // keyboard activation
    const b = e.target.closest('button'); if (!b || (e.key !== 'Enter' && e.key !== ' ')) return;
    e.preventDefault();
    if (b.dataset.center) onCenter(); else onMove(+b.dataset.dx, +b.dataset.dy);
  });
}

/* drag / wheel / pinch on the preview */
(function bindStage() {
  const frame = $('photoFrame'), ptrs = new Map();
  let last = null, pinch = 0;
  frame.addEventListener('pointerdown', e => {
    if (!S.work) return;
    frame.setPointerCapture(e.pointerId); ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
    frame.classList.add('dragging'); last = { x: e.clientX, y: e.clientY };
    if (ptrs.size === 2) pinch = dist2();
  });
  frame.addEventListener('pointermove', e => {
    if (!ptrs.has(e.pointerId)) return;
    ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (ptrs.size === 2) {
      const d = dist2();
      if (pinch) { setVal('zoom', num('zoom') * d / pinch); redraw(); }
      pinch = d; return;
    }
    const r = frame.getBoundingClientRect();
    const dx = e.clientX - last.x, dy = e.clientY - last.y;
    last = { x: e.clientX, y: e.clientY };
    setVal('moveX', num('moveX') + dx / r.width / OFFSET_UNIT);
    setVal('moveY', num('moveY') + dy / r.height / OFFSET_UNIT);
    redraw();
  });
  const end = e => { ptrs.delete(e.pointerId); pinch = 0; if (!ptrs.size) frame.classList.remove('dragging'); else last = [...ptrs.values()][0]; };
  frame.addEventListener('pointerup', end); frame.addEventListener('pointercancel', end);
  frame.addEventListener('wheel', e => {
    if (!S.work) return; e.preventDefault();
    setVal('zoom', num('zoom') * (e.deltaY < 0 ? 1.05 : 1 / 1.05)); redraw();
  }, { passive: false });
  frame.addEventListener('keydown', e => {
    const k = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
    if (k) { e.preventDefault(); nudge(k[0], k[1]); }
    else if (e.key === '+' || e.key === '=') { setVal('zoom', num('zoom') + 2); redraw(); }
    else if (e.key === '-') { setVal('zoom', num('zoom') - 2); redraw(); }
    else if (e.key === '0') fitAndCenter();
  });
  function dist2() { const [a, b] = [...ptrs.values()]; return Math.hypot(a.x - b.x, a.y - b.y); }
})();

/* ---------- background removal ---------- */
function modeValue() { return document.querySelector('input[name="mode"]:checked').value; }

function updateModeUI() {
  const m = modeValue();
  $('tolField').hidden = m !== 'quick';
  $('aiTag').textContent = m === 'quick' ? 'Offline' : 'AI';
  $('aiTag').className = 'tag' + (m === 'quick' ? '' : ' ai');
  $('bgHint').textContent = m === 'quick'
    ? 'Quick mode works only on plain, evenly lit backgrounds. For hair and complex backgrounds use an AI mode.'
    : 'Runs on your device. The first run downloads the model once, then the browser caches it.';
}

function showProgress(text, frac) {
  $('progress').hidden = false;
  const bar = document.querySelector('#progress .bar');
  if (frac == null) { bar.classList.add('indeterminate'); $('progressBar').style.width = ''; }
  else { bar.classList.remove('indeterminate'); $('progressBar').style.width = Math.round(clamp(frac, 0, 1) * 100) + '%'; }
  $('progressText').textContent = text;
}
const hideProgress = () => { $('progress').hidden = true; };

async function aiAlpha(model) {
  if (typeof window.__removeBackground !== 'function') {
    await Promise.race([new Promise(r => window.addEventListener('bgremove-ready', r, { once: true })), sleep(4000)]);
    if (typeof window.__removeBackground !== 'function') throw new Error('AI engine not loaded');
  }
  const w = S.work.width, h = S.work.height;
  const blob = await new Promise(r => S.work.toBlob(r, 'image/jpeg', 0.95));
  showProgress('Starting AI…', null);
  const out = await window.__removeBackground(blob, {
    publicPath: new URL('vendor/bgdata/', document.baseURI).href,
    model,
    output: { format: 'image/png' },
    progress: (key, cur, tot) => {
      if (String(key).startsWith('fetch')) showProgress(`Downloading AI model… ${Math.round(cur / tot * 100)}% (one time only)`, cur / tot);
      else showProgress('Removing background…', null);
    }
  });
  const bmp = await createImageBitmap(out);
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(bmp, 0, 0, w, h);
  const d = ctx.getImageData(0, 0, w, h).data;
  const a = new Uint8ClampedArray(w * h);
  for (let i = 0; i < a.length; i++) a[i] = d[i * 4 + 3];
  return a;
}

/** Offline fallback: flood-fill from the border using the border colour. */
function quickAlpha() {
  const W = S.work.width, H = S.work.height;
  const k = Math.min(1, 900 / Math.max(W, H));
  const w = Math.max(2, Math.round(W * k)), h = Math.max(2, Math.round(H * k));
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(S.work, 0, 0, w, h);
  const d = ctx.getImageData(0, 0, w, h).data;
  // reference colour = median of the border ring
  const ring = [];
  for (let x = 0; x < w; x++) { ring.push((x) * 4, ((h - 1) * w + x) * 4); }
  for (let y = 0; y < h; y++) { ring.push((y * w) * 4, (y * w + w - 1) * 4); }
  const med = ch => { const v = ring.map(i => d[i + ch]).sort((a, b) => a - b); return v[v.length >> 1]; };
  const ref = [med(0), med(1), med(2)];
  const tol = num('tolerance', 60);
  const isBg = p => { const i = p * 4; return Math.hypot(d[i] - ref[0], d[i + 1] - ref[1], d[i + 2] - ref[2]) < tol; };
  const seen = new Uint8Array(w * h), q = new Int32Array(w * h); let qs = 0, qe = 0;
  const push = p => { if (!seen[p] && isBg(p)) { seen[p] = 1; q[qe++] = p; } };
  for (let x = 0; x < w; x++) { push(x); push((h - 1) * w + x); }
  for (let y = 0; y < h; y++) { push(y * w); push(y * w + w - 1); }
  while (qs < qe) {
    const p = q[qs++], x = p % w;
    if (x > 0) push(p - 1); if (x < w - 1) push(p + 1);
    if (p >= w) push(p - w); if (p < w * (h - 1)) push(p + w);
  }
  const a = new Uint8ClampedArray(w * h);
  for (let i = 0; i < a.length; i++) a[i] = seen[i] ? 0 : 255;
  // keep only the largest foreground blob (drops speckles in the background)
  keepLargest(a, w, h);
  // upscale matte to the working size (bilinear = soft edge)
  const m = document.createElement('canvas'); m.width = w; m.height = h;
  const mc = m.getContext('2d'), mi = mc.createImageData(w, h);
  for (let i = 0; i < a.length; i++) { mi.data[i * 4 + 3] = a[i]; }
  mc.putImageData(mi, 0, 0);
  const big = document.createElement('canvas'); big.width = W; big.height = H;
  const bc = big.getContext('2d', { willReadFrequently: true });
  bc.imageSmoothingQuality = 'high'; bc.drawImage(m, 0, 0, W, H);
  const bd = bc.getImageData(0, 0, W, H).data;
  const out = new Uint8ClampedArray(W * H);
  for (let i = 0; i < out.length; i++) out[i] = bd[i * 4 + 3];
  const removed = 1 - a.reduce((s, v) => s + (v ? 1 : 0), 0) / a.length;
  return { alpha: out, removed };
}

function keepLargest(a, w, h) {
  const lab = new Int32Array(w * h), sizes = [0]; let n = 0;
  const st = new Int32Array(w * h);
  for (let s = 0; s < a.length; s++) {
    if (!a[s] || lab[s]) continue;
    n++; let sp = 0, size = 0; st[sp++] = s; lab[s] = n;
    while (sp) {
      const p = st[--sp]; size++; const x = p % w;
      if (x > 0 && a[p - 1] && !lab[p - 1]) { lab[p - 1] = n; st[sp++] = p - 1; }
      if (x < w - 1 && a[p + 1] && !lab[p + 1]) { lab[p + 1] = n; st[sp++] = p + 1; }
      if (p >= w && a[p - w] && !lab[p - w]) { lab[p - w] = n; st[sp++] = p - w; }
      if (p < w * (h - 1) && a[p + w] && !lab[p + w]) { lab[p + w] = n; st[sp++] = p + w; }
    }
    sizes.push(size);
  }
  if (n < 2) return;
  let best = 1; for (let i = 2; i <= n; i++) if (sizes[i] > sizes[best]) best = i;
  for (let i = 0; i < a.length; i++) if (lab[i] !== best) a[i] = 0;
}

/* box blur on a Float32 matte (separable, running sums) */
function boxBlur(src, w, h, R) {
  const tmp = new Float32Array(w * h), out = new Float32Array(w * h), inv = 1 / (2 * R + 1);
  for (let y = 0; y < h; y++) {
    const o = y * w; let sum = 0;
    for (let x = -R; x <= R; x++) sum += src[o + clamp(x, 0, w - 1)];
    for (let x = 0; x < w; x++) {
      tmp[o + x] = sum * inv;
      sum += src[o + Math.min(w - 1, x + R + 1)] - src[o + Math.max(0, x - R)];
    }
  }
  for (let x = 0; x < w; x++) {
    let sum = 0;
    for (let y = -R; y <= R; y++) sum += tmp[clamp(y, 0, h - 1) * w + x];
    for (let y = 0; y < h; y++) {
      out[y * w + x] = sum * inv;
      sum += tmp[Math.min(h - 1, y + R + 1) * w + x] - tmp[Math.max(0, y - R) * w + x];
    }
  }
  return out;
}

/** Turn the raw matte into the final alpha: trim the fringe and soften the edge. */
function refineAlpha(a, w, h, soften, trim) {
  const out = new Uint8ClampedArray(a.length);
  if (soften <= 0 && trim <= 0) { out.set(a); return out; }
  const k = Math.max(w, h) / 1000;
  const s = soften * k, t = trim * k;
  const R = Math.max(1, Math.round(s + t));
  const f = new Float32Array(a.length); for (let i = 0; i < f.length; i++) f[i] = a[i] / 255;
  const b = boxBlur(f, w, h, R);
  const theta = clamp(0.5 + t / (2 * R), 0.5, 0.92);
  const half = Math.max(0.5, s) / (2 * R);
  const lo = theta - half, span = 2 * half;
  for (let i = 0; i < out.length; i++) {
    let v = clamp((b[i] - lo) / span, 0, 1);
    v = v * v * (3 - 2 * v);                         // smoothstep
    out[i] = Math.round(Math.max(v * 255, 0));
  }
  return out;
}

function buildLayer() {
  if (!S.alpha || !S.work) { S.layer = null; S.bbox = null; S.srcId++; return; }
  const w = S.work.width, h = S.work.height;
  const alpha = refineAlpha(S.alpha, w, h, num('soften', 1), num('trim', 1));
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(S.work, 0, 0);
  const im = ctx.getImageData(0, 0, w, h), d = im.data;
  let x0 = w, x1 = -1, y0 = h, y1 = -1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const v = alpha[y * w + x]; d[(y * w + x) * 4 + 3] = v;
    if (v > 128) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  }
  ctx.putImageData(im, 0, 0);
  S.layer = c; S.srcId++;
  S.bbox = x1 >= 0 ? { x0, x1, y0, y1 } : null;
}

async function removeBackground() {
  if (!S.work) return toast('Upload a photo first.', true);
  if (S.busy) return;
  S.busy = true; $('removeBgBtn').disabled = true;
  const mode = modeValue();
  try {
    if (mode === 'quick') {
      showProgress('Detecting background…', null);
      await sleep(30);
      const r = quickAlpha();
      if (r.removed < 0.01) toast('Very little background was detected. Try a higher tolerance or an AI mode.', true);
      S.alpha = r.alpha;
    } else {
      try { S.alpha = await aiAlpha(mode); }
      catch (err) {
        console.error('AI background removal failed:', err);
        toast('AI model could not be loaded (' + (err && err.message || 'unknown') + '). Switched to Quick mode.', true, 6000);
        document.querySelector('input[name="mode"][value="quick"]').checked = true; updateModeUI();
        S.alpha = quickAlpha().alpha;
      }
    }
    buildLayer();
    autoCenter();
    setStatus('Background removed — adjust edge softness / trim if needed');
    toast('Background removed ✓');
  } catch (e) {
    console.error(e); toast('Background removal failed: ' + (e && e.message || e), true, 6000);
  } finally {
    hideProgress(); S.busy = false; $('removeBgBtn').disabled = false; redraw();
  }
}

function restoreOriginal() {
  S.alpha = null; S.layer = null; S.bbox = null; S.srcId++;
  setStatus('Original photo restored'); redraw();
}

const refineSoon = debounce(() => { if (S.alpha) { buildLayer(); redraw(); } }, 60);

/* ---------- export ---------- */
function toBlob(canvas, type, q) { return new Promise(r => canvas.toBlob(r, type, q)); }

function download(blob, name) {
  const a = document.createElement('a'); a.download = name; a.href = URL.createObjectURL(blob);
  document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}

async function exportPhoto() {
  if (!S.work) return toast('Upload a photo first.', true);
  const [w, h] = photoMM(), dpi = num('dpi', 300), fmtSel = $('photoFormat').value;
  const c = document.createElement('canvas');
  paintPhoto(c, mm2px(w, dpi), mm2px(h, dpi));
  const base = `passport-photo-${fmt(w)}x${fmt(h)}mm`;
  if (fmtSel === 'png') return download(await toBlob(c, 'image/png'), `${base}-${dpi}dpi.png`);

  const maxKB = num('maxKB', 0);
  let blob = await toBlob(c, 'image/jpeg', 0.95), cur = c, note = '';
  if (maxKB > 0 && blob.size > maxKB * 1024) {
    for (let attempt = 0; attempt < 10; attempt++) {
      let lo = 0.35, hi = 0.95, best = null;
      for (let i = 0; i < 7; i++) {
        const mid = (lo + hi) / 2, b = await toBlob(cur, 'image/jpeg', mid);
        if (b.size <= maxKB * 1024) { best = b; lo = mid; } else hi = mid;
      }
      if (best) { blob = best; break; }
      const nc = document.createElement('canvas');             // still too big → shrink pixels
      nc.width = Math.round(cur.width * 0.88); nc.height = Math.round(cur.height * 0.88);
      const nctx = nc.getContext('2d'); nctx.imageSmoothingQuality = 'high'; nctx.drawImage(cur, 0, 0, nc.width, nc.height);
      cur = nc; blob = await toBlob(cur, 'image/jpeg', 0.35);
      if (blob.size <= maxKB * 1024) break;
    }
    note = ` (${Math.round(blob.size / 1024)} KB, ${cur.width}×${cur.height} px)`;
  }
  download(blob, `${base}.jpg`);
  if (note) toast('Saved' + note);
}

const IS_IOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
function safeDpi(dpi, wmm, hmm) {
  const lim = IS_IOS ? 15e6 : 70e6; let d = dpi;
  while (d > 100 && mm2px(wmm, d) * mm2px(hmm, d) > lim) d = d > 300 ? 300 : d > 200 ? 200 : 150;
  if (d !== dpi) toast(`Page is too large for this device at ${dpi} DPI — exported at ${d} DPI.`, false, 5000);
  return d;
}

async function sheetCanvasAt(dpi) {
  const [pw0, ph0] = paperMM(); dpi = safeDpi(dpi, pw0, ph0);
  const c = document.createElement('canvas');
  const L = renderSheet(c, dpi);
  if (!L.fit && !confirm('Some photos do not fit inside the page. Continue anyway?')) return null;
  return { c, L };
}

async function exportSheetPng() {
  if (!S.work) return toast('Upload a photo first.', true);
  const dpi = num('dpi', 300), r = await sheetCanvasAt(dpi); if (!r) return;
  download(await toBlob(r.c, 'image/png'), `passport-print-sheet-${dpi}dpi.png`);
}

/** Minimal single-page PDF that embeds a JPEG at the exact paper size. */
function buildPdf(jpeg, pxW, pxH, wMM, hMM) {
  const enc = new TextEncoder(), pw = (wMM / 25.4 * 72).toFixed(2), ph = (hMM / 25.4 * 72).toFixed(2);
  const parts = [], offs = []; let pos = 0;
  const add = x => { const b = typeof x === 'string' ? enc.encode(x) : x; parts.push(b); pos += b.length; };
  const obj = (n, body) => { offs[n] = pos; add(`${n} 0 obj\n${body}\nendobj\n`); };
  add('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n');
  obj(1, '<</Type/Catalog/Pages 2 0 R>>');
  obj(2, '<</Type/Pages/Kids[3 0 R]/Count 1>>');
  obj(3, `<</Type/Page/Parent 2 0 R/MediaBox[0 0 ${pw} ${ph}]/Resources<</XObject<</Im0 4 0 R>>>>/Contents 5 0 R>>`);
  offs[4] = pos;
  add(`4 0 obj\n<</Type/XObject/Subtype/Image/Width ${pxW}/Height ${pxH}/ColorSpace/DeviceRGB/BitsPerComponent 8/Filter/DCTDecode/Length ${jpeg.length}>>\nstream\n`);
  add(jpeg); add('\nendstream\nendobj\n');
  const content = `q ${pw} 0 0 ${ph} 0 0 cm /Im0 Do Q`;
  obj(5, `<</Length ${content.length}>>\nstream\n${content}\nendstream`);
  const xref = pos;
  let x = 'xref\n0 6\n0000000000 65535 f \n';
  for (let i = 1; i <= 5; i++) x += String(offs[i]).padStart(10, '0') + ' 00000 n \n';
  add(x + `trailer\n<</Size 6/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF`);
  return new Blob(parts, { type: 'application/pdf' });
}

async function exportSheetPdf() {
  if (!S.work) return toast('Upload a photo first.', true);
  const dpi = Math.min(300, num('dpi', 300)), r = await sheetCanvasAt(dpi); if (!r) return;
  const jpg = new Uint8Array(await (await toBlob(r.c, 'image/jpeg', 0.95)).arrayBuffer());
  download(buildPdf(jpg, r.c.width, r.c.height, r.L.pw, r.L.ph), `passport-print-sheet-${r.L.pw}x${r.L.ph}mm.pdf`);
}

async function printSheet() {
  if (!S.work) return toast('Upload a photo first.', true);
  const r = await sheetCanvasAt(300); if (!r) return;
  const url = URL.createObjectURL(await toBlob(r.c, 'image/png'));
  const f = document.createElement('iframe');
  f.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0';
  document.body.appendChild(f);
  const doc = f.contentWindow.document;
  doc.open();
  doc.write(`<!doctype html><html><head><title>Passport photos</title><style>@page{size:${r.L.pw}mm ${r.L.ph}mm;margin:0}html,body{margin:0;padding:0}img{display:block;width:${r.L.pw}mm;height:${r.L.ph}mm}</style></head><body><img id="i" src="${url}"></body></html>`);
  doc.close();
  const img = doc.getElementById('i');
  const go = () => { f.contentWindow.focus(); f.contentWindow.print(); setTimeout(() => { f.remove(); URL.revokeObjectURL(url); }, 60000); };
  if (img.complete) go(); else img.onload = go;
  toast('In the print dialog choose “Actual size / 100%” and turn off headers & footers.', false, 7000);
}

/* ---------- reset ---------- */
function resetAll() {
  if (S.work && !confirm('Reset the photo and all settings?')) return;
  S.work = S.alpha = S.layer = S.bbox = null; S.srcId++; S.rot90 = 0; S.flip = false; S.sheetDX = S.sheetDY = 0; S.bg = '#ffffff';
  $('fileInput').value = '';
  const defaults = { zoom: 100, moveX: 0, moveY: 0, angle: 0, brightness: 100, contrast: 100, saturation: 100, soften: 1, trim: 1, tolerance: 60 };
  Object.entries(defaults).forEach(([k, v]) => $(k).value = v);
  $('bgColor').value = '#ffffff';
  document.querySelectorAll('.swatch').forEach(s => s.classList.toggle('selected', s.dataset.color === '#ffffff'));
  $('emptyState').hidden = false; setStatus('Waiting for image'); syncOutputs(); redraw();
}

/* ---------- events ---------- */
function bind() {
  // upload
  $('browseBtn').onclick = e => { e.stopPropagation(); $('fileInput').click(); };
  $('fileInput').onchange = e => loadFile(e.target.files[0]);
  const dz = $('dropZone');
  ['dragenter', 'dragover'].forEach(ev => window.addEventListener(ev, e => { if (e.dataTransfer && [...e.dataTransfer.types].includes('Files')) { e.preventDefault(); dz.classList.add('drag'); } }));
  ['dragleave', 'drop'].forEach(ev => window.addEventListener(ev, e => { if (ev === 'drop' || e.target === document.documentElement) dz.classList.remove('drag'); }));
  window.addEventListener('drop', e => { if (e.dataTransfer && e.dataTransfer.files.length) { e.preventDefault(); loadFile(e.dataTransfer.files[0]); } });
  window.addEventListener('paste', e => {
    const it = [...(e.clipboardData?.items || [])].find(i => i.type.startsWith('image/'));
    if (it) { loadFile(it.getAsFile()); }
  });

  // size
  $('preset').onchange = () => { $('customSize').hidden = $('preset').value !== 'custom'; updateDimensionUI(); };
  ['customW', 'customH'].forEach(id => $(id).oninput = updateDimensionUI);
  $('dpi').onchange = updateDimensionUI;

  // sliders
  ['zoom', 'moveX', 'moveY', 'angle', 'brightness', 'contrast', 'saturation'].forEach(id => $(id).oninput = () => { syncOutputs(); redraw(); });
  ['soften', 'trim'].forEach(id => $(id).oninput = () => { syncOutputs(); refineSoon(); });
  $('tolerance').oninput = syncOutputs;

  // nudging (photo + sheet share the same press-and-hold pad function)
  bindPad('nudgePad', nudge, autoCenter);
  bindPad('sheetPad', (dx, dy) => { S.sheetDX += dx * 0.5; S.sheetDY += dy * 0.5; redraw(); }, () => { S.sheetDX = S.sheetDY = 0; redraw(); });
  $('autoCenterBtn').onclick = autoCenter; $('hCenterBtn').onclick = centerH; $('vCenterBtn').onclick = centerV;
  $('fitBtn').onclick = fitAndCenter; $('autoFitBtn').onclick = autoFitHead;
  const so = v => () => { S.showOrig = v; redraw(); };
  ['pointerdown'].forEach(e => $('origBtn').addEventListener(e, so(true)));
  ['pointerup', 'pointerleave', 'pointercancel'].forEach(e => $('origBtn').addEventListener(e, so(false)));
  $('sheetCenterBtn').onclick = () => { S.sheetDX = S.sheetDY = 0; redraw(); };
  $('rotL').onclick = () => { S.rot90 = (S.rot90 + 3) % 4; reCenterIfCut(); };
  $('rotR').onclick = () => { S.rot90 = (S.rot90 + 1) % 4; reCenterIfCut(); };
  $('flipBtn').onclick = () => { S.flip = !S.flip; reCenterIfCut(); };

  // background
  document.querySelectorAll('.swatch').forEach(b => b.onclick = () => {
    S.bg = b.dataset.color; $('bgColor').value = S.bg;
    document.querySelectorAll('.swatch').forEach(x => x.classList.toggle('selected', x === b)); redraw();
  });
  $('bgColor').oninput = e => { S.bg = e.target.value; document.querySelectorAll('.swatch').forEach(x => x.classList.remove('selected')); redraw(); };
  document.querySelectorAll('input[name="mode"]').forEach(r => r.onchange = updateModeUI);
  $('removeBgBtn').onclick = removeBackground;
  $('restoreBgBtn').onclick = restoreOriginal;

  // guides
  const guides = () => { $('guideFace').toggleAttribute('hidden', !$('guideToggle').checked); $('guideGrid').toggleAttribute('hidden', !$('gridToggle').checked); };
  $('guideToggle').onchange = $('gridToggle').onchange = guides; guides();

  // print sheet
  ['paper', 'orientation', 'copies', 'columns', 'margin', 'gap', 'cutLines'].forEach(id => $(id).addEventListener('input', redraw));
  $('fillPageBtn').onclick = () => {
    const L = computeLayout();
    if (L.maxCols < 1 || L.maxRows < 1) return toast('The photo is larger than the page. Reduce margins or choose a bigger paper.', true);
    $('columns').value = L.maxCols; $('copies').value = L.maxCols * L.maxRows; redraw();
  };

  // export
  $('downloadPhoto').onclick = exportPhoto;
  $('downloadSheet').onclick = exportSheetPng;
  $('downloadPdf').onclick = exportSheetPdf;
  $('printBtn').onclick = printSheet;
  $('resetBtn').onclick = resetAll;
}

/* ---------- remember settings ---------- */
const SAVE_IDS = ['preset', 'customW', 'customH', 'paper', 'orientation', 'copies', 'columns', 'margin', 'gap', 'cutLines', 'dpi', 'photoFormat', 'maxKB', 'stepSize', 'soften', 'trim', 'tolerance'];
function saveSettings() {
  try {
    const o = { bg: S.bg, mode: modeValue(), guide: $('guideToggle').checked, grid: $('gridToggle').checked };
    SAVE_IDS.forEach(id => o[id] = $(id).value);
    localStorage.setItem('pps-settings', JSON.stringify(o));
  } catch { /* private mode */ }
}
function loadSettings() {
  try {
    const o = JSON.parse(localStorage.getItem('pps-settings') || 'null'); if (!o) return;
    SAVE_IDS.forEach(id => { if (o[id] != null && $(id)) $(id).value = o[id]; });
    $('customSize').hidden = $('preset').value !== 'custom';
    if (o.bg) { S.bg = o.bg; $('bgColor').value = o.bg; document.querySelectorAll('.swatch').forEach(x => x.classList.toggle('selected', x.dataset.color === o.bg)); }
    const r = document.querySelector(`input[name="mode"][value="${o.mode}"]`); if (r) r.checked = true;
    $('guideToggle').checked = o.guide !== false; $('gridToggle').checked = !!o.grid;
  } catch { /* ignore corrupt data */ }
}

/* ---------- offline / caching ---------- */
if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol)) {
  window.addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch(() => {}));
}

/* ---------- boot ---------- */
loadSettings();
bind();
syncOutputs();
updateModeUI();
updateDimensionUI();
document.addEventListener('change', saveSettings);
document.addEventListener('input', debounce(saveSettings, 300));

// test hook (harmless in production)
window.__pps = { estimateHead, autoFitHead, S, computeLayout, subjectCenterMoveX, buildLayer, refineAlpha, loadFile };
})();
