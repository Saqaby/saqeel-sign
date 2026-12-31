/* وقّع مستنداتك
 * كل المعالجة تتم داخل المتصفح. لا يُرسل أي ملف إلى أي خادم.
 *
 * نظام الإحداثيات:
 *  تُحفظ مواضع العناصر (x, y, w, h) بوحدة "نقطة PDF" على عرض الصفحة كما تظهر
 *  (viewport بمقياس 1 مع دوران الصفحة)، ومن أعلى يسار الصفحة. لذلك لا يتأثر الموضع
 *  بالتكبير أو التصغير. وعند التصدير تُحوَّل الإحداثيات إلى فضاء PDF الفعلي عبر
 *  viewport.convertToPdfPoint التي تعالج الدوران وإزاحة صندوق الصفحة (CropBox).
 */
(() => {
  'use strict';

  const pdfjsLib = window.pdfjsLib;
  const { PDFDocument, degrees } = window.PDFLib;
  // ملف العامل محمّل مسبقًا عبر <script>، فيعمل PDF.js دون خادم (file://)
  pdfjsLib.GlobalWorkerOptions.workerSrc = 'lib/pdf.worker.min.js';

  const $ = (id) => document.getElementById(id);
  const viewer = $('viewer'), pagesEl = $('pages'), emptyEl = $('empty');
  const fileInput = $('fileInput');

  const MIN_ZOOM = 0.25, MAX_ZOOM = 4;

  const state = {
    pdf: null,          // مستند PDF.js
    bytes: null,        // البايتات الأصلية (Uint8Array)
    fileName: '',
    pages: [],          // { vp, el, canvas, overlay, renderedZoom, task }
    zoom: 1,
    items: [],          // { id, type:'sig'|'stamp'|'text', page, x, y, w, h, src }
    selectedId: null,
    history: [],
    dirty: false,
    currentPage: 0,
  };
  let nextId = 1;

  /* ------------------------------------------------------------------ */
  /* أدوات عامة                                                          */
  /* ------------------------------------------------------------------ */
  let toastTimer;
  function toast(msg, isErr = false) {
    const t = $('toast');
    t.textContent = msg;
    t.classList.toggle('err', isErr);
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (t.hidden = true), isErr ? 5000 : 2600);
  }
  function busy(on, text) {
    $('busy').hidden = !on;
    if (text) $('busyText').textContent = text;
  }
  const clamp = (v, a, b) => Math.min(Math.max(v, a), b);

  // نافذة تأكيد داخل الصفحة (بديل confirm الذي لا يعمل في النسخة المستضافة)
  function ask(message, yesLabel = 'متابعة', noLabel = 'إلغاء', focusNo = false) {
    return new Promise((resolve) => {
      const m = $('askModal');
      $('askText').textContent = message;
      $('askYes').textContent = yesLabel;
      $('askNo').textContent = noLabel;
      m.hidden = false;
      $(focusNo ? 'askNo' : 'askYes').focus();
      const done = (v) => {
        m.hidden = true;
        $('askYes').onclick = $('askNo').onclick = null;
        resolve(v);
      };
      $('askYes').onclick = () => done(true);
      $('askNo').onclick = () => done(false);
    });
  }

  // في النسخة المستضافة على claude.ai يتم الحفظ عبر قدرة "downloads"
  const downloadsReady = (window.claude && typeof window.claude.use === 'function')
    ? window.claude.use('downloads').catch(() => null)
    : Promise.resolve(null);

  function updateButtons() {
    const has = !!state.pdf;
    $('btnSign').disabled = !has;
    $('btnStamp').disabled = !has;
    $('btnText').disabled = !has;
    $('btnDownload').disabled = !has;
    $('btnShare').disabled = !has;
    $('btnNew').disabled = !has;
    $('btnUndo').disabled = state.history.length === 0;
    $('btnDelete').disabled = !state.selectedId;
  }

  /* ------------------------------------------------------------------ */
  /* تحميل المستند                                                       */
  /* ------------------------------------------------------------------ */
  const isPdfFile = (f) => f.type === 'application/pdf' || /\.pdf$/i.test(f.name);
  const isImageFile = (f) => /^image\//.test(f.type) || /\.(png|jpe?g|webp|gif|bmp|heic|heif)$/i.test(f.name);

  // يقبل ملف PDF، أو صورة أو أكثر تتحول كل منها إلى صفحة في مستند PDF
  async function openFile(list) {
    const files = [...(list || [])];
    if (!files.length) return;
    const pdfFile = files.find(isPdfFile);
    const images = pdfFile ? [] : files.filter(isImageFile);
    if (!pdfFile && !images.length) {
      fileInput.value = '';
      return toast('الرجاء اختيار ملف PDF أو صورة (JPG أو PNG)', true);
    }
    if (!(await confirmDiscard())) {
      fileInput.value = '';
      return;
    }

    busy(true, images.length ? 'جارٍ تحويل الصور إلى PDF…' : 'جارٍ فتح المستند…');
    try {
      const bytes = pdfFile ? new Uint8Array(await pdfFile.arrayBuffer()) : await imagesToPdf(images);
      const name = pdfFile ? pdfFile.name : images[0].name.replace(/\.[^.]+$/, '') + '.pdf';
      // نسخة لـ PDF.js لأن البايتات قد تُنقل/تُستهلك
      const pdf = await pdfjsLib.getDocument({ data: bytes.slice(), isEvalSupported: false }).promise;
      resetDocument();
      state.pdf = pdf;
      state.bytes = bytes;
      state.fileName = name;
      await buildPages();
      $('docName').textContent = name;
      $('docName').title = name;
      $('pageCount').textContent = pdf.numPages;
      $('pageInput').max = pdf.numPages;
      $('subbar').hidden = false;
      emptyEl.hidden = true;
      fitWidth();
      viewer.scrollTop = 0;
      updateButtons();
    } catch (e) {
      console.error(e);
      toast(e && e.name === 'PasswordException'
        ? 'هذا المستند محمي بكلمة مرور ولا يمكن فتحه'
        : images.length
          ? 'تعذّر قراءة الصورة. جرّب صورة بصيغة JPG أو PNG.'
          : 'تعذّر فتح الملف. تأكد أنه ملف PDF سليم.', true);
    } finally {
      busy(false);
      fileInput.value = '';
    }
  }

  // كل صورة صفحة بعرض A4 (أو A4 بالعرض للصور الأفقية) مع الحفاظ على نسبتها
  async function imagesToPdf(images) {
    const doc = await PDFDocument.create();
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    const MAX = 3000;
    for (const f of images) {
      const im = await loadImage(f);
      const s = Math.min(1, MAX / Math.max(im.naturalWidth, im.naturalHeight));
      canvas.width = Math.round(im.naturalWidth * s);
      canvas.height = Math.round(im.naturalHeight * s);
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(im, 0, 0, canvas.width, canvas.height);
      const jpg = await doc.embedJpg(dataUrlToBytes(canvas.toDataURL('image/jpeg', 0.92)));
      const w = canvas.width >= canvas.height ? 842 : 595;
      const h = w * canvas.height / canvas.width;
      doc.addPage([w, h]).drawImage(jpg, { x: 0, y: 0, width: w, height: h });
    }
    canvas.width = canvas.height = 0;
    return doc.save();
  }

  function resetDocument() {
    for (const p of state.pages) if (p.task) p.task.cancel();
    if (state.pdf) state.pdf.destroy();
    pageObserver.disconnect();
    pagesEl.innerHTML = '';
    Object.assign(state, {
      pdf: null, bytes: null, fileName: '', pages: [], items: [],
      selectedId: null, history: [], dirty: false, currentPage: 0,
    });
    closeSignaturePad(true);
  }

  // يحمي المستند الموقّع أو المختوم من الضياع قبل تنزيله أو مشاركته
  async function confirmDiscard() {
    if (!state.dirty || !state.items.length) return true;
    return ask('لم تحفظ المستند الحالي ولم تشاركه بعد، وسيضيع ما أضفته إليه. هل أنت متأكد من رغبتك في مستند جديد؟',
      'نعم، مستند جديد', 'لا، رجوع', true);
  }

  async function newDocument() {
    if (!(await confirmDiscard())) return;
    resetDocument();
    $('subbar').hidden = true;
    emptyEl.hidden = false;
    updateButtons();
  }

  async function buildPages() {
    const n = state.pdf.numPages;
    for (let i = 1; i <= n; i++) {
      const page = await state.pdf.getPage(i);
      const vp = page.getViewport({ scale: 1 }); // يشمل دوران الصفحة
      const el = document.createElement('div');
      el.className = 'page';
      el.dataset.index = i - 1;
      const canvas = document.createElement('canvas');
      canvas.className = 'pdf';
      const overlay = document.createElement('div');
      overlay.className = 'overlay';
      const num = document.createElement('div');
      num.className = 'page-num';
      num.textContent = i;
      el.append(canvas, overlay, num);
      pagesEl.appendChild(el);
      overlay.addEventListener('pointerdown', (ev) => {
        if (ev.target === overlay) select(null);
      });
      state.pages.push({ page, vp, el, canvas, overlay, renderedZoom: 0, task: null, visible: false });
    }
  }

  /* ------------------------------------------------------------------ */
  /* العرض والتكبير                                                      */
  /* ------------------------------------------------------------------ */
  const pageObserver = new IntersectionObserver((entries) => {
    for (const en of entries) {
      const p = state.pages[+en.target.dataset.index];
      if (!p) continue;
      p.visible = en.isIntersecting;
      if (p.visible) renderPage(p);
    }
  }, { root: viewer, rootMargin: '600px 0px' });

  function layoutPages() {
    const z = state.zoom;
    for (const p of state.pages) {
      p.el.style.width = p.vp.width * z + 'px';
      p.el.style.height = p.vp.height * z + 'px';
    }
    renderItems();
    $('zoomLabel').textContent = Math.round(z * 100) + '%';
  }

  async function renderPage(p) {
    const z = state.zoom;
    if (p.renderedZoom === z || !state.pdf || (pinch && p.renderedZoom)) return;
    if (p.task) { p.task.cancel(); p.task = null; }
    // متصفحات الجوال لا ترسم لوحة أكبر من نحو 16 مليون بكسل
    const dpr = Math.min(window.devicePixelRatio || 1, 3, Math.sqrt(16e6 / (p.vp.width * p.vp.height)) / z);
    const vp = p.page.getViewport({ scale: z * dpr });
    const tmp = document.createElement('canvas');
    tmp.width = Math.floor(vp.width);
    tmp.height = Math.floor(vp.height);
    const ctx = tmp.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, tmp.width, tmp.height);
    const task = p.page.render({ canvasContext: ctx, viewport: vp });
    p.task = task;
    try {
      await task.promise;
      if (p.task !== task) return;
      // نرسم على اللوحة الظاهرة بعد اكتمال الرسم لتجنب الوميض
      p.canvas.width = tmp.width;
      p.canvas.height = tmp.height;
      p.canvas.getContext('2d').drawImage(tmp, 0, 0);
      p.renderedZoom = z;
    } catch (e) {
      if (e && e.name !== 'RenderingCancelledException') console.error(e);
    } finally {
      if (p.task === task) p.task = null;
    }
  }

  // النقطة من المستند الواقعة تحت موضع على الشاشة، لتبقى تحته بعد التكبير
  function anchorAt(x, y) {
    let best = null, bestD = Infinity;
    for (const p of state.pages) {
      const r = p.el.getBoundingClientRect();
      const d = y < r.top ? r.top - y : y > r.bottom ? y - r.bottom : 0;
      if (d < bestD) { bestD = d; best = { el: p.el, fx: (x - r.left) / r.width, fy: (y - r.top) / r.height }; }
    }
    return best;
  }
  function holdAnchor(a, x, y) {
    const r = a.el.getBoundingClientRect();
    viewer.scrollLeft += r.left + a.fx * r.width - x;
    viewer.scrollTop += r.top + a.fy * r.height - y;
  }

  // at: موضع التكبير على الشاشة (منتصف المعاينة إن لم يُحدد)، و null لعدم تثبيت أي نقطة
  function setZoom(z, at) {
    z = clamp(Math.round(z * 100) / 100, MIN_ZOOM, MAX_ZOOM);
    if (!state.pdf) { state.zoom = z; return; }
    if (at === undefined) {
      const r = viewer.getBoundingClientRect();
      at = { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }
    const anchor = at && anchorAt(at.x, at.y);
    state.zoom = z;
    layoutPages();
    if (anchor) holdAnchor(anchor, at.x, at.y);
    for (const p of state.pages) {
      pageObserver.unobserve(p.el);
      pageObserver.observe(p.el);
    }
  }

  // التكبير بالإصبعين: نغيّر الأبعاد فقط أثناء الحركة، ثم نعيد الرسم بوضوح عند رفع الإصبع
  let pinch = null, cancelDrag = null;
  function pinchTo(z, x, y) {
    state.zoom = z = clamp(z, MIN_ZOOM, MAX_ZOOM);
    for (const p of state.pages) {
      p.el.style.width = p.vp.width * z + 'px';
      p.el.style.height = p.vp.height * z + 'px';
    }
    for (const it of state.items) {
      const el = pagesEl.querySelector(`.item[data-id="${it.id}"]`);
      if (el) positionEl(el, it);
    }
    $('zoomLabel').textContent = Math.round(z * 100) + '%';
    holdAnchor(pinch.anchor, x, y);
  }
  function endPinch() {
    if (!pinch) return;
    const at = pinch.at;
    pinch = null;
    setZoom(state.zoom, at);
  }
  const fingers = ([a, b]) => ({
    x: (a.clientX + b.clientX) / 2, y: (a.clientY + b.clientY) / 2,
    d: Math.max(1, Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY)),
  });
  viewer.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 2 || !state.pdf) return;
    if (e.cancelable) e.preventDefault();
    if (cancelDrag) cancelDrag();
    const f = fingers(e.touches);
    pinch = { zoom: state.zoom, d: f.d, anchor: anchorAt(f.x, f.y), at: f };
  }, { passive: false });
  viewer.addEventListener('touchmove', (e) => {
    if (!pinch || e.touches.length < 2) return;
    if (e.cancelable) e.preventDefault();
    const f = pinch.at = fingers(e.touches);
    pinchTo(pinch.zoom * f.d / pinch.d, f.x, f.y);
  }, { passive: false });
  for (const type of ['touchend', 'touchcancel']) {
    viewer.addEventListener(type, (e) => { if (e.touches.length < 2) endPinch(); });
  }

  function fitWidth() {
    if (!state.pages.length) return;
    const maxW = Math.max(...state.pages.map((p) => p.vp.width));
    const avail = viewer.clientWidth - 48 - 16;
    setZoom(clamp(avail / maxW, MIN_ZOOM, 1.6), null);
  }

  function updateCurrentPage() {
    if (!state.pages.length) return;
    const mid = viewer.getBoundingClientRect().top + viewer.clientHeight / 2;
    let best = 0, bestDist = Infinity;
    state.pages.forEach((p, i) => {
      const r = p.el.getBoundingClientRect();
      const d = mid < r.top ? r.top - mid : mid > r.bottom ? mid - r.bottom : 0;
      if (d < bestDist) { bestDist = d; best = i; }
    });
    state.currentPage = best;
    if (document.activeElement !== $('pageInput')) $('pageInput').value = best + 1;
  }

  function goToPage(i) {
    i = clamp(i, 0, state.pages.length - 1);
    const p = state.pages[i];
    viewer.scrollTop = p.el.offsetTop - 16;
    state.currentPage = i;
    $('pageInput').value = i + 1;
  }

  /* ------------------------------------------------------------------ */
  /* العناصر (التوقيع والختم)                                            */
  /* ------------------------------------------------------------------ */
  function snapshot() {
    return state.items.map((it) => ({ ...it }));
  }
  function pushHistory() {
    state.history.push(snapshot());
    if (state.history.length > 100) state.history.shift();
    state.dirty = true;
    updateButtons();
  }
  function undo() {
    if (!state.history.length) return;
    state.items = state.history.pop();
    state.dirty = true;
    if (!state.items.find((i) => i.id === state.selectedId)) state.selectedId = null;
    renderItems();
    updateButtons();
  }

  function select(id) {
    state.selectedId = id;
    for (const el of pagesEl.querySelectorAll('.item')) {
      el.classList.toggle('selected', +el.dataset.id === id);
      placeBar(el);
    }
    updateButtons();
  }

  function deleteItem(id = state.selectedId) {
    if (!id) return;
    pushHistory();
    state.items = state.items.filter((i) => i.id !== id);
    state.selectedId = null;
    renderItems();
    updateButtons();
  }

  // يضع عنصرًا جديدًا في منتصف الجزء الظاهر من الصفحة الحالية
  function addItem(type, src, ratio, defaultWidth, extra) {
    updateCurrentPage();
    const pi = state.currentPage;
    const p = state.pages[pi];
    let w = Math.min(defaultWidth, p.vp.width * (type === 'text' ? 0.9 : 0.45));
    let h = w / ratio;
    const maxH = p.vp.height * 0.3;
    if (h > maxH) { h = maxH; w = h * ratio; }

    const vr = viewer.getBoundingClientRect();
    const pr = p.el.getBoundingClientRect();
    const top = Math.max(vr.top, pr.top), bottom = Math.min(vr.bottom, pr.bottom);
    const left = Math.max(vr.left, pr.left), right = Math.min(vr.right, pr.right);
    let cx = p.vp.width / 2, cy = p.vp.height / 2;
    if (bottom > top && right > left) {
      cx = ((left + right) / 2 - pr.left) / state.zoom;
      cy = ((top + bottom) / 2 - pr.top) / state.zoom;
    }
    // إزاحة بسيطة حتى لا يتطابق عنصران فوق بعضهما
    const offset = state.items.filter((i) => i.page === pi).length * 12;
    const it = {
      ...extra, id: nextId++, type, page: pi, src,
      w, h,
      x: clamp(cx - w / 2 + offset, 0, p.vp.width - w),
      y: clamp(cy - h / 2 + offset, 0, p.vp.height - h),
    };
    pushHistory();
    state.items.push(it);
    state.selectedId = it.id;
    renderItems();
    updateButtons();
  }

  function renderItems() {
    for (const el of pagesEl.querySelectorAll('.item')) el.remove();
    for (const it of state.items) {
      const p = state.pages[it.page];
      if (!p) continue;
      const el = document.createElement('div');
      el.className = 'item' + (it.id === state.selectedId ? ' selected' : '');
      el.dataset.id = it.id;
      el.title = ITEM_LABEL[it.type][1];
      const img = document.createElement('img');
      img.src = it.src;
      img.draggable = false;
      img.alt = it.text || ITEM_LABEL[it.type][0];
      el.appendChild(img);
      for (const c of ['nw', 'ne', 'sw', 'se']) {
        const h = document.createElement('div');
        h.className = 'h ' + c;
        h.dataset.corner = c;
        el.appendChild(h);
      }
      // شريط صغير فوق العنصر المحدد: تعديل النص + الألوان + حذف
      const bar = document.createElement('div');
      bar.className = 'item-bar';
      bar.addEventListener('pointerdown', (e) => e.stopPropagation());
      if (it.type === 'text') {
        const ed = document.createElement('button');
        ed.className = 'edit';
        ed.textContent = 'تعديل';
        ed.addEventListener('click', (e) => { e.stopPropagation(); openText(it.id); });
        bar.appendChild(ed);
        el.addEventListener('dblclick', (e) => { if (!bar.contains(e.target)) openText(it.id); });
      }
      if (it.type !== 'stamp') {
        for (const [color, label] of INK_COLORS) {
          const sw = document.createElement('button');
          sw.className = 'ink' + (it.color === color ? ' on' : '');
          sw.style.setProperty('--c', color);
          sw.title = 'اللون: ' + label;
          sw.addEventListener('click', (e) => { e.stopPropagation(); recolorItem(it.id, color); });
          bar.appendChild(sw);
        }
      }
      const x = document.createElement('button');
      x.className = 'x';
      x.textContent = 'حذف';
      x.addEventListener('click', (e) => { e.stopPropagation(); deleteItem(it.id); });
      bar.appendChild(x);
      el.appendChild(bar);
      positionEl(el, it);
      el.addEventListener('pointerdown', (e) => startInteraction(e, it, el));
      p.overlay.appendChild(el);
      placeBar(el);
    }
  }

  const ITEM_LABEL = {
    sig: ['توقيع', 'التوقيع — اسحب لتحريكه'],
    stamp: ['ختم', 'الختم — اسحب لتحريكه'],
    text: ['نص', 'النص — اسحب لتحريكه، وانقر مرتين لتعديله'],
  };

  const INK_COLORS = [['#0b1f5c', 'أزرق داكن'], ['#111111', 'أسود'], ['#1d4ed8', 'أزرق']];

  // يعيد تلوين التوقيع أو النص بلون واحد مع الحفاظ على شفافية حوافه
  async function recolorItem(id, color) {
    const it = state.items.find((i) => i.id === id);
    if (!it || it.color === color) return;
    const im = new Image();
    im.src = it.src;
    await im.decode();
    const c = document.createElement('canvas');
    c.width = im.naturalWidth; c.height = im.naturalHeight;
    const ctx = c.getContext('2d');
    ctx.drawImage(im, 0, 0);
    ctx.globalCompositeOperation = 'source-in';
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, c.width, c.height);
    pushHistory();
    it.src = c.toDataURL('image/png');
    it.color = color;
    renderItems();
  }

  function positionEl(el, it) {
    const z = state.zoom;
    el.style.left = it.x * z + 'px';
    el.style.top = it.y * z + 'px';
    el.style.width = it.w * z + 'px';
    el.style.height = it.h * z + 'px';
    placeBar(el);
  }

  // يبقي شريط العنصر داخل حدود الصفحة عندما يكون العنصر قرب حافتها
  function placeBar(el) {
    const bar = el.querySelector('.item-bar');
    if (!bar || !bar.offsetWidth) return;
    const half = bar.offsetWidth / 2, c = el.offsetLeft + el.offsetWidth / 2;
    const pageW = el.parentElement.clientWidth;
    const shift = pageW > half * 2 ? clamp(c, half, pageW - half) - c : 0;
    bar.style.setProperty('--shift', shift + 'px');
    bar.classList.toggle('below', el.offsetTop < bar.offsetHeight + 10);
  }

  /* ------------------------------------------------------------------ */
  /* خطوط المحاذاة الذكية                                                */
  /* ------------------------------------------------------------------ */
  // أسطر نص الصفحة (بداية السطر ونهايته وخط القاعدة) تُقرأ مرة واحدة عند أول سحب
  function loadTextLines(p) {
    if (p.textLines !== undefined) return;
    p.textLines = [];
    p.page.getTextContent().then((tc) => {
      const lines = [];
      for (const t of tc.items) {
        if (!t.str || !t.str.trim()) continue;
        const [, b, c, , e, f] = t.transform;
        if (Math.abs(b) > 0.01 || Math.abs(c) > 0.01) continue;
        const p0 = p.vp.convertToViewportPoint(e, f), p1 = p.vp.convertToViewportPoint(e + t.width, f);
        if (Math.abs(p0[1] - p1[1]) > 1) continue;
        const x0 = Math.min(p0[0], p1[0]), x1 = Math.max(p0[0], p1[0]), y = p0[1];
        const line = lines.find((l) => Math.abs(l.y - y) < 2);
        if (line) { line.x0 = Math.min(line.x0, x0); line.x1 = Math.max(line.x1, x1); }
        else lines.push({ y, x0, x1 });
      }
      p.textLines = lines;
    }).catch(() => {});
  }

  function guideTargets(pi, selfId) {
    const p = state.pages[pi];
    const xs = [p.vp.width / 2], ys = [p.vp.height / 2];
    for (const o of state.items) {
      if (o.page !== pi || o.id === selfId) continue;
      xs.push(o.x, o.x + o.w / 2, o.x + o.w);
      ys.push(o.y, o.y + o.h / 2, o.y + o.h);
      if (o.base) ys.push(o.y + o.h * o.base);
    }
    for (const l of p.textLines || []) { xs.push(l.x0, l.x1); ys.push(l.y); }
    return { xs, ys };
  }

  // أقرب محاذاة لبداية العنصر أو منتصفه أو نهايته ضمن مسافة الجذب
  function snapAxis(pos, size, targets, tol, offs = [0, size / 2, size]) {
    let best = null;
    for (const v of targets) {
      for (const off of offs) {
        const d = v - (pos + off);
        if (Math.abs(d) <= tol && (!best || Math.abs(d) < Math.abs(best.d))) best = { d, v };
      }
    }
    return best;
  }

  function showGuides(p, vx, hy) {
    for (const g of pagesEl.querySelectorAll('.guide')) g.remove();
    if (!p) return;
    const z = state.zoom;
    if (vx != null) {
      const g = document.createElement('div');
      g.className = 'guide v';
      g.style.left = vx * z + 'px';
      p.overlay.appendChild(g);
    }
    if (hy != null) {
      const g = document.createElement('div');
      g.className = 'guide h';
      g.style.top = hy * z + 'px';
      p.overlay.appendChild(g);
    }
  }

  // سحب / تغيير الحجم
  function startInteraction(e, it, el) {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    e.preventDefault();
    if (pinch || cancelDrag) return; // إصبع ثانية: تكبير لا سحب
    select(it.id);
    const corner = e.target.dataset && e.target.dataset.corner;
    const z = state.zoom;
    const before = { ...it };
    const startX = e.clientX, startY = e.clientY;
    const elRect = el.getBoundingClientRect();
    const ratio = it.w / it.h;
    let moved = false;
    el.setPointerCapture(e.pointerId);
    loadTextLines(state.pages[it.page]);

    // الركن الثابت عند تغيير الحجم
    const anchor = corner && {
      x: corner.includes('w') ? it.x + it.w : it.x,
      y: corner.includes('n') ? it.y + it.h : it.y,
    };

    const onMove = (ev) => {
      const dx = ev.clientX - startX, dy = ev.clientY - startY;
      if (!moved && Math.hypot(dx, dy) < 2) return;
      moved = true;
      if (corner) {
        const p = state.pages[it.page];
        const pr = p.el.getBoundingClientRect();
        const px = (ev.clientX - pr.left) / z, py = (ev.clientY - pr.top) / z;
        // أقصى عرض متاح داخل الصفحة في اتجاه السحب
        const maxW = Math.min(
          corner.includes('w') ? anchor.x : p.vp.width - anchor.x,
          (corner.includes('n') ? anchor.y : p.vp.height - anchor.y) * ratio,
        );
        let w = Math.max(Math.abs(px - anchor.x), Math.abs(py - anchor.y) * ratio);
        w = clamp(w, 12, Math.max(12, maxW));
        const h = w / ratio;
        it.w = w; it.h = h;
        it.x = corner.includes('w') ? anchor.x - w : anchor.x;
        it.y = corner.includes('n') ? anchor.y - h : anchor.y;
        positionEl(el, it);
      } else {
        // تحديد الصفحة الواقعة تحت مركز العنصر (يسمح بنقله بين الصفحات)
        const left = elRect.left + dx, top = elRect.top + dy;
        const cx = left + elRect.width / 2, cy = top + elRect.height / 2;
        let target = it.page, bestD = Infinity;
        state.pages.forEach((p, i) => {
          const r = p.el.getBoundingClientRect();
          const ddx = cx < r.left ? r.left - cx : cx > r.right ? cx - r.right : 0;
          const ddy = cy < r.top ? r.top - cy : cy > r.bottom ? cy - r.bottom : 0;
          const d = ddx + ddy;
          if (d < bestD) { bestD = d; target = i; }
        });
        const tp = state.pages[target];
        if (it.w > tp.vp.width || it.h > tp.vp.height) target = it.page; // لا يتسع
        const p = state.pages[target];
        const pr = p.el.getBoundingClientRect();
        it.x = clamp((left - pr.left) / z, 0, p.vp.width - it.w);
        it.y = clamp((top - pr.top) / z, 0, p.vp.height - it.h);
        // الجذب إلى خطوط المحاذاة (يُعطَّل بالضغط على Alt أثناء السحب)
        let gx = null, gy = null;
        if (!ev.altKey) {
          loadTextLines(p);
          const { xs, ys } = guideTargets(target, it.id);
          const tol = 6 / z;
          const sx = snapAxis(it.x, it.w, xs, tol), 
            // النص يجلس على خط السطر نفسه لا على حافة إطاره
            sy = snapAxis(it.y, it.h, ys, tol, it.base ? [it.h * it.base] : undefined);
          if (sx) { it.x = clamp(it.x + sx.d, 0, p.vp.width - it.w); gx = sx.v; }
          if (sy) { it.y = clamp(it.y + sy.d, 0, p.vp.height - it.h); gy = sy.v; }
        }
        showGuides(p, gx, gy);
        if (target !== it.page) {
          it.page = target;
          p.overlay.appendChild(el);
          el.setPointerCapture(ev.pointerId);
        }
        positionEl(el, it);
      }
    };
    const stop = () => {
      cancelDrag = null;
      showGuides(null);
      el.removeEventListener('pointermove', onMove);
      el.removeEventListener('pointerup', onUp);
      el.removeEventListener('pointercancel', onUp);
    };
    cancelDrag = () => {
      stop();
      Object.assign(it, before);
      if (el.parentElement !== state.pages[it.page].overlay) state.pages[it.page].overlay.appendChild(el);
      positionEl(el, it);
    };
    const onUp = () => {
      stop();
      if (moved) {
        const after = { ...it };
        Object.assign(it, before);
        pushHistory();
        Object.assign(it, after);
      }
    };
    el.addEventListener('pointermove', onMove);
    el.addEventListener('pointerup', onUp);
    el.addEventListener('pointercancel', onUp);
  }

  function nudge(dx, dy) {
    const it = state.items.find((i) => i.id === state.selectedId);
    if (!it) return;
    const p = state.pages[it.page];
    pushHistory();
    it.x = clamp(it.x + dx, 0, p.vp.width - it.w);
    it.y = clamp(it.y + dy, 0, p.vp.height - it.h);
    const el = pagesEl.querySelector(`.item[data-id="${it.id}"]`);
    if (el) positionEl(el, it);
  }

  /* ------------------------------------------------------------------ */
  /* المحفوظات: تواقيع وأختام يختار المستخدم حفظها على جهازه فقط          */
  /* ------------------------------------------------------------------ */
  const library = (() => {
    let dbp = null;
    const open = () => dbp || (dbp = new Promise((res, rej) => {
      const r = indexedDB.open('saqeel-sign', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('library', { keyPath: 'id' });
      r.onsuccess = () => res(r.result);
      r.onerror = () => { dbp = null; rej(r.error); };
    }));
    const run = async (mode, fn) => {
      const db = await open();
      return new Promise((res, rej) => {
        const t = db.transaction('library', mode);
        const req = fn(t.objectStore('library'));
        t.oncomplete = () => res(req.result);
        t.onerror = () => rej(t.error);
      });
    };
    return {
      available: 'indexedDB' in window,
      async list(kind) {
        try {
          const all = await run('readonly', (s) => s.getAll());
          return all.filter((i) => i.kind === kind).sort((a, b) => a.created - b.created);
        } catch { return []; }
      },
      put: (item) => run('readwrite', (s) => s.put(item)),
      remove: (id) => run('readwrite', (s) => s.delete(id)),
    };
  })();

  const KIND = {
    sig: { one: 'التوقيع', saved: 'تواقيعي المحفوظة', fresh: 'رسم توقيع جديد', name: 'توقيعي' },
    stamp: { one: 'الختم', saved: 'الأختام المحفوظة', fresh: 'رفع ختم جديد', name: 'ختم الجمعية' },
  };
  const startNew = (kind) => (kind === 'sig' ? openSignaturePad() : addStamp());

  // يعرض المحفوظات إن وُجدت، وإلا يبدأ بإنشاء جديد مباشرة
  async function chooseOrNew(kind) {
    const items = await library.list(kind);
    if (!items.length) return startNew(kind);
    openPicker(kind, items);
  }

  const libModal = $('libModal');
  function openPicker(kind, items) {
    $('libTitle').textContent = KIND[kind].saved;
    $('libNew').textContent = KIND[kind].fresh;
    $('libNew').onclick = () => { libModal.hidden = true; startNew(kind); };
    $('libUpload').hidden = kind !== 'sig';
    const list = $('libList');
    list.replaceChildren();
    for (const it of items) {
      const card = document.createElement('div');
      card.className = 'lib-card';
      const pick = document.createElement('button');
      pick.className = 'lib-pick';
      pick.title = 'إضافة إلى المستند';
      const img = document.createElement('img');
      img.src = it.src; img.alt = '';
      const label = document.createElement('span');
      label.textContent = it.name;
      pick.append(img, label);
      pick.onclick = () => {
        libModal.hidden = true;
        addItem(kind, it.src, it.ratio, it.width);
      };
      const del = document.createElement('button');
      del.className = 'lib-del';
      del.title = 'حذف من الجهاز';
      del.textContent = '×';
      del.onclick = async () => {
        if (!(await ask(`حذف «${it.name}» من هذا الجهاز؟`, 'حذف'))) return;
        await library.remove(it.id);
        card.remove();
        if (!list.children.length) { libModal.hidden = true; toast('لم يبقَ شيء محفوظ'); }
      };
      card.append(pick, del);
      list.append(card);
    }
    libModal.hidden = false;
  }
  $('libClose').onclick = () => (libModal.hidden = true);

  // بعد إنشاء توقيع أو ختم جديد: عرض خيار حفظه
  const saveModal = $('saveModal');
  function offerSave(kind, src, ratio, width) {
    if (!library.available) return;
    $('saveTitle').textContent = `حفظ ${KIND[kind].one} على هذا الجهاز؟`;
    $('saveImg').src = src;
    const name = $('saveName');
    name.value = KIND[kind].name;
    saveModal.hidden = false;
    name.focus();
    name.select();
    const close = () => { saveModal.hidden = true; $('saveYes').onclick = $('saveNo').onclick = null; };
    $('saveNo').onclick = close;
    $('saveYes').onclick = async () => {
      const item = {
        id: `${kind}-${Date.now()}`, kind, src, ratio, width,
        name: name.value.trim() || KIND[kind].name, created: Date.now(),
      };
      close();
      try {
        await library.put(item);
        toast(`تم الحفظ ✓ ستجده عند الضغط على «${kind === 'sig' ? 'إضافة توقيع' : 'إضافة الختم'}»`);
      } catch {
        toast('تعذّر الحفظ في هذا المتصفح', true);
      }
    };
  }
  $('saveName').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('saveYes').click(); });

  /* ------------------------------------------------------------------ */
  /* الختم                                                               */
  /* ------------------------------------------------------------------ */
  const stampInput = document.createElement('input');
  stampInput.type = 'file';
  stampInput.accept = 'image/png,image/jpeg,image/webp,.png,.jpg,.jpeg,.webp';
  stampInput.hidden = true;
  document.body.appendChild(stampInput);

  function addStamp() {
    stampInput.value = '';
    stampInput.click();
  }

  stampInput.onchange = async () => {
    const file = stampInput.files[0];
    stampInput.value = '';
    if (!file) return;
    if (!/^image\/(png|jpeg|webp)$/.test(file.type) && !/\.(png|jpe?g|webp)$/i.test(file.name)) {
      return toast('الرجاء اختيار صورة الختم بصيغة PNG أو JPG', true);
    }
    busy(true, 'جارٍ تجهيز الختم…');
    let stamp = null;
    try {
      stamp = await prepareStamp(file);
      addItem('stamp', stamp.src, stamp.ratio, 115);
    } catch (e) {
      console.error(e);
      toast('تعذّر قراءة صورة الختم. جرّب صورة أخرى بصيغة PNG أو JPG.', true);
    } finally {
      busy(false);
    }
    if (stamp) offerSave('stamp', stamp.src, stamp.ratio, 115);
  };

  // صورة توقيع جاهزة (ممسوحة أو مصوّرة): تُعالج مثل الختم ثم تُضاف كتوقيع
  const sigInput = document.createElement('input');
  sigInput.type = 'file';
  sigInput.accept = 'image/png,image/jpeg,image/webp,.png,.jpg,.jpeg,.webp';
  sigInput.hidden = true;
  document.body.appendChild(sigInput);
  const pickSigImage = () => { sigInput.value = ''; sigInput.click(); };
  $('sigUpload').onclick = () => { closeSignaturePad(true); pickSigImage(); };
  $('libUpload').onclick = () => { libModal.hidden = true; pickSigImage(); };
  sigInput.onchange = async () => {
    const file = sigInput.files[0];
    sigInput.value = '';
    if (!file) return;
    if (!isImageFile(file)) return toast('الرجاء اختيار صورة التوقيع بصيغة PNG أو JPG', true);
    busy(true, 'جارٍ تجهيز التوقيع…');
    let sig = null;
    try {
      sig = await prepareStamp(file);
      addItem('sig', sig.src, sig.ratio, 150);
    } catch (e) {
      console.error(e);
      toast('تعذّر قراءة صورة التوقيع. جرّب صورة أخرى بصيغة PNG أو JPG.', true);
    } finally {
      busy(false);
    }
    if (sig) offerSave('sig', sig.src, sig.ratio, 150);
  };

  function loadImage(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const im = new Image();
      im.onload = () => { URL.revokeObjectURL(url); resolve(im); };
      im.onerror = () => { URL.revokeObjectURL(url); reject(new Error('bad image')); };
      im.src = url;
    });
  }

  // يجهّز صورة الختم: يجعل الخلفية البيضاء شفافة (إن لم تكن الصورة شفافة أصلًا)
  // ثم يقصّ الحواف الفارغة ويعيد صورة PNG
  async function prepareStamp(file) {
    const im = await loadImage(file);
    const MAX = 1600;
    const s = Math.min(1, MAX / Math.max(im.naturalWidth, im.naturalHeight));
    const w = Math.max(1, Math.round(im.naturalWidth * s));
    const h = Math.max(1, Math.round(im.naturalHeight * s));
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(im, 0, 0, w, h);
    const img = ctx.getImageData(0, 0, w, h);
    const d = img.data;

    let transparent = 0;
    for (let i = 3; i < d.length; i += 4) if (d[i] < 250) transparent++;
    const hasAlpha = transparent > (w * h) * 0.01;

    if (!hasAlpha) {
      // لون الورق = وسيط بكسلات الحواف، فتُزال الخلفية حتى لو كانت رمادية أو مصفرّة (صورة بالجوال)
      const edge = [[], [], []];
      const sample = (x, y) => { const i = (y * w + x) * 4; edge[0].push(d[i]); edge[1].push(d[i + 1]); edge[2].push(d[i + 2]); };
      const step = Math.max(1, Math.floor(Math.max(w, h) / 200));
      for (let x = 0; x < w; x += step) { sample(x, 0); sample(x, h - 1); }
      for (let y = 0; y < h; y += step) { sample(0, y); sample(w - 1, y); }
      const median = (a) => a.sort((p, q) => p - q)[a.length >> 1];
      let bg = edge.map(median);
      if (Math.min(...bg) < 120) bg = [255, 255, 255];
      const bgm = Math.min(...bg);
      const HI = bgm - 14, LO = HI - 55; // ما فوق HI يصبح شفافًا تمامًا
      for (let i = 0; i < d.length; i += 4) {
        const r = d[i], g = d[i + 1], b = d[i + 2];
        const m = Math.min(r, g, b);
        // كلما اقترب البكسل من لون الورق قلّ تعتيمه
        const a = m >= HI ? 0 : Math.min(1, (HI - m) / (HI - LO));
        if (a <= 0) { d[i + 3] = 0; continue; }
        // فصل لون الحبر عن لون الورق
        d[i] = clamp(Math.round(bg[0] - (bg[0] - r) / a), 0, 255);
        d[i + 1] = clamp(Math.round(bg[1] - (bg[1] - g) / a), 0, 255);
        d[i + 2] = clamp(Math.round(bg[2] - (bg[2] - b) / a), 0, 255);
        d[i + 3] = Math.round(a * 255);
      }
      ctx.putImageData(img, 0, 0);
    }

    // قص الحواف الشفافة
    let x0 = w, y0 = h, x1 = -1, y1 = -1;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        if (d[(y * w + x) * 4 + 3] > 10) {
          if (x < x0) x0 = x; if (x > x1) x1 = x;
          if (y < y0) y0 = y; if (y > y1) y1 = y;
        }
      }
    }
    if (x1 < 0) throw new Error('empty image');
    const cw = x1 - x0 + 1, ch = y1 - y0 + 1;
    const out = document.createElement('canvas');
    out.width = cw; out.height = ch;
    out.getContext('2d').drawImage(c, x0, y0, cw, ch, 0, 0, cw, ch);
    return { src: out.toDataURL('image/png'), ratio: cw / ch };
  }

  /* ------------------------------------------------------------------ */
  /* لوحة التوقيع اليدوي                                                */
  /* ------------------------------------------------------------------ */
  const sigModal = $('sigModal'), sigCanvas = $('sigCanvas');
  const sigCtx = sigCanvas.getContext('2d');
  const SIG_RES = 3; // دقة عالية للحصول على توقيع واضح عند الطباعة
  const sig = { color: '#0b1f5c', width: 3, drawing: false, last: null, mid: null, bbox: null, strokes: 0 };

  function openSignaturePad() {
    sigModal.hidden = false;
    const r = sigCanvas.getBoundingClientRect();
    sigCanvas.width = Math.round(r.width * SIG_RES);
    sigCanvas.height = Math.round(r.height * SIG_RES);
    clearSignature();
  }
  // لا نحتفظ بأي رسم بعد إغلاق النافذة
  function closeSignaturePad() {
    sigModal.hidden = true;
    sig.drawing = false;
    sigCtx.clearRect(0, 0, sigCanvas.width, sigCanvas.height);
    sig.bbox = null; sig.strokes = 0;
  }
  function clearSignature() {
    sigCtx.clearRect(0, 0, sigCanvas.width, sigCanvas.height);
    sig.bbox = null;
    sig.strokes = 0;
    $('sigApply').disabled = true;
    $('sigHint').hidden = false;
  }
  function sigPoint(e) {
    const r = sigCanvas.getBoundingClientRect();
    return {
      x: (e.clientX - r.left) * SIG_RES,
      y: (e.clientY - r.top) * SIG_RES,
      p: e.pointerType === 'pen' && e.pressure > 0 ? e.pressure : 0.5,
    };
  }
  function grow(pt, lw) {
    const pad = lw;
    if (!sig.bbox) sig.bbox = { x0: pt.x - pad, y0: pt.y - pad, x1: pt.x + pad, y1: pt.y + pad };
    else {
      sig.bbox.x0 = Math.min(sig.bbox.x0, pt.x - pad); sig.bbox.y0 = Math.min(sig.bbox.y0, pt.y - pad);
      sig.bbox.x1 = Math.max(sig.bbox.x1, pt.x + pad); sig.bbox.y1 = Math.max(sig.bbox.y1, pt.y + pad);
    }
  }
  const lineW = (pt) => sig.width * SIG_RES * (0.55 + pt.p * 0.9);

  sigCanvas.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    sigCanvas.setPointerCapture(e.pointerId);
    sig.drawing = true;
    const pt = sigPoint(e);
    sig.last = pt; sig.mid = pt;
    sigCtx.fillStyle = sig.color;
    const lw = lineW(pt);
    sigCtx.beginPath();
    sigCtx.arc(pt.x, pt.y, lw / 2, 0, Math.PI * 2);
    sigCtx.fill();
    grow(pt, lw);
    $('sigHint').hidden = true;
  });
  sigCanvas.addEventListener('pointermove', (e) => {
    if (!sig.drawing) return;
    const events = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
    for (const ce of (events.length ? events : [e])) {
      const pt = sigPoint(ce);
      const mid = { x: (sig.last.x + pt.x) / 2, y: (sig.last.y + pt.y) / 2, p: (sig.last.p + pt.p) / 2 };
      const lw = lineW(mid);
      sigCtx.strokeStyle = sig.color;
      sigCtx.lineWidth = lw;
      sigCtx.lineCap = 'round';
      sigCtx.lineJoin = 'round';
      sigCtx.beginPath();
      sigCtx.moveTo(sig.mid.x, sig.mid.y);
      sigCtx.quadraticCurveTo(sig.last.x, sig.last.y, mid.x, mid.y);
      sigCtx.stroke();
      grow(pt, lw);
      sig.last = pt; sig.mid = mid;
    }
  });
  const endStroke = () => {
    if (!sig.drawing) return;
    sig.drawing = false;
    sig.strokes++;
    $('sigApply').disabled = false;
  };
  sigCanvas.addEventListener('pointerup', endStroke);
  sigCanvas.addEventListener('pointercancel', endStroke);

  function applySignature() {
    if (!sig.bbox || !sig.strokes) return;
    const b = sig.bbox;
    const x0 = Math.max(0, Math.floor(b.x0)), y0 = Math.max(0, Math.floor(b.y0));
    const x1 = Math.min(sigCanvas.width, Math.ceil(b.x1)), y1 = Math.min(sigCanvas.height, Math.ceil(b.y1));
    const w = x1 - x0, h = y1 - y0;
    if (w < 4 || h < 4) return toast('التوقيع صغير جدًا، ارسمه مرة أخرى', true);
    // قص التوقيع إلى حدوده بخلفية شفافة
    const out = document.createElement('canvas');
    out.width = w; out.height = h;
    out.getContext('2d').drawImage(sigCanvas, x0, y0, w, h, 0, 0, w, h);
    const src = out.toDataURL('image/png');
    // العرض الافتراضي متناسب مع حجم الرسم داخل اللوحة
    const cssW = w / SIG_RES;
    closeSignaturePad(true);
    const width = clamp(cssW * 0.4, 70, 190);
    addItem('sig', src, w / h, width);
    offerSave('sig', src, w / h, width);
  }

  /* ------------------------------------------------------------------ */
  /* الكتابة: الاسم والتاريخ وغيرهما                                     */
  /* ------------------------------------------------------------------ */
  const textModal = $('textModal'), textInput = $('textInput');
  const TEXT_SIZE = 14; // حجم الخط الافتراضي بنقاط PDF
  const text = { color: '#111111', editing: null };

  // يرسم النص صورة شفافة عالية الدقة، فيتولى المتصفح تشكيل الحروف العربية واتجاهها
  async function drawText(value, color) {
    const PX = TEXT_SIZE * 8, LINE = PX * 1.5, PAD = PX * 0.12;
    const font = `500 ${PX}px Tajawal, "Segoe UI", Tahoma, Arial, sans-serif`;
    await document.fonts.load(font, value).catch(() => {});
    const lines = value.split('\n');
    const c = document.createElement('canvas');
    let ctx = c.getContext('2d');
    ctx.font = font;
    const textW = Math.max(...lines.map((l) => ctx.measureText(l).width));
    const s = Math.min(1, 8000 / textW);
    c.width = Math.ceil((textW + PAD * 2) * s);
    c.height = Math.ceil(LINE * lines.length * s);
    ctx = c.getContext('2d');
    ctx.scale(s, s);
    const first = value.match(/\p{L}/u);
    const rtl = !!first && /[\u0590-\u08ff\ufb1d-\ufefc]/.test(first[0]);
    ctx.font = font;
    ctx.fillStyle = color;
    ctx.direction = rtl ? 'rtl' : 'ltr';
    ctx.textAlign = rtl ? 'right' : 'left';
    ctx.textBaseline = 'alphabetic';
    lines.forEach((l, i) => ctx.fillText(l, rtl ? textW + PAD : PAD, LINE * (i + 0.72)));
    return {
      src: c.toDataURL('image/png'), rtl,
      w: c.width / s / 8, h: c.height / s / 8, // بنقاط PDF عند الحجم الافتراضي
      base: (lines.length - 1 + 0.72) / lines.length,
    };
  }

  function setTextColor(color) {
    text.color = color;
    for (const s of textModal.querySelectorAll('.swatch')) s.classList.toggle('active', s.dataset.color === color);
  }

  function openText(id = null) {
    const it = id && state.items.find((i) => i.id === id);
    text.editing = it ? it.id : null;
    $('textTitle').textContent = it ? 'تعديل النص' : 'اكتب النص';
    $('textApply').textContent = it ? 'حفظ التعديل' : 'إضافة إلى المستند';
    textInput.value = it ? it.text : '';
    if (it) setTextColor(it.color);
    const now = new Date();
    $('dateHijri').textContent = formatDate(now, 'islamic-umalqura') + 'هـ';
    $('dateGreg').textContent = formatDate(now, 'gregory') + 'م';
    $('textApply').disabled = !textInput.value.trim();
    textModal.hidden = false;
    textInput.focus();
  }

  function formatDate(date, calendar) {
    const parts = new Intl.DateTimeFormat(`en-u-ca-${calendar}-nu-latn`, { year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(date);
    const get = (t) => parts.find((p) => p.type === t).value;
    return `${get('year')}/${get('month')}/${get('day')}`;
  }

  // يُدرج التاريخ في موضع المؤشر، فيمكن كتابة «التاريخ:» قبله
  function insertText(value) {
    const a = textInput.selectionStart;
    const gap = a > 0 && !/\s$/.test(textInput.value.slice(0, a)) ? ' ' : '';
    textInput.setRangeText(gap + value, a, textInput.selectionEnd, 'end');
    $('textApply').disabled = false;
    textInput.focus();
  }

  async function applyText() {
    const value = textInput.value.replace(/\r/g, '').trim();
    if (!value || textModal.hidden) return;
    const { color, editing } = text;
    textModal.hidden = true;
    const t = await drawText(value, color);
    const extra = { text: value, color, base: t.base, natW: t.w };
    const it = editing && state.items.find((i) => i.id === editing);
    if (!it) return addItem('text', t.src, t.w / t.h, t.w, extra);
    if (it.text === value && it.color === color) return;
    // يبقى حجم الخط الذي اختاره المستخدم، وتبقى بداية السطر في مكانها
    const p = state.pages[it.page];
    const k = Math.min(it.w / it.natW, p.vp.width / t.w, p.vp.height / t.h);
    const w = t.w * k, h = t.h * k;
    pushHistory();
    Object.assign(it, extra, {
      src: t.src, w, h,
      x: clamp(t.rtl ? it.x + it.w - w : it.x, 0, p.vp.width - w),
      y: clamp(it.y, 0, p.vp.height - h),
    });
    renderItems();
  }

  /* ------------------------------------------------------------------ */
  /* التصدير                                                             */
  /* ------------------------------------------------------------------ */
  function dataUrlToBytes(url) {
    const bin = atob(url.split(',')[1]);
    const a = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) a[i] = bin.charCodeAt(i);
    return a;
  }

  // المستند المحمي: نعيد بناءه من صفحات مرسومة بدقة عالية (≈216 نقطة/بوصة)
  async function flattenToImages() {
    const out = await PDFDocument.create();
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    const SCALE = 3;
    for (let i = 0; i < state.pages.length; i++) {
      busy(true, `جارٍ تجهيز المستند المحمي… (${i + 1}/${state.pages.length})`);
      const page = await state.pdf.getPage(i + 1);
      const vp = page.getViewport({ scale: SCALE });
      canvas.width = Math.ceil(vp.width);
      canvas.height = Math.ceil(vp.height);
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvasContext: ctx, viewport: vp }).promise;
      const jpg = await out.embedJpg(dataUrlToBytes(canvas.toDataURL('image/jpeg', 0.92)));
      const w = vp.width / SCALE, h = vp.height / SCALE;
      out.addPage([w, h]).drawImage(jpg, { x: 0, y: 0, width: w, height: h });
    }
    canvas.width = canvas.height = 0;
    return out;
  }

  async function exportPdf(deliver, action) {
    if (!state.pdf) return;
    if (!state.items.length &&
        !(await ask('لم تُضف شيئًا إلى المستند بعد. هل تريد المتابعة بالمستند كما هو؟', action))) return;
    busy(true, 'جارٍ إنشاء ملف PDF…');
    try {
      let doc = await PDFDocument.load(state.bytes, { ignoreEncryption: true, updateMetadata: false });
      const encrypted = doc.isEncrypted;
      // pdf-lib لا يشفّر ما يضيفه، فيقرأ العارض التوقيع في ملف مشفّر بيانات تالفة
      if (encrypted) doc = await flattenToImages();
      const pages = doc.getPages();
      const cache = new Map();
      for (const it of state.items) {
        let img = cache.get(it.src);
        if (!img) {
          img = await doc.embedPng(dataUrlToBytes(it.src));
          cache.set(it.src, img);
        }
        const vp = state.pages[it.page].vp;
        if (encrypted) {
          pages[it.page].drawImage(img, { x: it.x, y: vp.height - it.y - it.h, width: it.w, height: it.h });
          continue;
        }
        // الركن السفلي الأيسر للعنصر كما يظهر ← نقطة في فضاء PDF
        const [px, py] = vp.convertToPdfPoint(it.x, it.y + it.h);
        pages[it.page].drawImage(img, {
          x: px, y: py, width: it.w, height: it.h,
          // تدوير الصورة بمقدار دوران الصفحة حتى تظهر معتدلة
          rotate: degrees(((vp.rotation % 360) + 360) % 360),
        });
      }
      const out = await doc.save({ useObjectStreams: false });
      const base = state.fileName.replace(/\.pdf$/i, '');
      busy(false);
      await deliver(out, `${base} - موقع.pdf`);
    } catch (e) {
      console.error(e);
      toast('تعذّر إنشاء الملف: ' + (e && e.message ? e.message : e), true);
    } finally {
      busy(false);
    }
  }

  async function saveSigned(bytes, name) {
    if (!(await download(bytes, name))) return;
    state.dirty = false;
    toast('تم حفظ المستند الموقّع ✓');
  }

  const canShareFiles = !!navigator.canShare &&
    navigator.canShare({ files: [new File(['x'], 'x.pdf', { type: 'application/pdf' })] });

  async function shareSigned(bytes, name) {
    const data = { files: [new File([bytes], name, { type: 'application/pdf' })] };
    try {
      try {
        await navigator.share(data);
      } catch (e) {
        // المتصفح يشترط ضغطة حديثة، وقد تنتهي مهلتها أثناء تجهيز ملف كبير
        if (e.name !== 'NotAllowedError') throw e;
        if (!(await ask('المستند الموقّع جاهز.', 'مشاركة'))) return;
        await navigator.share(data);
      }
      state.dirty = false;
    } catch (e) {
      if (e.name === 'AbortError') return;
      console.error(e);
      toast('تعذّرت المشاركة. نزّل المستند ثم شاركه من ملفات جهازك.', true);
    }
  }

  async function download(bytes, name) {
    const dl = await downloadsReady;
    if (dl) {
      try {
        await dl.save({ filename: name, data: new Blob([bytes], { type: 'application/pdf' }) });
        return true;
      } catch (e) {
        if (e && e.code === 'declined') toast('لم يتم حفظ الملف');
        else if (e && e.code === 'rate_limited') toast('نافذة الحفظ مفتوحة بالفعل، انتظر قليلًا ثم أعد المحاولة', true);
        else toast('تعذّر حفظ الملف في هذه الصفحة', true);
        return false;
      }
    }
    saveViaLink(bytes, name);
    return true;
  }

  function saveViaLink(bytes, name) {
    const blob = new Blob([bytes], { type: 'application/pdf' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }

  /* ------------------------------------------------------------------ */
  /* الأحداث                                                             */
  /* ------------------------------------------------------------------ */
  $('btnUpload').onclick = $('btnUpload2').onclick = () => fileInput.click();
  fileInput.onchange = () => openFile(fileInput.files);
  $('btnSign').onclick = () => chooseOrNew('sig');
  $('btnStamp').onclick = () => chooseOrNew('stamp');
  $('btnText').onclick = () => openText();
  $('textApply').onclick = applyText;
  $('textClose').onclick = () => (textModal.hidden = true);
  textInput.oninput = () => ($('textApply').disabled = !textInput.value.trim());
  $('dateHijri').onclick = (e) => insertText(e.currentTarget.textContent);
  $('dateGreg').onclick = (e) => insertText(e.currentTarget.textContent);
  for (const sw of textModal.querySelectorAll('.swatch')) sw.onclick = () => setTextColor(sw.dataset.color);
  $('btnUndo').onclick = undo;
  $('btnDelete').onclick = () => deleteItem();
  $('btnDownload').onclick = () => exportPdf(saveSigned, 'تنزيل');
  $('btnShare').onclick = () => exportPdf(shareSigned, 'مشاركة');
  $('btnShare').hidden = !canShareFiles;
  $('btnNew').onclick = newDocument;

  $('sigClear').onclick = clearSignature;
  $('sigApply').onclick = applySignature;
  $('sigClose').onclick = () => closeSignaturePad(true);
  sigModal.addEventListener('pointerdown', (e) => { if (e.target === sigModal) closeSignaturePad(true); });
  for (const sw of sigModal.querySelectorAll('.swatch')) {
    sw.onclick = () => {
      sigModal.querySelectorAll('.swatch').forEach((s) => s.classList.remove('active'));
      sw.classList.add('active');
      sig.color = sw.dataset.color;
    };
  }
  $('sigWidth').oninput = (e) => (sig.width = +e.target.value);

  $('btnZoomIn').onclick = () => setZoom(state.zoom * 1.2);
  $('btnZoomOut').onclick = () => setZoom(state.zoom / 1.2);
  $('btnFit').onclick = fitWidth;
  // ملاحظة: الواجهة من اليمين لليسار، لذا «السابق» على اليمين
  $('btnPrev').onclick = () => goToPage(state.currentPage - 1);
  $('btnNext').onclick = () => goToPage(state.currentPage + 1);
  $('pageInput').onchange = (e) => goToPage((+e.target.value || 1) - 1);

  let scrollRaf = 0;
  viewer.addEventListener('scroll', () => {
    cancelAnimationFrame(scrollRaf);
    scrollRaf = requestAnimationFrame(updateCurrentPage);
  });
  // تكبير المتصفح (Ctrl مع العجلة أو + و −، ولوحة اللمس) يُوجَّه إلى المستند ما دام مفتوحًا
  const modalOpen = () => !!document.querySelector('.modal:not([hidden])');
  window.addEventListener('wheel', (e) => {
    if (!e.ctrlKey || !state.pdf) return;
    e.preventDefault();
    if (modalOpen()) return;
    const at = viewer.contains(e.target) ? { x: e.clientX, y: e.clientY } : undefined;
    setZoom(state.zoom * (e.deltaY < 0 ? 1.1 : 1 / 1.1), at);
  }, { passive: false });
  document.addEventListener('keydown', (e) => {
    if (!(e.ctrlKey || e.metaKey) || e.altKey || !state.pdf) return;
    const step = { '+': 1.2, '=': 1.2, '-': 1 / 1.2, 0: 0 }[e.key];
    if (step === undefined) return;
    e.preventDefault();
    if (modalOpen()) return;
    if (step) setZoom(state.zoom * step); else fitWidth();
  });
  // Safari له أحداث تكبير خاصة: نمنع تكبير الصفحة، ونكبّر المستند بلوحة لمس الماك
  let gestureZoom = 1;
  document.addEventListener('gesturestart', (e) => { e.preventDefault(); gestureZoom = state.zoom; });
  document.addEventListener('gesturechange', (e) => {
    e.preventDefault();
    if (state.pdf && !navigator.maxTouchPoints && !modalOpen()) setZoom(gestureZoom * e.scale, { x: e.clientX, y: e.clientY });
  });

  // سحب الملف وإفلاته
  viewer.addEventListener('dragover', (e) => { e.preventDefault(); viewer.classList.add('dragover'); });
  viewer.addEventListener('dragleave', () => viewer.classList.remove('dragover'));
  viewer.addEventListener('drop', (e) => {
    e.preventDefault();
    viewer.classList.remove('dragover');
    if (e.dataTransfer.files && e.dataTransfer.files.length) openFile(e.dataTransfer.files);
  });

  document.addEventListener('keydown', (e) => {
    if (!$('askModal').hidden) {
      if (e.key === 'Escape') $('askNo').click();
      return;
    }
    if (!saveModal.hidden) {
      if (e.key === 'Escape') $('saveNo').click();
      return;
    }
    if (!libModal.hidden) {
      if (e.key === 'Escape') libModal.hidden = true;
      return;
    }
    if (!sigModal.hidden) {
      if (e.key === 'Escape') closeSignaturePad(true);
      return;
    }
    if (!textModal.hidden) {
      if (e.key === 'Escape') textModal.hidden = true;
      else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) applyText();
      return;
    }
    if (e.target.matches('input, textarea')) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); undo(); return; }
    if (!state.selectedId) return;
    const step = e.shiftKey ? 10 : 1;
    switch (e.key) {
      case 'Delete': case 'Backspace': e.preventDefault(); deleteItem(); break;
      case 'Escape': select(null); break;
      case 'ArrowLeft': e.preventDefault(); nudge(-step, 0); break;
      case 'ArrowRight': e.preventDefault(); nudge(step, 0); break;
      case 'ArrowUp': e.preventDefault(); nudge(0, -step); break;
      case 'ArrowDown': e.preventDefault(); nudge(0, step); break;
    }
  });

  window.addEventListener('beforeunload', (e) => {
    if (state.dirty && state.items.length) { e.preventDefault(); e.returnValue = ''; }
  });

  /* ------------------------------------------------------------------ */
  /* التثبيت كتطبيق                                                      */
  /* ------------------------------------------------------------------ */
  const btnInstall = $('btnInstall');
  const iosModal = $('iosModal');
  const installed = () =>
    matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  let installPrompt = null;

  if (!installed()) {
    if (isIOS) {
      btnInstall.hidden = false;
      // Chrome/Edge/Firefox على iOS تُظهر الخيار في الإصدارات الحديثة فقط
      $('iosNote').hidden = !/CriOS|FxiOS|EdgiOS|OPiOS/.test(navigator.userAgent);
    }
    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      installPrompt = e;
      btnInstall.hidden = false;
    });
  }
  window.addEventListener('appinstalled', () => {
    btnInstall.hidden = true;
    installPrompt = null;
    toast('تم تثبيت التطبيق ✓');
  });

  btnInstall.onclick = async () => {
    if (installPrompt) {
      installPrompt.prompt();
      const { outcome } = await installPrompt.userChoice;
      installPrompt = null;
      if (outcome === 'accepted') btnInstall.hidden = true;
    } else if (isIOS) {
      iosModal.hidden = false;
      $('iosOk').focus();
    }
  };
  $('iosOk').onclick = $('iosClose').onclick = () => (iosModal.hidden = true);
  iosModal.addEventListener('click', (e) => { if (e.target === iosModal) iosModal.hidden = true; });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !iosModal.hidden) iosModal.hidden = true;
  });

  if ('serviceWorker' in navigator && window.isSecureContext && !window.claude) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }

  // ملف وصل من قائمة «مشاركة» في تطبيق آخر: يُفتح ثم تُحذف نسخته المؤقتة من الجهاز
  async function openShared() {
    const flag = new URLSearchParams(location.search).get('shared');
    if (!flag) return;
    history.replaceState(null, '', location.pathname);
    const failed = () => toast('تعذّر استلام الملف. جرّب مشاركته مرة أخرى أو ارفعه من «رفع ملف».', true);
    try {
      const cache = await caches.open('shared-files');
      const files = [];
      for (const req of await cache.keys()) {
        const res = await cache.match(req);
        const name = decodeURIComponent(res.headers.get('X-Name') || 'مستند');
        files.push(new File([await res.blob()], name, { type: res.headers.get('Content-Type') }));
      }
      await caches.delete('shared-files');
      if (!files.length) return failed();
      await openFile(files);
    } catch (e) {
      console.error(e);
      failed();
    }
  }

  updateButtons();
  openShared();
})();
