import { EditorView, keymap, Decoration, WidgetType } from '@codemirror/view';
import { EditorState, Compartment, StateEffect, StateField, Annotation } from '@codemirror/state';
import { basicSetup } from 'codemirror';
import { indentWithTab } from '@codemirror/commands';
import { acceptCompletion } from '@codemirror/autocomplete';
import { setDiagnostics, lintGutter } from '@codemirror/lint';
import { oneDark } from '@codemirror/theme-one-dark';
import { latex } from 'codemirror-lang-latex';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { _t, setLang, getLang, LOCALE, translateDom } from './i18n.js';  // legacy build: polyfills for WebKit (the native app uses WKWebView)

pdfjs.GlobalWorkerOptions.workerSrc = 'pdf.worker.min.mjs';
// report client-side errors to the server log (~/.latex-studio/server.log) — the native app has no visible console
function clientLog(msg) { try { navigator.sendBeacon('/api/clientlog', String(msg).slice(0, 4000)); } catch {} }
addEventListener('error', e => clientLog(`error: ${e.message} @ ${e.filename}:${e.lineno}`));
addEventListener('unhandledrejection', e => clientLog('unhandledrejection: ' + (e.reason?.stack || e.reason)));

// language comes from the server settings (shared with server messages); static markup is translated before anything reads it
const BOOT = await fetch('/api/settings').then(r => r.json()).catch(() => ({ lang: 'en' }));
setLang(BOOT.lang); translateDom(document.body);

const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const LS = {
  get(k, d) { try { const v = localStorage.getItem('ls.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('ls.' + k, JSON.stringify(v)); } catch {} },
};

// ------------------------------------------------------------------ state
const S = {
  proj: null, files: [], cfg: {}, open: new Map(), cur: null, ws: null,
  compile: null, git: null, sessions: new Map(), convId: undefined, toolEls: new Map(),
};
const q = (extra = {}) => new URLSearchParams({ p: S.proj, ...extra }).toString();
async function api(method, url, body, raw) {
  const opt = { method, headers: {} };
  if (body !== undefined) {
    if (raw) { opt.body = body; } else if (typeof body === 'string') { opt.body = body; opt.headers['Content-Type'] = 'text/plain'; }
    else { opt.body = JSON.stringify(body); opt.headers['Content-Type'] = 'application/json'; }
  }
  const r = await fetch(url, opt);
  const ct = r.headers.get('content-type') || '';
  const data = ct.includes('json') ? await r.json() : await r.text();
  if (!r.ok) throw new Error(data?.error || data || r.statusText);
  return data;
}
function toast(msg, ms = 2600) {
  const t = $('#toast'); t.textContent = msg; t.classList.remove('hidden');
  clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.add('hidden'), ms);
}

// ------------------------------------------------------------------ editor
const themeComp = new Compartment();
const dark = matchMedia('(prefers-color-scheme: dark)');
const themeExt = () => dark.matches ? oneDark : [];
const flashEffect = StateEffect.define();
const flashField = StateField.define({
  create: () => Decoration.none,
  update(deco, tr) {
    deco = deco.map(tr.changes);
    for (const e of tr.effects) if (e.is(flashEffect)) deco = e.value == null ? Decoration.none : Decoration.set([Decoration.line({ class: 'cm-flash' }).range(e.value)]);
    return deco;
  },
  provide: f => EditorView.decorations.from(f),
});

// coloured marks + labelled cursors showing where each Claude session edited (see "sessions" below)
const sessDecoEffect = StateEffect.define();
const sessField = StateField.define({
  create: () => Decoration.none,
  update(deco, tr) {
    deco = deco.map(tr.changes);
    for (const e of tr.effects) if (e.is(sessDecoEffect)) deco = e.value;
    return deco;
  },
  provide: f => EditorView.decorations.from(f),
});
let saveTimer = null, compileTimer = null;
const editorKeys = keymap.of([
  { key: 'Mod-s', preventDefault: true, run: () => { saveCurrent(true); return true; } },
  { key: 'Mod-Enter', preventDefault: true, run: () => { saveCurrent(true); return true; } },
  { key: 'Mod-k', preventDefault: true, run: () => { openInline(); return true; } },
  { key: 'Mod-.', preventDefault: true, run: () => { syncForward(); return true; } },
  { key: 'Mod-j', preventDefault: true, run: () => { toggleChat(); return true; } },
  { key: 'Tab', run: acceptCompletion },   // Tab accepts the open completion (like Overleaf); otherwise it indents
  indentWithTab,
]);
function makeState(file, text) {
  return EditorState.create({
    doc: text,
    extensions: [
      basicSetup, editorKeys, EditorView.lineWrapping, lintGutter(), flashField, sessField,
      latex({ fileName: file.endsWith('.tex') ? file : 'x.tex', enableLinting: false, autoCloseBrackets: true, enableTooltips: true }),
      themeComp.of(themeExt()),
      EditorView.updateListener.of(u => { if (u.docChanged && !u.transactions.some(t => t.annotation(External))) onEdit(); }),
    ],
  });
}
const External = Annotation.define();

const view = new EditorView({ parent: $('#editor'), state: makeState('x.tex', '') });
view.contentDOM.setAttribute('aria-label', 'LaTeX source');
dark.addEventListener('change', () => view.dispatch({ effects: themeComp.reconfigure(themeExt()) }));

function onEdit() {
  const f = S.open.get(S.cur); if (!f) return;
  f.dirty = true; renderTabs();
  clearTimeout(saveTimer); saveTimer = setTimeout(() => saveCurrent(false), 700);
}
async function saveFile(name) {
  const f = S.open.get(name); if (!f || !f.dirty) return false;
  const text = (name === S.cur ? view.state : f.state).doc.toString();
  await api('PUT', '/api/file?' + q({ f: name }), text);
  f.saved = text; f.dirty = false;
  return true;
}
async function saveAll() { for (const n of S.open.keys()) await saveFile(n); renderTabs(); }
async function saveCurrent(forceCompile) {
  clearTimeout(saveTimer);
  if (S.cur) S.open.get(S.cur).state = view.state;
  let changed = false;
  try { for (const n of S.open.keys()) changed = (await saveFile(n)) || changed; } catch (e) { toast(_t("저장 실패: ") + e.message); return; }
  renderTabs();
  if (forceCompile) compileNow();
  else if (changed && S.cfg.autoCompile) scheduleCompile(900);
}
function scheduleCompile(ms) { clearTimeout(compileTimer); compileTimer = setTimeout(compileNow, ms); }
function compileNow() { clearTimeout(compileTimer); api('POST', '/api/compile?' + q()).catch(e => toast(e.message)); }

async function openFile(name, line) {
  const meta = S.files.find(x => x.path === name);
  if (meta && !meta.text) { showViewer(name); return; }
  hideViewer();
  if (S.cur && S.open.has(S.cur)) S.open.get(S.cur).state = view.state;
  if (!S.open.has(name)) {
    let text;
    try { text = await api('GET', '/api/file?' + q({ f: name })); } catch (e) { toast(e.message); return; }
    S.open.set(name, { state: makeState(name, text), saved: text, dirty: false });
  }
  S.cur = name;
  view.setState(S.open.get(name).state);
  applyDiagnostics();
  renderTabs(); renderTree(); hideBanner(); paintSessions();
  LS.set('open.' + S.proj, { files: [...S.open.keys()], cur: S.cur });
  if (line) gotoLine(line);
  view.focus();
}
function gotoLine(line) {
  const n = Math.min(Math.max(1, line), view.state.doc.lines);
  const l = view.state.doc.line(n);
  view.dispatch({ selection: { anchor: l.from }, effects: [EditorView.scrollIntoView(l.from, { y: 'center' }), flashEffect.of(l.from)] });
  setTimeout(() => view.dispatch({ effects: flashEffect.of(null) }), 1500);
}
function closeTab(name) {
  const f = S.open.get(name);
  if (f?.dirty) saveFile(name);
  S.open.delete(name);
  if (S.cur === name) {
    const next = [...S.open.keys()].pop();
    S.cur = null;
    if (next) openFile(next); else { view.setState(makeState('x.tex', '')); renderTabs(); }
  } else renderTabs();
  LS.set('open.' + S.proj, { files: [...S.open.keys()], cur: S.cur });
}
function renderTabs() {
  $('#tabs').innerHTML = '';
  for (const [name, f] of S.open) {
    const t = document.createElement('div');
    t.className = 'tab' + (name === S.cur ? ' active' : '') + (f.dirty ? ' dirty' : '');
    t.innerHTML = `<span>${esc(name.split('/').pop())}</span><button class="x" title="${_t("닫기")}"><span>✕</span></button>`;
    t.title = name;
    t.onclick = e => { if (e.target.closest('.x')) closeTab(name); else openFile(name); };
    $('#tabs').append(t);
  }
}

// external change (Claude / git / other editor)
async function onExternalChange(file, event) {
  if (event === 'unlink') { if (S.open.has(file) && !S.open.get(file).dirty) closeTab(file); return; }
  const f = S.open.get(file);
  if (!f) return;
  let text;
  try { text = await api('GET', '/api/file?' + q({ f: file })); } catch { return; }
  const state = file === S.cur ? view.state : f.state;
  if (text === state.doc.toString()) return;
  if (f.dirty) { showBanner(file, text); return; }
  replaceDoc(file, text);
}
function replaceDoc(file, text) {
  const f = S.open.get(file);
  const st = file === S.cur ? view.state : f.state;
  const old = st.doc.toString();
  // minimal change: common prefix/suffix so undo works and the cursor stays put
  let a = 0; while (a < old.length && a < text.length && old[a] === text[a]) a++;
  let b = 0; while (b < old.length - a && b < text.length - a && old[old.length - 1 - b] === text[text.length - 1 - b]) b++;
  const spec = { changes: { from: a, to: old.length - b, insert: text.slice(a, text.length - b) }, annotations: External.of(true) };
  if (file === S.cur) { view.dispatch(spec); f.state = view.state; paintSessions(); }
  else f.state = f.state.update(spec).state;
  f.saved = text; f.dirty = false;
  renderTabs();
}
function showBanner(file, text) {
  const b = $('#banner');
  b.innerHTML = `<b>${esc(file)}</b> ${_t("파일이 밖에서 바뀌었습니다.")} <button class="small primary" id="bnLoad">${_t("외부 버전 불러오기")}</button><button class="small ghost" id="bnKeep">${_t("내 편집 유지")}</button>`;
  b.classList.remove('hidden');
  $('#bnLoad').onclick = () => { S.open.get(file).dirty = false; replaceDoc(file, text); hideBanner(); };
  $('#bnKeep').onclick = () => { hideBanner(); saveCurrent(false); };
}
function hideBanner() { $('#banner').classList.add('hidden'); }

// ------------------------------------------------------------------ tree
async function loadTree() {
  S.files = await api('GET', '/api/tree?' + q());
  renderTree(); renderMainSel();
}
const collapsed = new Set(LS.get('collapsed', []));
function renderTree() {
  const list = $('#fileList'); list.innerHTML = '';
  const sorted = [...S.files].sort((x, y) => {
    const px = x.path.split('/'), py = y.path.split('/');
    for (let i = 0; i < Math.min(px.length, py.length); i++) {
      if (px[i] !== py[i]) {
        const dx = i < px.length - 1 || x.dir, dy = i < py.length - 1 || y.dir;
        if (dx !== dy) return dx ? -1 : 1;
        return px[i].localeCompare(py[i]);
      }
    }
    return px.length - py.length;
  });
  for (const f of sorted) {
    const parts = f.path.split('/');
    let hidden = false;
    for (let i = 1; i < parts.length; i++) if (collapsed.has(parts.slice(0, i).join('/'))) hidden = true;
    if (hidden) continue;
    const el = document.createElement('div');
    el.className = 'f' + (f.path === S.cur ? ' active' : '') + (!f.dir && !f.text ? ' bin' : '');
    el.style.paddingLeft = 10 + (parts.length - 1) * 14 + 'px';
    const ic = f.dir ? (collapsed.has(f.path) ? '▸' : '▾') : (/\.(png|jpe?g|pdf|eps|svg|gif)$/i.test(f.path) ? '▣' : f.path.endsWith('.bib') ? '≡' : '·');
    el.innerHTML = `<span class="ic">${ic}</span><span>${esc(parts.at(-1))}</span>${f.path === S.cfg.main ? '<span class="main-mark">main</span>' : ''}<button class="del" title="${_t("삭제")}">✕</button>`;
    el.title = f.path;
    el.onclick = e => {
      if (e.target.closest('.del')) { deleteFile(f.path, e.target); return; }
      if (f.dir) { collapsed.has(f.path) ? collapsed.delete(f.path) : collapsed.add(f.path); LS.set('collapsed', [...collapsed]); renderTree(); }
      else openFile(f.path);
    };
    list.append(el);
  }
}
async function deleteFile(name, btn) {
  if (btn.dataset.armed !== '1') { btn.dataset.armed = '1'; btn.textContent = _t("삭제?"); btn.style.color = 'var(--err)'; setTimeout(() => { btn.dataset.armed = ''; btn.textContent = '✕'; btn.style.color = ''; }, 2500); return; }
  await api('POST', '/api/file/delete', { p: S.proj, f: name });
  if (S.open.has(name)) { S.open.get(name).dirty = false; closeTab(name); }
  loadTree();
}
$('#newFileBtn').onclick = () => { $('#newFileRow').classList.toggle('hidden'); $('#newFileInput').focus(); };
$('#newFileInput').onkeydown = async e => {
  if (e.key === 'Escape') $('#newFileRow').classList.add('hidden');
  if (e.key !== 'Enter') return;
  const f = e.target.value.trim(); if (!f) return;
  try { await api('POST', '/api/file/new', { p: S.proj, f }); e.target.value = ''; $('#newFileRow').classList.add('hidden'); await loadTree(); if (!f.endsWith('/')) openFile(f); } catch (err) { toast(err.message); }
};
$('#refreshBtn').onclick = () => loadTree();
const tree = $('#tree');
tree.addEventListener('dragover', e => { e.preventDefault(); tree.classList.add('dragover'); });
tree.addEventListener('dragleave', () => tree.classList.remove('dragover'));
tree.addEventListener('drop', async e => {
  e.preventDefault(); tree.classList.remove('dragover');
  for (const file of e.dataTransfer.files) {
    const dest = /\.(png|jpe?g|pdf|eps|svg|gif)$/i.test(file.name) && S.files.some(f => f.dir && /^(fig|figs|figures|images|img)$/i.test(f.path)) ? S.files.find(f => f.dir && /^(fig|figs|figures|images|img)$/i.test(f.path)).path + '/' + file.name : file.name;
    await api('POST', '/api/upload?' + q({ f: dest }), await file.arrayBuffer(), true);
    toast(_t("업로드: ") + dest);
  }
  loadTree();
});

// ------------------------------------------------------------------ config / topbar
function renderMainSel() {
  const sel = $('#mainSel');
  const texs = S.files.filter(f => !f.dir && f.path.endsWith('.tex')).map(f => f.path);
  sel.innerHTML = texs.map(t => `<option ${t === S.cfg.main ? 'selected' : ''}>${esc(t)}</option>`).join('');
}
async function saveCfg(patch) { S.cfg = await api('PUT', '/api/config', { p: S.proj, cfg: patch }); renderTree(); }
$('#mainSel').onchange = async e => { await saveCfg({ main: e.target.value }); compileNow(); };
$('#engineSel').onchange = async e => { await saveCfg({ engine: e.target.value }); compileNow(); };
$('#autoChk').onchange = e => saveCfg({ autoCompile: e.target.checked });
$('#compileBtn').onclick = () => saveCurrent(true);

function onCompile(m) {
  const dot = $('#compileDot');
  if (m.status === 'running') { dot.className = 'dot running'; $('#compileLabel').textContent = 'Compiling…'; return; }
  S.compile = m;
  dot.className = 'dot ' + m.status;
  $('#compileLabel').textContent = `Compile · ${(m.ms / 1000).toFixed(1)}s`;
  const ec = $('#errCount'), wc = $('#warnCount');
  ec.textContent = m.errors.length; ec.classList.toggle('hidden', !m.errors.length);
  wc.textContent = m.warnings.length; wc.classList.toggle('hidden', !m.warnings.length);
  $('#fixBtn').classList.toggle('hidden', !m.errors.length);
  renderLog(); applyDiagnostics();
  if (m.pdfMtime) loadPdf(m.pdfMtime);
}
function applyDiagnostics() {
  if (!S.cur) return;
  const diags = [];
  const doc = view.state.doc;
  const items = S.compile ? [...S.compile.errors.map(e => ({ ...e, sev: 'error' })), ...S.compile.warnings.filter(w => w.line && w.file).map(w => ({ ...w, sev: 'warning' }))] : [];
  for (const e of items) {
    if (e.file !== S.cur || !e.line || e.line > doc.lines) continue;
    const l = doc.line(e.line);
    diags.push({ from: l.from, to: l.to, severity: e.sev, message: e.message });
  }
  view.dispatch(setDiagnostics(view.state, diags));
}
function renderLog() {
  const m = S.compile; if (!m) return;
  $('#logTitle').textContent = _t("로그 · 에러 {e} · 경고 {w} · 박스 {b}", { e: m.errors.length, w: m.warnings.length, b: m.badboxes.length });
  const list = $('#logList'); list.innerHTML = '';
  const add = (it, kind) => {
    const el = document.createElement('div');
    el.className = 'log-item ' + kind;
    el.innerHTML = `<span class="k">${kind === 'error' ? '✖' : kind === 'warning' ? '▲' : '▭'}</span><div><div>${esc(it.message)}</div>${it.file || it.line ? `<div class="loc">${esc(it.file || '')}${it.line ? ':' + it.line : ''}</div>` : ''}${it.context ? `<div class="ctx">${esc(it.context)}</div>` : ''}</div>`;
    el.onclick = () => it.line && !(it.file || '').startsWith('[TeX]') && openFile(it.file || S.cfg.main, it.line);
    list.append(el);
  };
  m.errors.forEach(e => add(e, 'error'));
  m.warnings.forEach(e => add(e, 'warning'));
  m.badboxes.slice(0, 50).forEach(e => add(e, 'badbox'));
  if (!list.children.length) list.innerHTML = `<div class="log-item"><span class="k">✓</span><div>${_t("깨끗합니다.")}</div></div>`;
}
$('#logBtn').onclick = () => $('#logPanel').classList.toggle('hidden');
$('#closeLogBtn').onclick = () => $('#logPanel').classList.add('hidden');
$('#rawLogBtn').onclick = async () => {
  const pre = $('#rawLog');
  if (pre.classList.toggle('hidden')) { $('#logList').classList.remove('hidden'); return; }
  $('#logList').classList.add('hidden');
  const r = await api('GET', '/api/compile/log?' + q());
  pre.textContent = r.log || r.latexmk || _t("(로그 없음)");
  pre.scrollTop = pre.scrollHeight;
};
$('#fixBtn').onclick = () => { showChat(); sendChat(_t("컴파일 에러를 고쳐줘. 원인을 짧게 설명하고 최소한으로 수정해."), { includeErrors: true }); };

// ------------------------------------------------------------------ PDF
const P = { doc: null, scale: LS.get('pdfScale', 'fit'), sizes: [], observer: null, loading: 0 };
const pdfEl = $('#pdf');
function effectiveScale() {
  if (P.scale !== 'fit') return P.scale;
  const w = P.sizes[0]?.w || 612;
  return Math.max(0.3, (pdfEl.clientWidth - 28) / w);
}
async function loadPdf(mtime) {
  const token = ++P.loading;
  let doc;
  const task = pdfjs.getDocument({ url: '/api/pdf?' + q({ t: mtime }), isEvalSupported: false });
  try { doc = await task.promise; } catch (e) { clientLog('loadPdf: ' + (e?.stack || e)); if (!P.doc) pdfEl.innerHTML = `<div class="empty">${_t("PDF를 열지 못했습니다: ")}${esc(String(e?.message || e))}</div>`; return; }
  if (token !== P.loading) { task.destroy(); return; }
  const sizes = [];
  for (let i = 1; i <= doc.numPages; i++) { const pg = await doc.getPage(i); const vp = pg.getViewport({ scale: 1 }); sizes.push({ w: vp.width, h: vp.height }); }
  if (token !== P.loading) { task.destroy(); return; }
  const anchor = currentAnchor();
  const old = P.task;
  P.doc = doc; P.task = task; P.sizes = sizes; P.ptext = new Map(); P.anch = new Map(); P.stale = new Set();
  await layoutPages(anchor);
  anchorNotes();
  old?.destroy();
  updatePageInfo();
}
// current page = the one under the middle of the PDF pane; shown in the header and, while scrolling, as a floating badge
function viewedPage() {
  const mid = pdfEl.scrollTop + pdfEl.clientHeight / 2; let n = 1;
  for (const p of pdfEl.querySelectorAll('.page')) { if (p.offsetTop > mid) break; n = +p.dataset.n; }
  return n;
}
function updatePageInfo(flash) {
  if (!P.doc) return;
  const n = viewedPage(), total = P.doc.numPages;
  $('#pdfInfo').textContent = _t("PDF · {p} / {n}쪽", { p: n, n: total });
  if (!flash || total < 2) return;
  const b = $('#pageBadge'); b.textContent = `${n} / ${total}`; b.classList.add('show');
  clearTimeout(updatePageInfo.t); updatePageInfo.t = setTimeout(() => b.classList.remove('show'), 900);
}
pdfEl.addEventListener('scroll', () => { if (!updatePageInfo.raf) updatePageInfo.raf = requestAnimationFrame(() => { updatePageInfo.raf = 0; updatePageInfo(true); }); }, { passive: true });
function currentAnchor() {
  const pages = pdfEl.querySelectorAll('.page');
  const top = pdfEl.scrollTop;
  const fx = pdfEl.scrollWidth > pdfEl.clientWidth ? (pdfEl.scrollLeft + pdfEl.clientWidth / 2) / pdfEl.scrollWidth : 0.5;
  for (const p of pages) if (p.offsetTop + p.offsetHeight > top) return { page: +p.dataset.n, frac: (top - p.offsetTop) / p.offsetHeight, fx };
  return { page: 1, frac: 0, fx };
}
async function layoutPages(anchor = currentAnchor()) {
  if (!P.doc) return;
  const scale = effectiveScale();
  const wrap = document.createElement('div'); wrap.className = 'pages';
  P.observer?.disconnect();
  P.observer = new IntersectionObserver(ents => { for (const e of ents) if (e.isIntersecting) renderPage(e.target); }, { root: pdfEl, rootMargin: '800px 0px' });
  const els = P.sizes.map((s, i) => {
    const d = document.createElement('div'); d.className = 'page'; d.dataset.n = i + 1;
    d.style.width = s.w * scale + 'px'; d.style.height = s.h * scale + 'px';
    wrap.append(d); return d;
  });
  // render the pages around the anchor before swapping so the view never flashes blank
  const first = Math.max(0, anchor.page - 1);
  await Promise.all(els.slice(first, first + 2).map(renderPage));
  pdfEl.replaceChildren(wrap);
  const target = els[Math.min(first, els.length - 1)];
  if (target) pdfEl.scrollTop = target.offsetTop + anchor.frac * target.offsetHeight;
  pdfEl.scrollLeft = (anchor.fx ?? 0.5) * pdfEl.scrollWidth - pdfEl.clientWidth / 2; // keep the horizontal view centred across zooms
  els.forEach(e => P.observer.observe(e));
}
async function renderPage(el) {
  if (el.dataset.rendered || !P.doc) return;
  el.dataset.rendered = '1';
  const doc = P.doc;
  const pg = await doc.getPage(+el.dataset.n);
  const scale = effectiveScale();
  const dpr = window.devicePixelRatio || 1;
  const vp = pg.getViewport({ scale: scale * dpr });
  const canvas = document.createElement('canvas');
  canvas.width = Math.floor(vp.width); canvas.height = Math.floor(vp.height);
  try { await pg.render({ canvasContext: canvas.getContext('2d'), canvas, viewport: vp }).promise; } catch { return; }
  if (doc !== P.doc) return;
  // transparent, selectable text on top of the canvas (drag-select, ⌘C, ⌘F)
  const tl = document.createElement('div'); tl.className = 'textLayer';
  // pdf.js sizes each span by measuring 'sans-serif' on a canvas. WebKit resolves the DOM's generic 'sans-serif' by the
  // element's lang, so with <html lang="ko"> it picked a narrower Korean font and spans came out ~6% short (the last word
  // on a line could not be selected). Pin the layer to a Latin lang so DOM and canvas use the same font.
  tl.lang = 'en';
  el.style.setProperty('--total-scale-factor', scale);
  const al = document.createElement('div'); al.className = 'annoLayer';
  el.replaceChildren(canvas, al, tl, ...[...el.querySelectorAll('.sync-mark')]);
  paintNotes(el);
  try { await new pdfjs.TextLayer({ textContentSource: pg.streamTextContent(), container: tl, viewport: pg.getViewport({ scale }) }).render(); } catch {}
  if (doc !== P.doc) return;
  el.dataset.tl = '1';
  if (rectsFromTextLayer(el)) { paintNotes(el); saveAnchors(); }
}
// pdf.js trick: while dragging, stretch .endOfContent so the selection doesn't jump around between spans
pdfEl.addEventListener('pointerdown', e => { const tl = e.target.closest('.textLayer'); if (tl) tl.classList.add('selecting'); });
document.addEventListener('pointerup', () => pdfEl.querySelectorAll('.textLayer.selecting').forEach(t => t.classList.remove('selecting')));
function setScale(s) { P.scale = s; LS.set('pdfScale', s); layoutPages(); }
$('#zoomIn').onclick = () => setScale(Math.min(4, effectiveScale() * 1.15));
$('#zoomOut').onclick = () => setScale(Math.max(0.3, effectiveScale() / 1.15));
$('#zoomFit').onclick = () => setScale('fit');
new ResizeObserver(() => { if (P.scale === 'fit' && P.doc) { clearTimeout(P.rz); P.rz = setTimeout(() => layoutPages(), 150); } }).observe(pdfEl);

pdfEl.addEventListener('dblclick', async e => {
  const page = e.target.closest('.page'); if (!page) return;
  const r = page.getBoundingClientRect(); const scale = effectiveScale();
  const x = (e.clientX - r.left) / scale, y = (e.clientY - r.top) / scale;
  const res = await api('GET', '/api/synctex/edit?' + q({ page: page.dataset.n, x: x.toFixed(2), y: y.toFixed(2) }));
  if (!res) { toast(_t("SyncTeX 위치를 찾지 못했습니다")); return; }
  getSelection()?.removeAllRanges(); // the double-click also selected a word; drop it
  if (!S.files.some(f => f.path === res.file)) { toast(_t("소스: ") + res.file + ':' + res.line); return; }
  openFile(res.file, res.line);
});
async function syncForward(opts = {}) {
  if (!S.cur || !P.doc) return;
  const line = view.state.doc.lineAt(view.state.selection.main.head).number;
  const recs = await api('GET', '/api/synctex/view?' + q({ f: S.cur, line }));
  if (!recs.length) { if (!opts.quiet) toast(_t("PDF에서 위치를 찾지 못했습니다")); return; }
  const r0 = recs[0]; const scale = effectiveScale();
  const page = pdfEl.querySelector(`.page[data-n="${r0.page}"]`); if (!page) return;
  pdfEl.querySelectorAll('.sync-mark').forEach(m => m.remove());
  for (const rec of recs.filter(r => r.page === r0.page).slice(0, 6)) {
    const m = document.createElement('div'); m.className = 'sync-mark';
    const w = rec.W > 1 ? rec.W : (P.sizes[0].w - 2 * rec.h);
    Object.assign(m.style, { left: rec.h * scale + 'px', top: (rec.v - rec.H) * scale + 'px', width: Math.max(20, w) * scale + 'px', height: Math.max(8, rec.H) * scale + 'px' });
    page.append(m);
  }
  pdfEl.scrollTo({ top: page.offsetTop + (r0.v - r0.H) * scale - pdfEl.clientHeight / 3, behavior: 'smooth' });
  if (opts.word) markWordInPdf(page, recs.filter(r => r.page === r0.page), opts.word);
}
// narrow the line-level SyncTeX hit down to the double-clicked word, using the pdf.js text layer
async function markWordInPdf(page, recs, word) {
  await renderPage(page);
  const tl = page.querySelector('.textLayer'); if (!tl) return;
  for (let i = 0; i < 20 && !tl.querySelector('span'); i++) await new Promise(r => setTimeout(r, 50));
  const scale = effectiveScale(), pr = page.getBoundingClientRect();
  const boxes = recs.map(r => ({ x1: r.h - 4, x2: r.h + (r.W > 1 ? r.W : P.sizes[0].w) + 4, y1: r.v - Math.max(r.H, 10) - 4, y2: r.v + 6 }));
  const lw = word.toLowerCase();
  let best = null;
  const walker = document.createTreeWalker(tl, NodeFilter.SHOW_TEXT);
  for (let n; (n = walker.nextNode());) {
    const t = n.data.toLowerCase();
    for (let i = t.indexOf(lw); i >= 0; i = t.indexOf(lw, i + 1)) {
      const rg = document.createRange(); rg.setStart(n, i); rg.setEnd(n, i + word.length);
      const rc = rg.getBoundingClientRect(); if (!rc.width) continue;
      const x = (rc.left + rc.width / 2 - pr.left) / scale, y = (rc.top + rc.height / 2 - pr.top) / scale;
      const d = Math.min(...boxes.map(b => Math.max(0, b.x1 - x, x - b.x2) + Math.max(0, b.y1 - y, y - b.y2)));
      if (!best || d < best.d) best = { d, rc };
    }
  }
  if (!best || best.d > 40) return; // not near the synctex line → keep the line marks only
  const rc = best.rc, m = document.createElement('div'); m.className = 'sync-mark word';
  Object.assign(m.style, { left: (rc.left - pr.left - 2) + 'px', top: (rc.top - pr.top - 1) + 'px', width: (rc.width + 4) + 'px', height: (rc.height + 2) + 'px' });
  page.append(m);
}
$('#syncFwdBtn').onclick = () => syncForward();
// double-click a word in the editor → jump to it in the PDF (CodeMirror still selects the word as usual)
view.dom.addEventListener('dblclick', e => {
  if (!P.doc || !LS.get('dblSync', true)) return;
  setTimeout(() => {
    const sel = view.state.selection.main;
    const w = view.state.doc.sliceString(sel.from, sel.to);
    syncForward({ word: /^[\p{L}\p{N}][\p{L}\p{N}'-]*$/u.test(w) && w.length >= 2 ? w : null, quiet: true });
  }, 0);
});
$('#dlBtn').onclick = e => { e.preventDefault(); location.href = '/api/pdf/download?' + q(); };

// ------------------------------------------------------------------ PDF highlight memos
// Stored in <project>/.latexstudio-notes.json (server: /api/notes). Coordinates are PDF points (scale 1, top-left origin).
const N = { all: [], list: [], archOpen: false, active: null, draft: null, clickT: null, showResolved: LS.get('showResolved', false) };
// resolved memos are done: keep them in the list but off the PDF unless asked for (or opened from the list)
const noteShown = n => !n.resolved || N.showResolved || n.id === N.active;
async function loadNotes() {
  try { N.all = (await api('GET', '/api/notes?' + q())).notes || []; } catch { N.all = []; }
  syncLive();
  if (N.active && !N.list.some(n => n.id === N.active)) closeAnnoPop();
  if (numberNotes()) await saveNotes(); else repaintNotes();
  if (P.doc && N.list.some(n => !P.anch?.has(n.id))) anchorNotes();
}
// every memo gets a stable, user-facing number (#1, #2, …) so it can be referred to in chat; never reused after deletion
function numberNotes() {
  let max = N.all.reduce((m, n) => Math.max(m, n.num || 0), 0), changed = false;
  for (const n of [...N.all].sort((a, b) => (a.created || '').localeCompare(b.created || ''))) if (!n.num) { n.num = ++max; changed = true; }
  return changed;
}
// N.all = everything in the memo file (incl. archived); N.list = the live ones shown everywhere
function syncLive() { N.list = N.all.filter(n => !n.archived); }
const nextNum = () => N.all.reduce((m, n) => Math.max(m, n.num || 0), 0) + 1;
const noteByNum = k => N.list.find(n => n.num === k);
// "#3", "메모 3", "메모3번", "메모 2, 5" in a chat message → those memos
function notesInText(t) {
  const nums = new Set();
  for (const m of t.matchAll(/#(\d+)/g)) nums.add(+m[1]);
  for (const m of t.matchAll(/(?:메모|memos?|notes?)\s*((?:\d+\s*(?:번)?\s*(?:,|와|과|하고|및|랑|이랑|and|&)?\s*)+)/gi)) for (const d of m[1].match(/\d+/g)) nums.add(+d);
  return [...nums].map(noteByNum).filter(Boolean);
}
async function saveNotes() {
  syncLive();
  repaintNotes();
  try { await api('PUT', '/api/notes', { p: S.proj, notes: N.all }); } catch (e) { toast(_t("메모 저장 실패: ") + e.message); }
}
function repaintNotes() {
  pdfEl.querySelectorAll('.page').forEach(paintNotes);
  const open = N.list.filter(n => !n.resolved).length;
  $('#notesCount').textContent = N.list.length ? (open === N.list.length ? open : `${open}/${N.list.length}`) : '';
  renderChips();
  if (!$('#notesList').classList.contains('hidden')) renderNotesList();
}
function paintNotes(pageEl) {
  const layer = pageEl.querySelector('.annoLayer'); if (!layer) return;
  const scale = effectiveScale(), n0 = +pageEl.dataset.n;
  layer.replaceChildren();
  for (const n of N.list) {
    if (n.page !== n0) continue;
    const stale = P.stale?.has(n.id);
    if (!noteShown(n)) continue;
    if (stale && n.resolved && n.id !== N.active) continue;   // addressed and its text is gone: nothing left to point at
    n.rects.forEach((r, i) => {
      if (stale && i) return;
      const d = document.createElement('div');
      d.className = 'anno' + (n.resolved ? ' resolved' : '') + (n.id === N.active ? ' active' : '');
      Object.assign(d.style, { left: r.x * scale + 'px', top: r.y * scale + 'px', width: r.w * scale + 'px', height: r.h * scale + 'px' });
      if (!stale) layer.append(d);
      if (i === 0) {
        const pin = document.createElement('div'); pin.className = 'anno-pin' + (n.resolved ? ' resolved' : '') + (stale ? ' stale' : '');
        if (stale) pin.title = _t("메모 #{n}: 하이라이트했던 문장이 바뀌어 위치를 찾지 못했습니다 (예전 자리)", { n: n.num }); pin.textContent = n.num ?? '✎'; if (String(n.num).length > 1) pin.classList.add('wide');
        Object.assign(pin.style, { left: r.x * scale + 'px', top: r.y * scale + 'px' });
        layer.append(pin);
      }
    });
  }
}
// selection → rects (PDF points) on the page where the selection starts; same-line boxes merged
function selectionToRects() {
  const sel = getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
  const node = sel.anchorNode?.nodeType === 1 ? sel.anchorNode : sel.anchorNode?.parentElement;
  const page = node?.closest?.('#pdf .page'); if (!page) return null;
  const text = sel.toString().replace(/\s+/g, ' ').trim(); if (!text) return null;
  const pr = page.getBoundingClientRect(), scale = effectiveScale();
  const raw = [];
  for (let i = 0; i < sel.rangeCount; i++) for (const rc of sel.getRangeAt(i).getClientRects()) {
    if (rc.width < 1 || rc.height < 1 || rc.height > 60 * scale) continue;
    if (rc.right < pr.left || rc.left > pr.right || rc.bottom < pr.top || rc.top > pr.bottom) continue;
    raw.push({ x: (rc.left - pr.left) / scale, y: (rc.top - pr.top) / scale, w: rc.width / scale, h: rc.height / scale });
  }
  const rects = mergeRects(raw);
  if (!rects.length) return null;
  let ctx = null;   // surrounding text, so a short quote ("[53]", "We") can be told apart from its other occurrences later
  try {
    const tl = page.querySelector('.textLayer'), r0 = sel.getRangeAt(0), r1 = sel.getRangeAt(sel.rangeCount - 1);
    const a = document.createRange(); a.setStart(tl, 0); a.setEnd(r0.startContainer, r0.startOffset);
    const b = document.createRange(); b.setStart(r1.endContainer, r1.endOffset); b.setEnd(tl, tl.childNodes.length);
    ctx = { pre: a.toString().replace(/\s+/g, ' ').slice(-60), post: b.toString().replace(/\s+/g, ' ').slice(0, 60) };
  } catch {}
  return { page: +page.dataset.n, quote: text.slice(0, 2000), ctx, rects, last: sel.getRangeAt(sel.rangeCount - 1).getBoundingClientRect() };
}
// boxes (PDF points) → one box per line, rounded
function mergeRects(raw) {
  raw.sort((a, b) => a.y - b.y || a.x - b.x);
  const rects = [];
  for (const r of raw) {
    const L = rects[rects.length - 1];
    if (L && Math.abs(L.y + L.h / 2 - (r.y + r.h / 2)) < Math.min(L.h, r.h) * 0.6 && r.x <= L.x + L.w + 6 && r.x + r.w >= L.x - 6) {
      const x1 = Math.min(L.x, r.x), y1 = Math.min(L.y, r.y), x2 = Math.max(L.x + L.w, r.x + r.w), y2 = Math.max(L.y + L.h, r.y + r.h);
      Object.assign(L, { x: x1, y: y1, w: x2 - x1, h: y2 - y1 });
    } else rects.push({ ...r });
  }
  const round = v => Math.round(v * 100) / 100;
  return rects.map(r => ({ x: round(r.x), y: round(r.y), w: round(r.w), h: round(r.h) }));
}

// ---- re-anchoring: memo boxes are fixed page coordinates, so after an edit + recompile the text reflows away from them.
// On every new PDF, find each memo's quote again (its page first, then nearby pages) and rebuild the boxes from the text layer.
// Matching ignores whitespace and hyphens (line-break hyphenation) and folds ligatures.
function normMap(str) {           // → { s: normalised chars, idx: source offset of each char }
  let s = ''; const idx = [];
  for (let i = 0; i < str.length; i++) {
    const c = str[i];
    if (/[\s\-\u00ad\u2010\u2011]/.test(c)) continue;
    const f = c.normalize('NFKC');
    for (const ch of f) { s += ch; idx.push(i); }
  }
  return { s, idx };
}
const normQ = t => normMap(String(t || '')).s;
function findQuote(hay, q) {      // → [start, end) in normalised hay, or null
  if (q.length < 3) return null;
  let i = hay.indexOf(q); if (i >= 0) return [i, i + q.length];
  const K = Math.min(48, Math.floor(q.length / 2)), ks = [K, 32, 20, 12].filter(k => k <= K && k >= 8 || k === K);
  let a = -1, ka = 0; for (const k of ks) { a = hay.indexOf(q.slice(0, k)); if (a >= 0) { ka = k; break; } }
  let b = -1, kb = 0; for (const k of ks) { b = hay.indexOf(q.slice(-k), a >= 0 ? a + ka : 0); if (b >= 0 && (a < 0 || b + k - a <= q.length * 1.6 + 20)) { kb = k; break; } b = -1; }
  if (a >= 0 && b >= 0) return [a, b + kb];
  if (a >= 0) return [a, Math.min(hay.length, a + q.length)];       // the end changed too / runs onto the next page
  if (b >= 0) return [Math.max(0, b + kb - q.length), b + kb];
  return null;
}
// every place the memo could be on a page: exact quote occurrences, a fuzzy quote match, or the gap between its
// old surrounding text (the quote itself was edited, e.g. a citation renumbered). ctx = how much surrounding text agrees.
function quoteCandidates(hay, n) {
  const q = normQ(n.quote), pre = normQ(n.ctx?.pre).slice(-40), post = normQ(n.ctx?.post).slice(0, 40);
  const ctxScore = (s, e) => { let a = 0; while (a < pre.length && s - 1 - a >= 0 && hay[s - 1 - a] === pre[pre.length - 1 - a]) a++; let b = 0; while (b < post.length && e + b < hay.length && hay[e + b] === post[b]) b++; return a + b; };
  const out = [];
  if (q) for (let i = hay.indexOf(q); i >= 0 && out.length < 60; i = hay.indexOf(q, i + 1)) out.push({ s: i, e: i + q.length, exact: true });
  if (!out.length && q.length >= 3) { const m = findQuote(hay, q); if (m) out.push({ s: m[0], e: m[1] }); }
  if (pre.length >= 8 && post.length >= 8) {
    const P16 = pre.slice(-16), Q16 = post.slice(0, 16);
    for (let a = hay.indexOf(P16); a >= 0; a = hay.indexOf(P16, a + 1)) {
      const s = a + P16.length, b = hay.indexOf(Q16, s);
      if (b > s && b - s <= q.length * 3 + 20 && !out.some(c => c.s === s && c.e === b)) out.push({ s, e: b, bridged: true });
    }
  }
  for (const c of out) c.ctx = ctxScore(c.s, c.e);
  return out;
}
const confident = (c, n) => c.ctx >= 10 || (c.exact && normQ(n.quote).length >= 12);
async function pageNorm(i) {      // normalised plain text of page i (1-based), cached per PDF
  const doc = P.doc; P.ptext ??= new Map();
  if (!P.ptext.has(i)) P.ptext.set(i, doc.getPage(i).then(pg => pg.getTextContent()).then(tc => normQ(tc.items.map(t => t.str).join(''))).catch(() => ''));
  return P.ptext.get(i);
}
async function anchorNotes() {
  const doc = P.doc; if (!doc) return;
  P.anch ??= new Map();
  let moved = false;
  for (const n of N.list) {
    if (P.anch.has(n.id)) continue;
    if (!normQ(n.quote) && !n.ctx) { P.anch.set(n.id, { ok: true }); continue; }
    const order = [n.page]; for (let d = 1; d < doc.numPages; d++) order.push(n.page - d, n.page + d);
    let page = null;
    for (const pn of order) {
      if (pn < 1 || pn > doc.numPages) continue;
      const cs = quoteCandidates(await pageNorm(pn), n); if (doc !== P.doc) return;
      // on its own page anything goes (nearest one wins later); another page needs a confident match ("We" is everywhere)
      if (cs.length && (pn === n.page || cs.some(c => confident(c, n)))) { page = pn; break; }
    }
    if (doc !== P.doc) return;
    P.anch.set(n.id, { page, ok: false });
    if (page == null) { P.stale.add(n.id); continue; }
    P.stale.delete(n.id);
    if (page !== n.page) { n.page = page; moved = true; }
  }
  for (const el of pdfEl.querySelectorAll('.page[data-tl]')) moved = rectsFromTextLayer(el) || moved;
  if (moved) saveAnchors();
  pdfEl.querySelectorAll('.page').forEach(paintNotes);
}
// rebuild boxes for the memos on this page from its rendered text layer; true if anything changed
function rectsFromTextLayer(el) {
  const pn = +el.dataset.n, tl = el.querySelector('.textLayer'); if (!tl || !P.anch) return false;
  const todo = N.list.filter(n => n.page === pn && P.anch.get(n.id) && !P.anch.get(n.id).ok && P.anch.get(n.id).page === pn);
  if (!todo.length) return false;
  const nodes = [], walker = document.createTreeWalker(tl, NodeFilter.SHOW_TEXT);
  // text nodes joined with a space where pdf.js left none, so quotes read "and easy", not "andeasy" (matching ignores spaces anyway)
  let full = ''; for (let t; (t = walker.nextNode());) { if (full && !/\s$/.test(full) && !/^\s/.test(t.data)) full += ' '; nodes.push([t, full.length]); full += t.data; }
  const { s: hay, idx } = normMap(full);
  const at = off => { let lo = 0, hi = nodes.length - 1; while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (nodes[mid][1] <= off) lo = mid; else hi = mid - 1; } return [nodes[lo][0], off - nodes[lo][1]]; };
  const pr = el.getBoundingClientRect(), scale = effectiveScale();
  let changed = false;
  const boxes = (s, e, snap) => {
    let rs = idx[s], re = idx[e - 1] + 1;
    if (snap) { const w = /[\p{L}\p{N}]/u; while (rs > 0 && w.test(full[rs - 1]) && w.test(full[rs])) rs--; while (re < full.length && w.test(full[re]) && w.test(full[re - 1])) re++; }
    const rg = document.createRange();
    const [sn, so] = at(rs), [en, eo] = at(re - 1);
    rg.setStart(sn, so); rg.setEnd(en, eo + 1);
    const raw = [];
    for (const rc of rg.getClientRects()) if (rc.width >= 1 && rc.height >= 1 && rc.height < 60 * scale) raw.push({ x: (rc.left - pr.left) / scale, y: (rc.top - pr.top) / scale, w: rc.width / scale, h: rc.height / scale });
    return { rects: mergeRects(raw), text: rg.toString().replace(/\s+/g, ' ').trim() };
  };
  for (const n of todo) {
    P.anch.get(n.id).ok = true;
    const cs = quoteCandidates(hay, n).filter(c => c.e > c.s);
    if (!cs.length) { P.stale.add(n.id); continue; }
    const o = n.rects?.[0];
    for (const c of cs) {
      Object.assign(c, boxes(c.s, c.e, !c.exact));
      const r = c.rects[0]; c.dist = r && o ? Math.hypot(r.x - o.x, r.y - o.y) : 1e9;
    }
    // most surrounding text in agreement first, then the one closest to where the memo was
    cs.sort((a, b) => (b.ctx - a.ctx) || (!!b.exact - !!a.exact) || (a.dist - b.dist));
    const best = cs[0]; if (!best.rects.length) continue;
    P.stale.delete(n.id);
    if (JSON.stringify(best.rects) !== JSON.stringify(n.rects)) { n.rects = best.rects; changed = true; }
    const btext = full.slice(idx[best.s], idx[best.e - 1] + 1).replace(/\s+/g, ' ').trim();
    if (best.bridged && btext && btext !== n.quote) { n.quote = btext.slice(0, 2000); changed = true; }   // e.g. [53] → [54]
    // keep the surrounding text current, but only when the match is trustworthy (or the memo simply didn't move)
    if (confident(best, n) || best.dist < 3 || (cs.length === 1 && best.exact)) {
      const pre = full.slice(Math.max(0, idx[best.s] - 80), idx[best.s]).replace(/\s+/g, ' ').slice(-60);
      const post = full.slice(idx[best.e - 1] + 1, idx[best.e - 1] + 81).replace(/\s+/g, ' ').slice(0, 60);
      if (pre !== n.ctx?.pre || post !== n.ctx?.post) { n.ctx = { pre, post }; changed = true; }
    }
  }
  return changed;
}
let anchorSaveT = null;
function saveAnchors() {   // persist moved boxes quietly (the memo file is also what Claude reads)
  clearTimeout(anchorSaveT);
  anchorSaveT = setTimeout(() => api('PUT', '/api/notes', { p: S.proj, notes: N.all }).catch(() => {}), 800);
}
function placeFloating(el, x, y) {
  el.classList.remove('hidden');
  const w = el.offsetWidth, h = el.offsetHeight;
  el.style.left = Math.max(6, Math.min(innerWidth - w - 6, x)) + 'px';
  el.style.top = (y + h + 6 > innerHeight ? Math.max(6, y - h - 30) : y) + 'px';
}
pdfEl.addEventListener('mouseup', () => setTimeout(() => {
  if (!$('#annoPop').classList.contains('hidden')) return;
  const d = selectionToRects();
  if (!d) { $('#annoBtn').classList.add('hidden'); return; }
  N.draft = d;
  placeFloating($('#annoBtn'), d.last.right - 30, d.last.bottom + 6);
}, 0));
document.addEventListener('selectionchange', () => { if (getSelection()?.isCollapsed) $('#annoBtn').classList.add('hidden'); });
pdfEl.addEventListener('scroll', () => { $('#annoBtn').classList.add('hidden'); });
$('#annoBtn').addEventListener('mousedown', e => e.preventDefault()); // keep the PDF selection alive
$('#annoBtn').onclick = () => {
  const d = N.draft; if (!d) return;
  $('#annoBtn').classList.add('hidden');
  openAnnoPop(null, d.last.left, d.last.bottom + 8);
};
function openAnnoPop(note, x, y) {
  hideAnnoTip();
  N.active = note?.id || null;
  const d = note || N.draft;
  $('#annoQuote').textContent = d.quote;
  $('#annoNum').textContent = note ? _t("메모 #{n}", { n: note.num }) : _t("새 메모 #{n}", { n: nextNum() });
  $('#annoText').value = note?.note || '';
  for (const id of ['#annoAsk', '#annoDel', '#annoResolve']) $(id).classList.toggle('hidden', !note);
  $('#annoSrc').classList.toggle('hidden', !note?.source);
  $('#annoResolve').textContent = note?.resolved ? _t("다시 열기") : _t("완료");
  $('#annoSave').textContent = note ? _t("저장") : _t("메모 추가");
  placeFloating($('#annoPop'), x, y);
  repaintNotes();
  setTimeout(() => $('#annoText').focus(), 0);
}
function closeAnnoPop() { $('#annoPop').classList.add('hidden'); N.active = null; N.draft = null; repaintNotes(); }
async function commitAnno() {
  const text = $('#annoText').value.trim();
  if (N.active) {
    const n = N.list.find(n => n.id === N.active);
    if (n) { n.note = text; n.updated = new Date().toISOString(); }
  } else if (N.draft) {
    const d = N.draft, r0 = d.rects[0];
    const n = { id: 'n' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5), num: nextNum(), page: d.page, rects: d.rects, quote: d.quote, ctx: d.ctx || undefined, note: text, source: null, resolved: false, created: new Date().toISOString() };
    P.anch?.set(n.id, { page: d.page, ok: true });   // boxes come straight from the current PDF
    N.all.push(n); N.list.push(n);
    getSelection()?.removeAllRanges();
    try { const src = await api('GET', '/api/synctex/edit?' + q({ page: d.page, x: (r0.x + Math.min(r0.w, 20) / 2).toFixed(2), y: (r0.y + r0.h / 2).toFixed(2) })); if (src) n.source = src; } catch {}
  }
  closeAnnoPop();
  await saveNotes();
}
$('#annoSave').onclick = commitAnno;
$('#annoText').addEventListener('keydown', e => {
  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); commitAnno(); }
  else if (e.key === 'Escape') { e.preventDefault(); closeAnnoPop(); }
});
// "delete" = archive: the memo leaves the PDF and the list but stays in the file (restore / delete for good from 보관함)
$('#annoDel').onclick = async () => { const n = N.all.find(n => n.id === N.active); if (n) { n.archived = true; n.archivedAt = new Date().toISOString(); } closeAnnoPop(); await saveNotes(); toast(_t("메모 #{n} 보관함으로 옮김 (메모 목록 → 보관함에서 복원)", { n: n?.num }), 3000); };
$('#annoResolve').onclick = async () => { const n = N.list.find(n => n.id === N.active); if (n) { n.note = $('#annoText').value.trim(); n.resolved = !n.resolved; } closeAnnoPop(); await saveNotes(); };
$('#annoSrc').onclick = () => { const n = N.list.find(n => n.id === N.active); if (n?.source && S.files.some(f => f.path === n.source.file)) openFile(n.source.file, n.source.line); };
$('#annoAsk').onclick = async () => {
  const n = N.list.find(n => n.id === N.active); if (!n) return;
  n.note = $('#annoText').value.trim();
  closeAnnoPop(); await saveNotes();
  showChat();
  sendChat(_t("메모 #{n}을 반영해줘.", { n: n.num }), { notes: [n] });
};
document.addEventListener('mousedown', e => {
  if (!$('#annoPop').classList.contains('hidden') && !e.target.closest('#annoPop')) closeAnnoPop();
  if (!$('#notesList').classList.contains('hidden') && !e.target.closest('#notesList, #notesBtn')) $('#notesList').classList.add('hidden');
}, true);
// click on a highlight → open its memo (delayed so a double-click can still do SyncTeX)
pdfEl.addEventListener('click', e => {
  clearTimeout(N.clickT);
  if (e.detail > 1 || !getSelection()?.isCollapsed) return;
  const hit = noteAt(e); if (!hit) return;
  hideAnnoTip();
  const cx = e.clientX, cy = e.clientY;
  N.clickT = setTimeout(() => openAnnoPop(hit, cx - 20, cy + 14), 260);
});
pdfEl.addEventListener('dblclick', () => clearTimeout(N.clickT), true);
function noteAt(e) {
  const page = e.target.closest?.('#pdf .page'); if (!page || !N.list.length) return null;
  const pr = page.getBoundingClientRect(), scale = effectiveScale();
  const x = (e.clientX - pr.left) / scale, y = (e.clientY - pr.top) / scale, pn = +page.dataset.n;
  const st = n => P.stale?.has(n.id) || !noteShown(n);
  return N.list.find(n => n.page === pn && !(st(n) && n.resolved) && Math.hypot(x - (n.rects[0].x - 11), y - (n.rects[0].y + 7)) < 9) // the ✎ pin
    || N.list.find(n => n.page === pn && !st(n) && n.rects.some(r => x >= r.x - 2 && x <= r.x + r.w + 2 && y >= r.y - 2 && y <= r.y + r.h + 2));
}
// hover over a highlight / ✎ pin → show the memo text
function hideAnnoTip() { $('#annoTip').classList.add('hidden'); pdfEl.classList.remove('anno-hover'); N.tipId = null; }
pdfEl.addEventListener('mousemove', e => {
  if (N.tipRaf) return;
  const ev = { target: e.target, clientX: e.clientX, clientY: e.clientY, buttons: e.buttons };
  N.tipRaf = requestAnimationFrame(() => {
    N.tipRaf = 0;
    const hit = ev.buttons ? null : noteAt(ev);
    if (!hit || !$('#annoPop').classList.contains('hidden')) return hideAnnoTip();
    pdfEl.classList.add('anno-hover');
    const tip = $('#annoTip');
    if (N.tipId !== hit.id) {
      N.tipId = hit.id;
      tip.className = hit.resolved ? 'resolved' : '';
      tip.innerHTML = `<div class="t"><b class="num">#${hit.num}</b> ${hit.resolved ? '✓ ' : ''}${hit.note ? esc(hit.note) : `<span class="muted">${_t("(메모 없음)")}</span>`}</div><div class="m">p.${hit.page}${hit.source ? ` · ${esc(hit.source.file)}:${hit.source.line}` : ''} · ${_t("클릭해서 편집 · 채팅에서 #{n}로 지칭", { n: hit.num })}</div>`;
    }
    placeFloating(tip, ev.clientX + 12, ev.clientY + 16);
  });
});
pdfEl.addEventListener('mouseleave', hideAnnoTip);
pdfEl.addEventListener('scroll', hideAnnoTip, { passive: true });
pdfEl.addEventListener('mousedown', hideAnnoTip);
function renderNotesList() {
  const el = $('#notesList');
  const items = [...N.list].sort((a, b) => (a.num || 0) - (b.num || 0));
  const arch = N.all.filter(n => n.archived).sort((a, b) => (b.archivedAt || '').localeCompare(a.archivedAt || ''));
  const done = N.list.filter(n => n.resolved).length;
  el.innerHTML = `<div class="notes-head"><span>${_t("메모 {n}개", { n: N.list.length })}</span><span class="spacer"></span>${done ? `<label class="small muted show-res" title="${_t("해결(✓)된 메모도 PDF에 표시")}"><input type="checkbox" ${N.showResolved ? 'checked' : ''}> ${_t("해결된 것도 표시")}</label><button class="ghost small" data-act="arch-done" title="${_t("해결된 메모 {n}개를 보관함으로 (언제든 복원 가능)", { n: done })}">✓ ${_t("{n}개 보관", { n: done })}</button>` : ''}${N.list.some(n => !n.resolved) ? `<button class="claude small" data-act="all">✦ ${_t("열린 메모 전부 반영")}</button>` : ''}</div>`
    + (items.length ? items.map(n => `<div class="note-row ${n.resolved ? 'resolved' : ''}" data-id="${esc(n.id)}"><button class="ghost small to-chat" data-num="${n.num}" title="${_t("채팅 입력창에 #{n} 넣기", { n: n.num })}">→ ${_t("채팅")}</button><div><b class="num">#${n.num}</b> ${n.resolved ? '✓ ' : ''}${esc(n.note || _t("(메모 없음)"))}</div><div class="q">“${esc(n.quote)}”</div><div class="meta">p.${n.page}${n.source ? ` · ${esc(n.source.file)}:${n.source.line}` : ''}</div></div>`).join('')
      : `<div class="note-row muted">${_t("PDF에서 텍스트를 드래그한 뒤 ✎ 메모를 누르세요.")}</div>`)
    + (arch.length ? `<div class="notes-head arch-head" data-act="arch-toggle"><span>${N.archOpen ? '▾' : '▸'} ${_t("보관함 {n}개", { n: arch.length })}</span><span class="spacer"></span><span class="muted small">${_t("삭제·보관한 메모 (PDF에 안 보임)")}</span></div>`
      + (N.archOpen ? arch.map(n => `<div class="note-row archived" data-aid="${esc(n.id)}"><div><b class="num">#${n.num}</b> ${n.resolved ? '✓ ' : ''}${esc(n.note || _t("(메모 없음)"))}</div><div class="q">“${esc(n.quote)}”</div><div class="meta">p.${n.page} · ${_t("{t} 보관", { t: relTime(n.archivedAt || n.created) })}<span class="spacer"></span><button class="ghost small" data-restore="${esc(n.id)}">${_t("복원")}</button><button class="ghost small danger" data-purge="${esc(n.id)}">${_t("영구 삭제")}</button></div></div>`).join('') : '') : '');
  el.onclick = async ev => {
    const t = ev.target;
    if (t.closest('[data-act="arch-toggle"]')) { ev.stopPropagation(); N.archOpen = !N.archOpen; renderNotesList(); return; }
    if (t.closest('[data-act="arch-done"]')) { ev.stopPropagation(); const now = new Date().toISOString(); N.list.filter(n => n.resolved).forEach(n => { n.archived = true; n.archivedAt = now; }); await saveNotes(); return; }
    const rs = t.closest('[data-restore]'); if (rs) { ev.stopPropagation(); const n = N.all.find(n => n.id === rs.dataset.restore); if (n) { delete n.archived; delete n.archivedAt; P.anch?.delete(n.id); } await saveNotes(); anchorNotes(); return; }
    const pg = t.closest('[data-purge]'); if (pg) { ev.stopPropagation();
      if (pg.dataset.sure !== '1') { pg.dataset.sure = '1'; pg.textContent = _t("정말 삭제?"); setTimeout(() => { if (pg.isConnected) { pg.dataset.sure = ''; pg.textContent = _t("영구 삭제"); } }, 3000); return; }
      N.all = N.all.filter(n => n.id !== pg.dataset.purge); await saveNotes(); return; }
    if (t.closest('.archived')) ev.stopPropagation();
  };
  el.querySelector('.show-res input')?.addEventListener('change', e => { N.showResolved = e.target.checked; LS.set('showResolved', N.showResolved); repaintNotes(); });
  el.querySelector('.show-res')?.addEventListener('click', e => e.stopPropagation());
  el.querySelector('[data-act="all"]')?.addEventListener('click', () => {
    el.classList.add('hidden');
    const open = N.list.filter(n => !n.resolved);
    showChat();
    sendChat(_t("열린 PDF 메모 {n}개를 모두 반영해줘.", { n: open.length }), { notes: open });
  });
  el.querySelectorAll('.to-chat').forEach(b => b.onclick = ev => {
    ev.stopPropagation(); el.classList.add('hidden'); showChat();
    const inp = $('#chatInput'), tag = `#${b.dataset.num} `;
    inp.value = inp.value && !/\s$/.test(inp.value) ? inp.value + ' ' + tag : inp.value + tag;
    inp.setSelectionRange(inp.value.length, inp.value.length); renderChips();
  });
  el.querySelectorAll('.note-row[data-id]').forEach(row => row.onclick = () => {
    const n = N.list.find(n => n.id === row.dataset.id); if (!n) return;
    el.classList.add('hidden');
    focusNote(n);
  });
}
function focusNote(n) {
  const page = pdfEl.querySelector(`.page[data-n="${n.page}"]`); if (!page) return;
  const scale = effectiveScale();
  pdfEl.scrollTo({ top: page.offsetTop + n.rects[0].y * scale - pdfEl.clientHeight / 3 });
  setTimeout(() => { const pr = page.getBoundingClientRect(); openAnnoPop(n, pr.left + n.rects[0].x * scale, pr.top + (n.rects[n.rects.length - 1].y + n.rects[n.rects.length - 1].h) * scale + 8); }, 120);
}
$('#notesBtn').onclick = () => { const el = $('#notesList'); el.classList.toggle('hidden'); if (!el.classList.contains('hidden')) renderNotesList(); };

// ------------------------------------------------------------------ git
async function refreshGit() {
  try { S.git = await api('GET', '/api/git/status?' + q()); } catch { return; }
  const b = $('#gitBtn');
  b.classList.toggle('hidden', !S.git.git);
  if (!S.git.git) return;
  const parts = [];
  if (S.git.dirty) parts.push(_t("{n} 변경", { n: S.git.dirty }));
  if (S.git.ahead) parts.push(`↑${S.git.ahead}`);
  if (S.git.behind) parts.push(`↓${S.git.behind}`);
  $('#gitLabel').textContent = S.git.remote ? (parts.length ? `Sync · ${parts.join(' ')}` : 'Sync') : (parts.length ? `Commit · ${parts.join(' ')}` : 'Commit');
  b.title = S.git.remote ? `${S.git.remote}\n${_t("커밋 → pull --rebase → push")}` : _t("원격 없음: 로컬 커밋만");
}
$('#gitBtn').onclick = async () => {
  await saveCurrent(false);
  const b = $('#gitBtn'); b.disabled = true; $('#gitLabel').textContent = 'Syncing…';
  try {
    const r = await api('POST', '/api/git/sync', { p: S.proj });
    toast(r.ok ? _t("동기화 완료") : (r.error + '\n' + r.log.slice(-600)), r.ok ? 2000 : 9000);
  } catch (e) { toast(e.message, 6000); }
  b.disabled = false; refreshGit(); loadTree();
};

// ------------------------------------------------------------------ chat
function showChat() { document.body.classList.remove('no-chat'); LS.set('chat', true); setTimeout(() => $('#chatInput').focus(), 0); }
function toggleChat() { document.body.classList.toggle('no-chat'); setCols(); LS.set('chat', !document.body.classList.contains('no-chat')); if (!document.body.classList.contains('no-chat')) $('#chatInput').focus(); }
$('#claudeBtn').onclick = toggleChat;
if (!LS.get('chat', true)) document.body.classList.add('no-chat');
// ---- model / effort settings (chat + inline ⌘K), passed as --model / --effort
const LATEST = ' ' + _t("(최신)");
const MODEL_OPTS = `<option value="">${_t("기본 (Claude Code 설정)")}</option>
<optgroup label="${_t("최신 별칭")}"><option value="fable">Fable${LATEST}</option><option value="opus">Opus${LATEST}</option><option value="sonnet">Sonnet${LATEST}</option><option value="haiku">Haiku${LATEST}</option></optgroup>
<optgroup label="${_t("버전 고정")}">${[['claude-fable-5-2', 'Fable 5.2'], ['claude-opus-5-5', 'Opus 5.5'], ['claude-opus-5', 'Opus 5'], ['claude-opus-4-7', 'Opus 4.7'], ['claude-opus-4-6', 'Opus 4.6'], ['claude-sonnet-5-5', 'Sonnet 5.5'], ['claude-sonnet-5', 'Sonnet 5'], ['claude-sonnet-4-6', 'Sonnet 4.6'], ['claude-haiku-5-5', 'Haiku 5.5'], ['claude-haiku-4-5', 'Haiku 4.5']].map(([v, l]) => `<option value="${v}">${l}</option>`).join('')}</optgroup>
<option value="__custom">${_t("직접 입력…")}</option>`;
const EFFORT_OPTS = [['', _t("기본")], ['low', 'low'], ['medium', 'med'], ['high', 'high'], ['xhigh', 'xhigh'], ['max', 'max']];
const AI = LS.get('aiCfg', null) || { chat: { model: LS.get('chatModel', ''), custom: '', effort: '' }, inline: { model: LS.get('inlineModel', 'sonnet'), custom: '', effort: '' } };
const aiModel = w => AI[w].model === '__custom' ? AI[w].custom.trim() : AI[w].model;
const aiEffort = w => AI[w].effort || undefined;
function modelName(m) {
  if (!m) return _t("기본 모델");
  const o = [...$('#chatModelSel').options].find(o => o.value === m);
  return o && m !== '__custom' ? o.textContent.replace(LATEST, '') : m.replace(/^claude-/, '');
}
function renderAiCfg() {
  for (const w of ['chat', 'inline']) {
    $(`#${w}ModelSel`).value = AI[w].model;
    $(`#${w}ModelCustom`).classList.toggle('hidden', AI[w].model !== '__custom');
    $(`#${w}ModelCustom`).value = AI[w].custom;
    $(`#${w}Effort`).querySelectorAll('button').forEach(b => b.classList.toggle('on', b.dataset.e === AI[w].effort));
  }
  $('#inlineModel').value = AI.inline.model;
  $('#aiCfgLabel').textContent = modelName(aiModel('chat')) + (AI.chat.effort ? ' · ' + AI.chat.effort : '');
  LS.set('aiCfg', AI);
}
for (const w of ['chat', 'inline']) {
  $(`#${w}ModelSel`).innerHTML = MODEL_OPTS;
  $(`#${w}ModelSel`).onchange = e => { AI[w].model = e.target.value; renderAiCfg(); if (e.target.value === '__custom') $(`#${w}ModelCustom`).focus(); };
  $(`#${w}ModelCustom`).oninput = e => { AI[w].custom = e.target.value; renderAiCfg(); };
  $(`#${w}Effort`).innerHTML = EFFORT_OPTS.map(([v, l]) => `<button data-e="${v}" title="${v ? '--effort ' + v : _t("모델 기본값")}">${l}</button>`).join('');
  $(`#${w}Effort`).onclick = e => { const b = e.target.closest('button'); if (b) { AI[w].effort = b.dataset.e; renderAiCfg(); } };
}
$('#inlineModel').innerHTML = MODEL_OPTS.replace(_t("기본 (Claude Code 설정)"), _t("기본"));
$('#inlineModel').onchange = e => { AI.inline.model = e.target.value; renderAiCfg(); if (e.target.value === '__custom') { $('#aiCfg').classList.remove('hidden'); showChat(); $('#inlineModelCustom').focus(); } };
$('#aiCfgBtn').onclick = () => $('#aiCfg').classList.toggle('hidden');
document.addEventListener('mousedown', e => {
  if (!$('#aiCfg').classList.contains('hidden') && !e.target.closest('#aiCfg, #aiCfgBtn')) $('#aiCfg').classList.add('hidden');
}, true);
renderAiCfg();

const chips = { sel: true, err: false, notes: false };
function selectionInfo() {
  if (!S.cur) return null;
  const s = view.state.selection.main;
  if (s.empty) return null;
  const d = view.state.doc;
  return { text: d.sliceString(s.from, s.to), from: d.lineAt(s.from).number, to: d.lineAt(s.to).number };
}
function renderChips() {
  const el = $('#ctxChips'); el.innerHTML = '';
  if (S.cur) el.insertAdjacentHTML('beforeend', `<span class="chip">📄 ${esc(S.cur)}</span>`);
  const sel = selectionInfo();
  if (sel) el.insertAdjacentHTML('beforeend', `<span class="chip ${chips.sel ? 'on' : ''}" data-c="sel">${_t("선택")} L${sel.from}–${sel.to}</span>`);
  if (S.compile?.errors.length) el.insertAdjacentHTML('beforeend', `<span class="chip ${chips.err ? 'on' : ''}" data-c="err">${_t("에러 {n}개 포함", { n: S.compile.errors.length })}</span>`);
  const refd = notesInText($('#chatInput').value);
  if (refd.length) el.insertAdjacentHTML('beforeend', `<span class="chip on" title="${esc(refd.map(n => `#${n.num}: ${n.note || _t("(메모 없음)")}`).join('\n'))}">✎ ${refd.map(n => '#' + n.num).join(' ')} ${_t("첨부")}</span>`);
  const openNotes = N.list.filter(n => !n.resolved).length;
  if (openNotes) el.insertAdjacentHTML('beforeend', `<span class="chip ${chips.notes ? 'on' : ''}" data-c="notes">✎ ${_t("메모 {n}개 포함", { n: openNotes })}</span>`);
  el.querySelectorAll('[data-c]').forEach(c => c.onclick = () => { chips[c.dataset.c] = !chips[c.dataset.c]; renderChips(); });
}
view.dom.addEventListener('mouseup', () => setTimeout(renderChips, 0));
view.dom.addEventListener('keyup', () => { clearTimeout(renderChips.t); renderChips.t = setTimeout(renderChips, 200); });

// ---- image attachments (paste / drop / 📎) → uploaded right away, sent as image blocks with the next message
const CI = []; // { key, url (object URL), f (server name, once uploaded), p (upload promise) }
async function shrinkImage(file) {
  // the API rejects images > ~5MB; scale anything big down to ≤2000px JPEG
  if (file.size < 3.5e6 && file.type !== 'image/gif') {
    const bmp = await createImageBitmap(file).catch(() => null);
    if (!bmp || Math.max(bmp.width, bmp.height) <= 2400) return file;
  }
  const bmp = await createImageBitmap(file);
  const k = Math.min(1, 2000 / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas'); c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
  const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.drawImage(bmp, 0, 0, c.width, c.height);
  return await new Promise(r => c.toBlob(r, 'image/jpeg', 0.9));
}
function attachImages(files) {
  if (!S.proj) return;
  for (const file of files) {
    if (!/^image\/(png|jpeg|gif|webp)$/.test(file.type)) { toast(_t("PNG/JPEG/GIF/WebP 이미지만 첨부할 수 있습니다")); continue; }
    if (CI.length >= 10) { toast(_t("이미지는 한 번에 10개까지")); break; }
    const it = { key: Math.random().toString(36).slice(2), url: URL.createObjectURL(file) };
    it.p = (async () => {
      const blob = await shrinkImage(file);
      const r = await fetch('/api/claude/upload?' + q(), { method: 'POST', body: blob, headers: { 'Content-Type': blob.type } });
      const j = await r.json(); if (!r.ok) throw new Error(j.error || r.statusText);
      it.f = j.f;
    })().catch(e => { toast(_t("이미지 업로드 실패: ") + e.message); removeImage(it.key); }).finally(renderImages);
    CI.push(it);
  }
  renderImages();
}
function removeImage(key) { const i = CI.findIndex(x => x.key === key); if (i >= 0) { URL.revokeObjectURL(CI[i].url); CI.splice(i, 1); } renderImages(); }
function renderImages() {
  const el = $('#chatImgs');
  el.classList.toggle('hidden', !CI.length);
  el.innerHTML = CI.map(x => `<div class="ci ${x.f ? '' : 'uploading'}"><img src="${x.url}"><button class="x" data-k="${x.key}" title="${_t("빼기")}">✕</button></div>`).join('');
  el.querySelectorAll('.x').forEach(b => b.onclick = () => removeImage(b.dataset.k));
}
$('#attachBtn').onclick = () => $('#attachInput').click();
$('#attachInput').onchange = e => { attachImages([...e.target.files]); e.target.value = ''; };
$('#chatInput').addEventListener('paste', e => {
  const files = [...(e.clipboardData?.files || [])].filter(f => f.type.startsWith('image/'));
  if (files.length) { e.preventDefault(); attachImages(files); }
});
{
  const chat = $('#chat'); let depth = 0;
  const hasFiles = e => [...(e.dataTransfer?.types || [])].includes('Files');
  chat.addEventListener('dragenter', e => { if (hasFiles(e)) { depth++; chat.classList.add('dragover'); } });
  chat.addEventListener('dragleave', e => { if (hasFiles(e) && --depth <= 0) { depth = 0; chat.classList.remove('dragover'); } });
  chat.addEventListener('dragover', e => { if (hasFiles(e)) e.preventDefault(); });
  chat.addEventListener('drop', e => {
    if (!hasFiles(e)) return;
    e.preventDefault(); depth = 0; chat.classList.remove('dragover');
    attachImages([...e.dataTransfer.files]); showChat();
  });
}
const imgUrl = f => '/api/claude/image?' + q({ f });
function viewImage(src) {
  const v = document.createElement('div'); v.id = 'imgView'; v.innerHTML = `<img src="${src}">`;
  v.onclick = () => v.remove(); document.body.append(v);
  const esc_ = e => { if (e.key === 'Escape') { v.remove(); removeEventListener('keydown', esc_, true); } }; addEventListener('keydown', esc_, true);
}
$('#messages').addEventListener('click', e => { const im = e.target.closest('.msg-imgs img'); if (im) viewImage(im.src); });

let curMsg = null, curText = '';
async function sendChat(text, opts = {}) {
  text = text.trim();
  if (!S.proj || (!text && !CI.length)) return;
  if (CI.some(x => !x.f)) { $('#chatStatus').textContent = _t("이미지 업로드 중…"); await Promise.all(CI.map(x => x.p)); }
  const images = CI.filter(x => x.f).map(x => x.f);
  if (!text) text = _t("첨부한 이미지를 봐줘.");
  await saveCurrent(false);
  const sel = selectionInfo();
  const context = { file: S.cur, line: S.cur ? view.state.doc.lineAt(view.state.selection.main.head).number : null };
  if (sel && chips.sel) Object.assign(context, { selection: sel.text.slice(0, 12000), selFrom: sel.from, selTo: sel.to });
  if ((chips.err || opts.includeErrors) && S.compile?.errors.length) context.errors = S.compile.errors;
  const strip = n => ({ id: n.id, num: n.num, page: n.page, quote: n.quote, note: n.note, source: n.source, resolved: n.resolved });
  const att = opts.notes ? [...opts.notes] : chips.notes ? N.list.filter(n => !n.resolved) : [];
  for (const n of notesInText(text)) if (!att.includes(n)) att.push(n);
  if (att.length) context.notes = att.map(strip);
  const nonce = Math.random().toString(36).slice(2);
  if (!S.convId) S.pendingNonce = nonce;
  S.ws.send(JSON.stringify({ type: 'chat', conv: S.convId || null, nonce, prompt: text, context, images, model: aiModel('chat') || undefined, effort: aiEffort('chat'), now: !!opts.now }));
  $('#chatInput').value = '';
  for (const x of CI.splice(0)) URL.revokeObjectURL(x.url);
  renderImages();
  $('.hint')?.remove();
}
$('#sendBtn').onclick = () => sendChat($('#chatInput').value);
$('#sendNowBtn').onclick = () => sendChat($('#chatInput').value, { now: true });
$('#chatInput').addEventListener('input', () => { clearTimeout(renderChips.t); renderChips.t = setTimeout(renderChips, 150); });
$('#chatInput').addEventListener('keydown', e => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); sendChat(e.target.value, { now: (e.metaKey || e.ctrlKey) && viewedRunning() }); }
});
$('#stopBtn').onclick = () => S.convId && api('POST', '/api/claude/stop', { p: S.proj, id: S.convId });
$('#newChatBtn').onclick = () => { renderConv(null, true); $('#chatInput').focus(); };
// replay a saved transcript (server: ~/.latex-studio/chats) into the chat pane
const HINT_HTML = $('#messages').innerHTML;
function renderConv(conv, fresh) {
  const el = $('#messages');
  curMsg = null; curText = ''; S.thinkEl = null; S.toolEls = new Map();
  S.convId = conv?.id || null;
  if (S.proj) LS.set('conv.' + S.proj, S.convId);
  renderSessions(); setChatBusy(viewedRunning());
  if (!conv || !conv.events.length) { el.innerHTML = fresh ? '' : HINT_HTML; if (fresh) addNote(_t("새 대화를 시작합니다. 다른 세션이 작업 중이어도 동시에 돌릴 수 있습니다.")).classList.add('fresh-note'); return; }
  el.innerHTML = '';
  const lastDone = conv.events.map(e => e.kind).lastIndexOf('done');
  conv.events.forEach((e, i) => {
    if (e.kind === 'start' && e.t) addEl('chat-time muted small', esc(new Date(e.t).toLocaleString(LOCALE(), { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })));
    if (e.kind === 'text') { onClaude({ kind: 'text_start' }, true); if (e.text) onClaude({ kind: 'delta', text: e.text }, true); }
    else onClaude(e, true, i === lastDone);
  });
  if (!conv.events.length || conv.events[conv.events.length - 1].kind === 'done') { curMsg?.classList.remove('typing'); curMsg = null; }
  el.scrollTop = el.scrollHeight;
}
function relTime(iso) {
  const d = (Date.now() - new Date(iso)) / 1000;
  if (d < 60) return _t("방금"); if (d < 3600) return _t("{n}분 전", { n: Math.floor(d / 60) }); if (d < 86400) return _t("{n}시간 전", { n: Math.floor(d / 3600) });
  if (d < 7 * 86400) return _t("{n}일 전", { n: Math.floor(d / 86400) });
  return new Date(iso).toLocaleDateString(LOCALE());
}
async function renderChatHist() {
  const el = $('#chatHist');
  el.innerHTML = `<div class="note-row muted">${_t("불러오는 중…")}</div>`;
  let r; try { r = await api('GET', '/api/claude/chats?' + q()); } catch (e) { el.innerHTML = `<div class="note-row muted">${esc(e.message)}</div>`; return; }
  el.innerHTML = `<div class="notes-head"><span>${_t("지난 대화 {n}개", { n: r.chats.length })}</span><span class="spacer"></span><button class="ghost small" data-act="new">＋ ${_t("새 대화")}</button></div>`
    + (r.chats.length ? r.chats.map(c => `<div class="note-row hist-row ${c.id === S.convId ? 'current' : ''}" data-id="${esc(c.id)}" style="--sc:${sessColor(c.color)}"><div class="hist-title"><span class="hist-dot ${c.live ? 'live' : ''} ${c.running ? 'run' : ''}"></span>${esc(c.title || _t("(제목 없음)"))}</div><div class="meta">${relTime(c.replied || c.updated || c.created)} · ${_t("{n}번 주고받음", { n: c.turns })}${c.running ? ' · ' + _t("작업 중") : ''}</div><button class="icon hist-ren" data-ren="${esc(c.id)}" title="${_t("이름 바꾸기")}">✎</button><button class="icon hist-del" data-del="${esc(c.id)}" title="${_t("삭제")}">✕</button></div>`).join('')
      : `<div class="note-row muted">${_t("아직 저장된 대화가 없습니다.")}</div>`);
  el.querySelector('[data-act="new"]').onclick = () => { el.classList.add('hidden'); $('#newChatBtn').click(); };
  el.querySelectorAll('[data-del]').forEach(b => b.onclick = async ev => {
    ev.stopPropagation();
    try { await api('POST', '/api/claude/chats/delete', { p: S.proj, id: b.dataset.del }); } catch (e) { toast(e.message); return; }
    renderChatHist();
  });
  el.querySelectorAll('[data-ren]').forEach(b => b.onclick = ev => {
    ev.stopPropagation();
    const t = b.closest('.hist-row').querySelector('.hist-title');
    t.querySelector('.hist-dot')?.remove();
    editTitle(t, b.dataset.ren, renderChatHist);
  });
  el.querySelectorAll('.hist-row').forEach(row => row.onclick = () => { el.classList.add('hidden'); openSession(row.dataset.id); });
}
$('#histBtn').onclick = () => { const el = $('#chatHist'); el.classList.toggle('hidden'); if (!el.classList.contains('hidden')) renderChatHist(); };
document.addEventListener('mousedown', e => {
  if (!$('#chatHist').classList.contains('hidden') && !e.target.closest('#chatHist, #histBtn')) $('#chatHist').classList.add('hidden');
}, true);
function addEl(cls, html) {
  const m = document.createElement('div'); m.className = cls; m.innerHTML = html;
  $('#messages').append(m); scrollChat(); return m;
}
function addNote(t) { return addEl('muted small', esc(t)); }
function scrollChat() { const m = $('#messages'); if (m.scrollHeight - m.scrollTop - m.clientHeight < 160) m.scrollTop = m.scrollHeight; }
// ---- clickable locations in Claude's replies: file.tex:12(-20) → editor (+PDF), p.3 → PDF page, #3 / 메모 #3 → memo
const LOC_RE = /((?:[\w.\/-]+\/)?[\w.-]+\.(?:tex|bib|sty|cls|bst|bbl|txt|md))(?:(?::|\s+(?:line|L|줄)\s*|#L)(\d+)(?:\s*[-–~]\s*L?(\d+))?)?|\b(?:p\.|page)\s?(\d+)\b|(\d+)\s?(?:페이지|쪽)|(?:메모\s*)?#(\d+)/g;
function resolveFile(f) {
  if (S.files.some(x => x.path === f)) return f;
  if (S.proj && f.startsWith(S.proj + '/')) f = f.slice(S.proj.length + 1);
  if (S.files.some(x => x.path === f)) return f;
  const hits = S.files.filter(x => !x.dir && (x.path.endsWith('/' + f) || x.path.split('/').pop() === f));
  return hits.length === 1 ? hits[0].path : null;
}
function linkifyText(t) {
  return t.replace(LOC_RE, (m, file, l1, l2, pg1, pg2, memo) => {
    if (file) {
      const f = resolveFile(file.replace(/^\.\//, '')); if (!f) return m;
      return `<a class="loc" data-f="${esc(f)}"${l1 ? ` data-l="${l1}"` : ''}${l2 ? ` data-l2="${l2}"` : ''} title="${esc(f)}${l1 ? ' L' + l1 + (l2 ? '–' + l2 : '') : ''} · ${_t("열기")}">${m}</a>`;
    }
    const pg = +(pg1 || pg2);
    if (pg) return P.sizes?.length >= pg ? `<a class="loc" data-p="${pg}" title="${_t("PDF {n}쪽으로", { n: pg })}">${m}</a>` : m;
    if (memo && N.list.some(n => n.num === +memo)) return `<a class="loc memo" data-m="${memo}" title="${_t("메모 #{n} 열기", { n: memo })}">${m}</a>`;
    return m;
  });
}
function linkify(html) {
  let pre = 0;
  return html.split(/(<[^>]+>)/).map(seg => {
    if (seg.startsWith('<')) { if (/^<pre\b/.test(seg)) pre++; else if (seg === '</pre>') pre--; return seg; }
    return pre ? seg : linkifyText(seg);
  }).join('');
}
async function gotoLoc(a) {
  if (a.dataset.f) {
    let l1 = +a.dataset.l || 0; const l2 = +a.dataset.l2 || 0;
    if (a.dataset.find) {
      await openFile(a.dataset.f);
      const idx = view.state.doc.toString().indexOf(a.dataset.find);
      if (idx >= 0) l1 = view.state.doc.lineAt(idx).number;
    }
    await openFile(a.dataset.f, l1 || undefined);
    if (l1 && l2 > l1) { const d = view.state.doc; const A = d.line(Math.min(l1, d.lines)), B = d.line(Math.min(l2, d.lines)); view.dispatch({ selection: { anchor: A.from, head: B.to } }); }
    if (l1 && P.doc && /\.tex$/.test(a.dataset.f)) syncForward({ quiet: true });
  } else if (a.dataset.p) {
    const page = pdfEl.querySelector(`.page[data-n="${a.dataset.p}"]`);
    if (page) pdfEl.scrollTo({ top: page.offsetTop - 8, behavior: 'smooth' });
  } else if (a.dataset.m) {
    const n = N.list.find(n => n.num === +a.dataset.m); if (n) focusNote(n);
  }
}
$('#messages').addEventListener('click', e => {
  const a = e.target.closest('a.loc'); if (!a) return;
  e.preventDefault(); gotoLoc(a);
});
function md(s) { return linkify(mdRaw(s)); }
function mdRaw(s) {
  const blocks = s.split(/```/);
  return blocks.map((b, i) => {
    if (i % 2) return `<pre>${esc(b.replace(/^\w*\n/, ''))}</pre>`;
    return b.split(/\n{2,}/).map(p => {
      const tbl = mdTable(p); if (tbl) return tbl;
      let h = esc(p).replace(/`([^`]+)`/g, '<code>$1</code>').replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');
      if (/^\s*([-*]|\d+\.) /m.test(p) && p.split('\n').every(l => /^\s*([-*]|\d+\.) /.test(l) || !l.trim())) {
        const ordered = /^\s*\d+\./.test(p);
        return `<${ordered ? 'ol' : 'ul'}>${h.split('\n').filter(l => l.trim()).map(l => `<li>${l.replace(/^\s*([-*]|\d+\.) /, '')}</li>`).join('')}</${ordered ? 'ol' : 'ul'}>`;
      }
      return `<p>${h.replace(/\n/g, '<br>')}</p>`;
    }).join('');
  }).join('');
}
// GitHub-style pipe table: header row, |---|:--:| separator, body rows. Returns null if the paragraph isn't one.
function mdTable(p) {
  const lines = p.trim().split('\n');
  if (lines.length < 2 || !lines.every(l => l.trim().startsWith('|'))) return null;
  const cells = l => l.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim());
  const sep = cells(lines[1]);
  if (!sep.every(c => /^:?-+:?$/.test(c))) return null;
  const align = sep.map(c => c.endsWith(':') ? (c.startsWith(':') ? 'center' : 'right') : '');
  const inline = c => esc(c).replace(/`([^`]+)`/g, '<code>$1</code>').replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');
  const row = (l, tag) => `<tr>${cells(l).map((c, i) => `<${tag}${align[i] ? ` style="text-align:${align[i]}"` : ''}>${inline(c)}</${tag}>`).join('')}</tr>`;
  return `<div class="md-table"><table><thead>${row(lines[0], 'th')}</thead><tbody>${lines.slice(2).map(l => row(l, 'td')).join('')}</tbody></table></div>`;
}
function lineDiff(a = '', b = '') {
  const A = a.split('\n'), B = b.split('\n');
  let s = 0; while (s < A.length && s < B.length && A[s] === B[s]) s++;
  let e = 0; while (e < A.length - s && e < B.length - s && A[A.length - 1 - e] === B[B.length - 1 - e]) e++;
  return [...A.slice(s, A.length - e).map(l => `<div class="d">- ${esc(l)}</div>`), ...B.slice(s, B.length - e).map(l => `<div class="a">+ ${esc(l)}</div>`)].join('');
}
function onClaude(m, replay = false, undoable = true) {
  if (m.kind === 'start') {
    if (!replay) { setChatBusy(true); $('.hint')?.remove(); $('.fresh-note')?.remove(); }
    if (m.images?.length) addEl('msg-imgs', m.images.map(f => `<img src="${imgUrl(f)}" loading="lazy">`).join(''));
    const um = addEl('msg user', esc(m.prompt));
    if (m.sent) { const b = document.createElement('button'); b.className = 'prompt-btn'; b.title = _t("Claude에 실제로 보낸 프롬프트 보기 (편집기 맥락·시스템 프롬프트 포함)"); b.textContent = _t("프롬프트"); b.onclick = () => showPrompt(m); um.append(b); }
    curMsg = null; curText = '';
  } else if (m.kind === 'model') {
    addEl('model-tag', esc((m.model || '').replace(/^claude-/, '') + (m.effort ? ' · effort ' + m.effort : '')));
  } else if (m.kind === 'thinking') {
    curMsg?.classList.remove('typing'); curMsg = null;
    S.thinkEl = addEl('think live', '💭 ' + _t("생각 중"));
  } else if (m.kind === 'thinking_end') {
    if (S.thinkEl) { S.thinkEl.classList.remove('live'); S.thinkEl.textContent = '💭 ' + _t("{n}초 생각함", { n: Math.max(1, Math.round(m.ms / 1000)) }); S.thinkEl = null; }
  } else if (m.kind === 'text_start') {
    curText = ''; curMsg = addEl('msg assistant typing', '');
  } else if (m.kind === 'delta') {
    if (!curMsg) curMsg = addEl('msg assistant typing', '');
    curText += m.text; curMsg.innerHTML = md(curText); scrollChat();
  } else if (m.kind === 'tool') {
    curMsg?.classList.remove('typing'); curMsg = null;
    const i = m.input || {};
    const file = i.file_path ? i.file_path.replace(S.proj + '/', '') : (i.pattern || i.query || i.url || '');
    const label = { Edit: '✎ ' + _t("수정"), Write: '✎ ' + _t("작성"), Read: '👁 ' + _t("읽기"), Glob: '⌕ ' + _t("찾기"), Grep: '⌕ ' + _t("검색"), WebSearch: '🌐 ' + _t("웹 검색"), WebFetch: '🌐 ' + _t("가져오기") }[m.name] || m.name;
    let body = '';
    if (m.name === 'Edit') body = lineDiff(i.old_string, i.new_string);
    else if (m.name === 'Write') body = (i.content || '').split('\n').slice(0, 80).map(l => `<div class="a">+ ${esc(l)}</div>`).join('');
    else if (m.name === 'Bash') body = `<div class="cmd">$ ${esc(i.command || '')}</div>`;
    else if (m.name !== 'Read') { // other tools (search, agents, …): show their inputs
      const rest = Object.entries(i).filter(([k, v]) => k !== 'file_path' && v !== '' && v != null);
      if (rest.length) body = `<div class="cmd">${esc(rest.map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`).join('\n'))}</div>`;
    }
    const rf = i.file_path && resolveFile(file);
    const find = m.name === 'Edit' ? (i.new_string || '').split('\n').find(l => l.trim()) : '';
    const fileHtml = m.name === 'Bash' ? esc(i.description || (i.command || '').split('\n')[0].slice(0, 80))
      : rf ? `<a class="loc" data-f="${esc(rf)}"${find ? ` data-find="${esc(find.trim().slice(0, 200))}"` : ''}${i.offset ? ` data-l="${+i.offset}"` : ''} title="${_t("에디터에서 열기")}">${esc(file)}</a>` : esc(file);
    const d = addEl('tool', `<details><summary>${label} <b>${fileHtml}</b></summary><div class="body">${body}</div></details>`);
    if (m.name === 'Edit' || m.name === 'Write') d.querySelector('details').open = true;
    if (m.id) S.toolEls.set(m.id, d);
  } else if (m.kind === 'tool_out') {
    const d = S.toolEls.get(m.id); if (!d || !m.text?.trim()) return;
    if (m.isError) d.classList.add('failed');
    d.querySelector('.body').insertAdjacentHTML('beforeend', `<div class="out${m.isError ? ' err' : ''}">${esc(m.text.replace(/\n+$/, ''))}</div>`);
  } else if (m.kind === 'result') {
    curMsg?.classList.remove('typing');
    if (m.isError && m.text) addEl('err-msg', esc(m.text));
    if (!replay) $('#chatStatus').textContent = m.ms ? `${(m.ms / 1000).toFixed(0)}s` : '';
  } else if (m.kind === 'done') {
    if (!replay) setChatBusy(false);
    $('#messages').querySelectorAll('.think.live').forEach(t => { t.classList.remove('live'); t.textContent = '💭 ' + _t("생각 중단됨"); }); S.thinkEl = null;
    curMsg?.classList.remove('typing'); curMsg = null;
    if (m.code && m.err) addEl('err-msg', esc(m.err));
    if (m.stopped) addEl('stop-note', m.stopped === 'interrupt' ? '⏭ ' + _t('중단하고 다음 메시지를 바로 보냄') : '⏹ ' + _t('중지됨'));
    if (m.changed?.length) {
      $('#messages').querySelectorAll('.done-row button').forEach(b => b.remove()); // only the latest turn has a snapshot
      const row = addEl('done-row', `<span>${_t("변경: ")}${m.changed.map(esc).join(', ')}</span>${undoable ? `<button class="small ghost">↶ ${_t("이번 변경 되돌리기")}</button>` : ''}`);
      const id = S.convId;
      row.querySelector('button')?.addEventListener('click', ev => undoSession(id, ev.target));
      if (S.sessions.get(id)?.edits.length) row.insertAdjacentHTML('beforeend', `<button class="small ghost" data-diff="${esc(id)}">${_t("전후 비교")}</button>`);
      row.querySelector('[data-diff]')?.addEventListener('click', () => showDiff(id));
      if (!replay) loadTree();
    }
  } else if (m.kind === 'error') toast(m.text);
}
function setChatBusy(b) {
  $('#stopBtn').classList.toggle('hidden', !b); $('#sendNowBtn').classList.toggle('hidden', !b);
  $('#sendBtn').textContent = b ? _t('대기열에 추가 ↵') : _t('보내기 ↵');
  $('#sendBtn').title = b ? _t('지금 작업이 끝나면 이어서 보냅니다') : '';
  renderQueue();
  const n = [...S.sessions.values()].filter(x => x.running).length;
  $('#claudeBtn').textContent = n ? `✦ Claude … ${n > 1 ? n : ''}`.trim() : '✦ Claude';
  if (b) $('#chatStatus').textContent = _t("작업 중…");
  else if ($('#chatStatus').textContent === _t("작업 중…")) $('#chatStatus').textContent = '';
}

// ------------------------------------------------------------------ sessions: several Claude chats at once
// The server streams a "sessions" list (live sessions with their colour, activity and exact edit log). We show them
// in a list at the top of the chat pane, paint each session's edits into the editor in its colour, and offer an
// instant before/after view built from the edit log (no compile, no extra Claude call).
const SESS_PALETTE = ['#e8590c', '#1c7ed6', '#2f9e44', '#ae3ec9', '#f08c00', '#0c8599', '#d6336c', '#5f3dc4'];
const sessColor = i => SESS_PALETTE[((i ?? 0) % SESS_PALETTE.length + SESS_PALETTE.length) % SESS_PALETTE.length];
const anyRunning = () => [...S.sessions.values()].some(x => x.running);
// messages typed while the session is busy wait in a server-side queue (shown above the input); "send now" interrupts
function renderQueue() {
  const x = S.convId && S.sessions.get(S.convId), el = $('#chatQueue');
  const qs = x?.queue || [];
  el.classList.toggle('hidden', !qs.length);
  el.innerHTML = qs.length ? `<div class="cq-head">${x.paused ? _t('대기 중인 메시지 · 중지해서 멈춰 있음') : _t('대기 중인 메시지 · 지금 작업이 끝나면 차례로 보냄')}</div>` + qs.map((m, i) =>
    `<div class="cq-row" data-q="${esc(m.id)}"><span class="cq-n">${i + 1}</span><span class="cq-t" title="${esc(m.prompt)}">${esc(m.prompt)}${m.images ? ` 🖼×${m.images}` : ''}</span>
      <button class="claude small" data-qa="now" title="${x.running ? _t('지금 작업을 중단하고 이 메시지를 바로 보냅니다') : _t('바로 보냅니다')}">${_t('지금 보내기')}</button><button class="icon" data-qa="remove" title="${_t('대기열에서 빼기')}">✕</button></div>`).join('') : '';
}
$('#chatQueue').addEventListener('click', e => {
  const b = e.target.closest('[data-qa]'); if (!b) return;
  const qid = b.closest('[data-q]').dataset.q;
  if (b.dataset.qa === 'remove') { const m = S.sessions.get(S.convId)?.queue.find(m => m.id === qid); if (m && !$('#chatInput').value.trim()) $('#chatInput').value = m.prompt; }
  api('POST', '/api/claude/queue', { p: S.proj, id: S.convId, qid, action: b.dataset.qa }).catch(err => toast(err.message));
});
const viewedRunning = () => !!(S.convId && S.sessions.get(S.convId)?.running);
const sessLetter = i => 'ABCDEFGH'[((i ?? 0) % 8 + 8) % 8];
const shortTitle = (t, n = 16) => { t = (t || _t("대화")).replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t; };
function onSessions(list) {
  clearTimeout(CD.rt); CD.rt = setTimeout(loadClaudeDocs, 1500);   // Claude may have written its memory / instructions
  const prev = S.sessions;
  S.sessions = new Map(list.map(x => [x.id, x]));
  if (S.convId === undefined) { // first load: reopen the last viewed session (or the most recent live one)
    const last = LS.get('conv.' + S.proj, null);
    const pick = last && (S.sessions.has(last) || last) || list.slice().sort((a, b) => (b.updated || '').localeCompare(a.updated || ''))[0]?.id;
    S.convId = null;
    if (pick) openSession(pick, true); else renderConv(null);
  }
  // a session we are viewing finished/started elsewhere → keep the busy state in sync
  setChatBusy(viewedRunning());
  for (const [id, x] of S.sessions) if (prev.get(id)?.running && !x.running && id !== S.convId) toast(_t("✓ \"{t}\" 세션 완료", { t: shortTitle(x.title, 24) }), 2500);
  renderSessions(); paintSessions();
  if (S.diffId && S.sessions.has(S.diffId)) showDiff(S.diffId, true);
}
async function openSession(id, quiet) {
  if (!id) return renderConv(null, true);
  try { const { conv } = await api('GET', '/api/claude/chat?' + q({ id })); renderConv(conv); setChatBusy(!!conv.running || viewedRunning()); showChat(); }
  catch (e) { if (!quiet) toast(e.message); renderConv(null); }
}
function activityText(x) {
  const a = x.activity;
  if (x.running) {
    if (!a || a.kind === 'start') return _t("시작하는 중…");
    if (a.kind === 'thinking') return '💭 ' + _t("생각 중");
    if (a.kind === 'writing') return '✍ ' + _t("답변 쓰는 중");
    if (a.kind === 'read') return `👁 <a class="loc" data-f="${esc(a.file)}" data-l="${a.line}">${esc(a.file)}:${a.line}</a> ${_t("읽는 중")}`;
    if (a.kind === 'edit') { const e = x.edits.find(e => e.i === a.i); return `✎ <a class="loc" data-sess-edit="${esc(x.id)}:${a.i}">${esc(a.file)}${e ? ':' + (editLine(e) || '') : ''}</a> ${_t("수정 중")}`.replace(/:<\/a>/, '</a>'); }
    if (a.kind === 'tool') return `⚙ ${esc(a.name)} ${esc(a.detail || '')}`;
    return _t("작업 중…");
  }
  const files = [...new Set(x.edits.map(e => e.file))];
  if (x.edits.length) return `✓ ${files.map(f => `<a class="loc" data-sess-edit="${esc(x.id)}:${x.edits.filter(e => e.file === f).pop().i}">${esc(f.split('/').pop())}</a>`).join(', ')} · ${_t("{n}곳 수정", { n: x.edits.length })}`;
  if (x.changed?.length) return `✓ ${x.changed.map(esc).join(', ')} ` + _t("변경");
  return '✓ ' + _t("대기 중");
}
// 1-based line of an edit in the open document (only for the current file)
function editLine(e) {
  if (e.file !== S.cur) return null;
  const r = locateEdit(e); return r ? view.state.doc.lineAt(r.from).number : null;
}
// inline title editor (session bar / history list); Enter saves, Esc cancels
function editTitle(titleEl, id, done) {
  if (titleEl.querySelector('input')) return;
  const cur = (S.sessions.get(id)?.title) ?? titleEl.textContent.trim();
  const inp = document.createElement('input');
  inp.className = 'title-edit'; inp.value = cur; inp.maxLength = 80;
  S.renaming = id;
  titleEl.replaceChildren(inp); inp.focus(); inp.select();
  let fin = false;
  const finish = async save => {
    if (fin) return; fin = true; S.renaming = null;
    const t = inp.value.replace(/\s+/g, ' ').trim();
    if (save && t && t !== cur) {
      try { await api('POST', '/api/claude/rename', { p: S.proj, id, title: t }); const x = S.sessions.get(id); if (x) x.title = t; }
      catch (e) { toast(e.message); }
    }
    renderSessions(); done?.();
  };
  inp.addEventListener('keydown', e => { e.stopPropagation(); if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); finish(true); } else if (e.key === 'Escape') { e.preventDefault(); finish(false); } });
  inp.addEventListener('blur', () => finish(true));
  ['click', 'mousedown', 'dblclick'].forEach(t => inp.addEventListener(t, e => e.stopPropagation()));
}
// keep the "N min ago" labels fresh
setInterval(() => { if (S.sessions?.size && !document.hidden) renderSessions(); }, 30000);
function renderSessions() {
  const el = $('#sessBar'); if (!el) return;
  if (S.renaming && el.querySelector('.title-edit')) return;
  const list = [...S.sessions.values()].sort((a, b) => (a.color ?? 0) - (b.color ?? 0));
  el.classList.toggle('hidden', !list.length);
  el.innerHTML = list.map(x => `<div class="sess-row ${x.id === S.convId ? 'on' : ''} ${x.running ? 'run' : ''}" data-id="${esc(x.id)}" style="--sc:${sessColor(x.color)}">
    <span class="sess-dot">${sessLetter(x.color)}</span>
    <div class="sess-main"><div class="sess-top"><div class="sess-title" title="${_t("더블클릭해서 이름 바꾸기")}">${esc(x.title || _t("(제목 없음)"))}</div>${x.replied && !x.running ? `<span class="sess-when" title="${_t("마지막 응답")}: ${esc(new Date(x.replied).toLocaleString(LOCALE()))}">${relTime(x.replied)}</span>` : ''}</div><div class="sess-act">${activityText(x)}</div></div>
    <div class="sess-btns"><button class="icon sess-ren" data-act="rename" title="${_t("이름 바꾸기")}">✎</button>${x.edits.length ? `<button class="ghost small" data-act="diff" title="${_t("이 세션이 바꾼 부분 전후 비교 (컴파일 없이)")}">${_t("전후")}</button>` : ''}${!x.running && (x.edits.length || x.changed?.length) ? `<button class="icon" data-act="undo" title="${_t("이 세션의 마지막 변경 되돌리기 (다른 세션 변경은 유지)")}">↶</button>` : ''}${x.running ? `<button class="icon" data-act="stop" title="${_t("중지")}">■</button>` : `<button class="icon" data-act="close" title="${_t("목록에서 닫기 (기록은 남음)")}">✕</button>`}</div>
  </div>`).join('') + (list.length ? `<button class="sess-new ghost small" title="${_t("다른 세션을 동시에 시작")}">＋ ${_t("새 세션")}</button>` : '');
  el.querySelectorAll('.sess-row').forEach(row => row.onclick = e => {
    const id = row.dataset.id, b = e.target.closest('[data-act]');
    const a = e.target.closest('a.loc'); if (a) { e.preventDefault(); return a.dataset.sessEdit ? jumpToEdit(...a.dataset.sessEdit.split(':')) : gotoLoc(a); }
    if (!b) return id !== S.convId && openSession(id);
    e.stopPropagation();
    if (b.dataset.act === 'rename') editTitle(row.querySelector('.sess-title'), id);
    else if (b.dataset.act === 'diff') showDiff(id);
    else if (b.dataset.act === 'undo') undoSession(id);
    else if (b.dataset.act === 'stop') api('POST', '/api/claude/stop', { p: S.proj, id });
    else if (b.dataset.act === 'close') api('POST', '/api/claude/dismiss', { p: S.proj, id }).then(() => { if (S.convId === id) renderConv(null, true); }).catch(err => toast(err.message));
  });
  el.querySelectorAll('.sess-title').forEach(t => t.ondblclick = e => { e.stopPropagation(); editTitle(t, t.closest('.sess-row').dataset.id); });
  el.querySelector('.sess-new')?.addEventListener('click', () => $('#newChatBtn').click());
  const cur = S.sessions.get(S.convId);
  $('#chat').style.setProperty('--cur-sc', cur ? sessColor(cur.color) : 'transparent');
}
async function undoSession(id, btn) {
  try {
    const r = await api('POST', '/api/claude/undo', { p: S.proj, id });
    const msg = r.restored.length ? _t("되돌림: ") + r.restored.join(', ') : _t("되돌릴 변경이 없습니다");
    toast(r.failed.length ? `${msg}\n(${_t("이미 다시 바뀐 부분은 건너뜀: ")}${r.failed.join(', ')})` : msg, 4000);
    if (btn) { btn.disabled = true; btn.textContent = r.restored.length ? _t("되돌림 ({n})", { n: r.restored.length }) : _t("되돌릴 변경 없음"); }
  } catch (e) { toast(e.message); }
}

// ---- locate an edit in the current document; mark only the part that actually changed
function locateEdit(e) {
  if (e.tool !== 'Edit' || !e.new || e.new.trim().length < 2) return null;
  const doc = view.state.doc.toString(), idx = doc.indexOf(e.new);
  if (idx < 0) return null;
  const d = editRuns(e.old, e.new);
  const runs = d.runs.map(([f, t]) => [idx + f, idx + t]), dels = d.dels.map(p => idx + p);
  const cFrom = runs.length ? runs[0][0] : (dels[0] ?? idx), cTo = runs.length ? runs[runs.length - 1][1] : cFrom;
  return { from: idx, to: idx + e.new.length, cFrom, cTo, runs, dels };
}
// word-level changes of an edit, as offsets into `b`: inserted/replaced runs (whole words, no edge spaces)
// and points where text was only deleted. Character-level prefix/suffix used to cut words in half (good→great marked "reat").
const editRunsCache = new Map();
function editRuns(a = '', b = '') {
  const key = a.length + ':' + b.length + ':' + a.slice(0, 40) + '\0' + b.slice(0, 40) + '\0' + a.slice(-40) + '\0' + b.slice(-40);
  const hit = editRunsCache.get(key); if (hit && hit.a === a && hit.b === b) return hit.r;
  const tok = t => t.match(/\s+|[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]/gu) || [];
  const A = tok(a), B = tok(b);
  let p = 0; while (p < A.length && p < B.length && A[p] === B[p]) p++;
  let q = 0; while (q < A.length - p && q < B.length - p && A[A.length - 1 - q] === B[B.length - 1 - q]) q++;
  const a2 = A.slice(p, A.length - q), b2 = B.slice(p, B.length - q), n = a2.length, m = b2.length;
  const ops = [];   // '=' / '+' carry the token (positions in b), '-' only matter as deletion points
  if (n * m > 2e6) { if (n) ops.push(['-']); b2.forEach(t => ops.push(['+', t])); }
  else {
    const W = m + 1, dp = new Uint32Array((n + 1) * W);
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i * W + j] = a2[i] === b2[j] ? dp[(i + 1) * W + j + 1] + 1 : Math.max(dp[(i + 1) * W + j], dp[i * W + j + 1]);
    let i = 0, j = 0;
    while (i < n && j < m) {
      if (a2[i] === b2[j]) { ops.push(['=', b2[j]]); i++; j++; }
      else if (dp[(i + 1) * W + j] >= dp[i * W + j + 1]) { ops.push(['-']); i++; }
      else ops.push(['+', b2[j++]]);
    }
    while (i++ < n) ops.push(['-']); while (j < m) ops.push(['+', b2[j++]]);
  }
  let pos = B.slice(0, p).join('').length;
  const runs = [], dels = []; let run = null, gap = null, delAt = null;
  const close = () => { if (run) runs.push(run); run = null; gap = null; };
  for (const [o, t] of ops) {
    if (o === '-') { if (!run) delAt = pos; continue; }
    if (o === '+') {
      if (/^\s+$/.test(t) && !run) { pos += t.length; continue; }
      if (run && gap != null) run[1] = gap;   // bridge a whitespace-only '=' gap between changed words
      if (!run) run = [pos, pos]; run[1] = pos + t.length; gap = null; delAt = null;
    } else {
      if (run && /^\s+$/.test(t) && gap == null) gap = pos + t.length; else close();
      if (delAt != null) { dels.push(delAt); delAt = null; }
    }
    pos += t.length;
  }
  close(); if (delAt != null) dels.push(delAt);
  for (const r of runs) { const s = b.slice(r[0], r[1]); r[1] = r[0] + s.trimEnd().length; r[0] += s.length - s.trimStart().length; }
  const r = { runs: runs.filter(([f, t]) => t > f), dels };
  if (editRunsCache.size > 500) editRunsCache.clear();
  editRunsCache.set(key, { a, b, r });
  return r;
}
class SessCursor extends WidgetType {
  constructor(id, color, label, live, reading) { super(); Object.assign(this, { id, color, label, live, reading }); }
  eq(o) { return o.id === this.id && o.label === this.label && o.live === this.live && o.color === this.color && o.reading === this.reading; }
  toDOM() {
    const w = document.createElement('span');
    w.className = 'cm-sess-cursor' + (this.live ? ' live' : '') + (this.reading ? ' reading' : '');
    w.style.setProperty('--sc', this.color); w.dataset.sessCursor = this.id; w.title = _t("클릭하면 이 세션을 엽니다");
    const l = document.createElement('span'); l.className = 'cm-sess-label'; l.textContent = this.label; w.append(l);
    return w;
  }
  ignoreEvent() { return false; }
}
class SessDel extends WidgetType {
  constructor(id, i, color) { super(); Object.assign(this, { id, i, color }); }
  eq(o) { return o.id === this.id && o.i === this.i; }
  toDOM() { const w = document.createElement('span'); w.className = 'cm-sess-del'; w.style.setProperty('--sc', this.color); w.dataset.sess = this.id; w.dataset.edit = this.i; w.textContent = '⌫'; w.title = _t("여기서 삭제됨 — 클릭해서 보기"); return w; }
  ignoreEvent() { return false; }
}
function paintSessions() {
  if (!S.cur) return;
  const ranges = [], doc = view.state.doc;
  for (const x of S.sessions.values()) {
    const color = sessColor(x.color); let cur = null;
    for (const e of x.edits) {
      if (e.file !== S.cur) continue;
      const r = locateEdit(e); if (!r) continue;
      const attrs = { class: 'cm-sess', attributes: { style: `--sc:${color}`, 'data-sess': x.id, 'data-edit': String(e.i) } };
      for (const [f, t] of r.runs) ranges.push(Decoration.mark(attrs).range(f, t));
      for (const p of r.dels) ranges.push(Decoration.widget({ widget: new SessDel(x.id, e.i, color), side: 1 }).range(p));
      if (!r.runs.length && !r.dels.length) ranges.push(Decoration.widget({ widget: new SessDel(x.id, e.i, color), side: 1 }).range(r.cFrom));
      if (r.to > r.from && (r.cFrom > r.from || r.cTo < r.to)) ranges.push(Decoration.mark({ class: 'cm-sess-ctx', attributes: { style: `--sc:${color}` } }).range(r.from, r.to));
      cur = { pos: Math.max(r.cTo, r.cFrom) };
    }
    const a = x.activity;
    if (x.running && a?.kind === 'read' && a.file === S.cur) cur = { pos: doc.line(Math.min(Math.max(1, a.line), doc.lines)).from, reading: true };
    if (cur) ranges.push(Decoration.widget({ widget: new SessCursor(x.id, color, `${sessLetter(x.color)} · ${shortTitle(x.title, 12)}` + (x.running ? (cur.reading ? ' 👁' : ' ✎') : ''), x.running, cur.reading), side: 2 }).range(cur.pos));
  }
  view.dispatch({ effects: sessDecoEffect.of(Decoration.set(ranges, true)) });
}
// click: label/cursor → open that session; changed text → small before/after card
view.dom.addEventListener('mousedown', e => {
  const c = e.target.closest('[data-sess-cursor]');
  if (c) { e.preventDefault(); e.stopPropagation(); openSession(c.dataset.sessCursor); return; }
}, true);
view.dom.addEventListener('click', e => {
  const m = e.target.closest('[data-sess][data-edit]'); if (!m) return hideSessCard();
  if (!view.state.selection.main.empty) return;
  showSessCard(m.dataset.sess, +m.dataset.edit, e.clientX, e.clientY);
});
function hideSessCard() { $('#sessCard').classList.add('hidden'); }
function showSessCard(id, i, x, y) {
  const s = S.sessions.get(id), e = s?.edits.find(e => e.i === i); if (!e) return;
  const d = wordDiff2(e.old, e.new, 160);
  const card = $('#sessCard');
  card.style.setProperty('--sc', sessColor(s.color));
  card.innerHTML = `<div class="sc-head"><span class="sess-dot">${sessLetter(s.color)}</span><b>${esc(shortTitle(s.title, 30))}</b><span class="spacer"></span><span class="muted small">${s.running ? _t("작업 중") : _t("수정함")}</span></div>
    <div class="dv-pair"><div class="dv-b"><span class="dv-tag">${_t("전")}</span>${d.before || `<i class="muted">${_t("(없음)")}</i>`}</div><div class="dv-a"><span class="dv-tag">${_t("후")}</span>${d.after || `<i class="muted">${_t("(삭제됨)")}</i>`}</div></div>
    <div class="sc-actions"><button class="claude small" data-a="open">${_t("세션 열기")}</button><button class="ghost small" data-a="diff">${_t("전후 전체")}</button><span class="spacer"></span><button class="ghost small" data-a="revert" title="${_t("이 부분만 원래대로")}">↶ ${_t("이 부분 되돌리기")}</button></div>`;
  placeFloating(card, x - 40, y + 14);
  card.onclick = ev => {
    const a = ev.target.closest('[data-a]')?.dataset.a; if (!a) return;
    hideSessCard();
    if (a === 'open') openSession(id);
    else if (a === 'diff') showDiff(id, false, i);
    else if (a === 'revert') revertEdit(e);
  };
}
document.addEventListener('mousedown', e => { if (!e.target.closest('#sessCard, .cm-sess, .cm-sess-del')) hideSessCard(); }, true);
async function revertEdit(e) {
  if (e.file !== S.cur) await openFile(e.file);
  const r = locateEdit(e) || (() => { const idx = view.state.doc.toString().indexOf(e.new); return idx >= 0 && e.new ? { from: idx, to: idx + e.new.length } : null; })();
  if (!r) { toast(_t("이 부분은 이미 다시 바뀌어서 되돌릴 수 없습니다")); return; }
  view.dispatch({ changes: { from: r.from, to: r.to, insert: e.old }, selection: { anchor: r.from + e.old.length } });
  paintSessions();
}
async function jumpToEdit(id, i) {
  const s = S.sessions.get(id), e = s?.edits.find(e => e.i === +i); if (!e) return;
  if (S.cur !== e.file) await openFile(e.file);
  const r = locateEdit(e);
  if (r) { view.dispatch({ selection: { anchor: r.cFrom, head: Math.max(r.cFrom, r.cTo) }, effects: EditorView.scrollIntoView(r.cFrom, { y: 'center' }) }); view.focus(); if (P.doc && /\.tex$/.test(e.file)) syncForward({ quiet: true }); }
}

// ---- word-level diff (LCS over word/punctuation tokens), collapsing long unchanged context
function wordDiff2(a = '', b = '', ctx = 240) {
  const tok = t => t.match(/\s+|[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]/gu) || [];
  const A = tok(a), B = tok(b);
  let p = 0; while (p < A.length && p < B.length && A[p] === B[p]) p++;
  let q = 0; while (q < A.length - p && q < B.length - p && A[A.length - 1 - q] === B[B.length - 1 - q]) q++;
  const a2 = A.slice(p, A.length - q), b2 = B.slice(p, B.length - q), ops = [];
  const n = a2.length, m = b2.length;
  if (n * m > 3e6) { a2.forEach(t => ops.push(['-', t])); b2.forEach(t => ops.push(['+', t])); }
  else {
    const W = m + 1, dp = new Uint32Array((n + 1) * W);
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i * W + j] = a2[i] === b2[j] ? dp[(i + 1) * W + j + 1] + 1 : Math.max(dp[(i + 1) * W + j], dp[i * W + j + 1]);
    let i = 0, j = 0;
    while (i < n && j < m) {
      if (a2[i] === b2[j]) { ops.push(['=', a2[i]]); i++; j++; }
      else if (dp[(i + 1) * W + j] >= dp[i * W + j + 1]) ops.push(['-', a2[i++]]);
      else ops.push(['+', b2[j++]]);
    }
    while (i < n) ops.push(['-', a2[i++]]); while (j < m) ops.push(['+', b2[j++]]);
  }
  const pre = A.slice(0, p).join(''), suf = A.slice(A.length - q).join('');
  const preH = esc(pre.length > ctx ? '…' + pre.slice(-ctx) : pre), sufH = esc(suf.length > ctx ? suf.slice(0, ctx) + '…' : suf);
  const side = keep => ops.filter(([o]) => o === '=' || o === keep).map(([o, t]) => o === '=' ? esc(t) : `<${keep === '-' ? 'del' : 'ins'}>${esc(t)}</${keep === '-' ? 'del' : 'ins'}>`).join('').replace(/<\/(del|ins)><\1>/g, '');
  const changed = ops.some(([o]) => o !== '=');
  return { before: changed || a ? preH + side('-') + sufH : '', after: changed || b ? preH + side('+') + sufH : '' };
}

// ---- before/after panel for one session (over the editor column)
async function showDiff(id, refresh, focusI) {
  const s = S.sessions.get(id); if (!s) return;
  if (refresh && $('#diffPane').classList.contains('hidden')) return;
  S.diffId = id;
  const pane = $('#diffPane');
  pane.style.setProperty('--sc', sessColor(s.color));
  const texts = {};
  for (const f of new Set(s.edits.map(e => e.file))) {
    if (f === S.cur) texts[f] = view.state.doc.toString();
    else try { texts[f] = await api('GET', '/api/file?' + q({ f })); } catch { texts[f] = null; }
  }
  const lineOf = e => { const t = texts[e.file]; if (t == null || !e.new) return null; const i = t.indexOf(e.new); return i < 0 ? null : t.slice(0, i).split('\n').length; };
  const files = [...new Set(s.edits.map(e => e.file))];
  pane.innerHTML = `<div class="dp-head"><span class="sess-dot">${sessLetter(s.color)}</span><b class="dp-title" title="${esc(s.title || '')}">${esc(s.title || _t("세션"))}</b><span class="muted small dp-meta">${s.running ? _t("작업 중 · 실시간 갱신") : _t("{n}곳 수정", { n: s.edits.length })}</span><span class="spacer"></span><button class="ghost small" data-a="open">${_t("세션 열기")}</button>${!s.running && s.edits.length ? `<button class="ghost small" data-a="undo">↶ ${_t("전부 되돌리기")}</button>` : ''}<button class="icon" data-a="close" title="${_t("닫기 (Esc)")}">✕</button></div>
    <div class="dp-body">${s.edits.length ? files.map(f => `<div class="dp-file">${esc(f)}</div>` + s.edits.filter(e => e.file === f).map(e => {
      const ln = lineOf(e), d = e.tool === 'Write' ? null : wordDiff2(e.old, e.new);
      return `<div class="dp-hunk ${focusI === e.i ? 'focus' : ''}" data-i="${e.i}">
        <div class="dp-hh"><a class="loc" data-sess-edit="${esc(id)}:${e.i}">${esc(f.split('/').pop())}${ln ? ':' + ln : ''}</a>${ln == null && e.tool === 'Edit' ? `<span class="muted small"> · ${_t("현재 파일에서 찾을 수 없음(이후 다시 바뀜)")}</span>` : ''}<span class="spacer"></span>${ln != null ? `<button class="ghost small" data-rev="${e.i}">↶ ${_t("되돌리기")}</button>` : ''}</div>
        ${d ? `<div class="dv-pair"><div class="dv-b"><span class="dv-tag">${_t("전")}</span>${d.before || `<i class="muted">${_t("(없음)")}</i>`}</div><div class="dv-a"><span class="dv-tag">${_t("후")}</span>${d.after || `<i class="muted">${_t("(삭제됨)")}</i>`}</div></div>`
          : `<div class="dp-write">${e.old == null ? `<i class="muted">${_t("새 파일")}</i>` : ''}<div class="tool"><div class="body">${lineDiff(e.old || '', e.new)}</div></div></div>`}
      </div>`;
    }).join('')).join('') : `<div class="muted" style="padding:16px">${_t("아직 수정한 부분이 없습니다.")}</div>`}</div>`;
  pane.classList.remove('hidden');
  pane.onclick = ev => {
    const a = ev.target.closest('[data-a]')?.dataset.a, rev = ev.target.closest('[data-rev]'), loc = ev.target.closest('a.loc');
    if (loc) { ev.preventDefault(); jumpToEdit(...loc.dataset.sessEdit.split(':')); }
    else if (rev) { const e = s.edits.find(e => e.i === +rev.dataset.rev); if (e) revertEdit(e).then(() => showDiff(id, true)); }
    else if (a === 'close') closeDiff();
    else if (a === 'open') openSession(id);
    else if (a === 'undo') undoSession(id).then(() => closeDiff());
  };
  if (focusI != null) pane.querySelector('.dp-hunk.focus')?.scrollIntoView({ block: 'center' });
}
function closeDiff() { $('#diffPane')?.classList.add('hidden'); S.diffId = null; }
addEventListener('keydown', e => { if (e.key === 'Escape' && !$('#diffPane').classList.contains('hidden') && !e.target.closest?.('#annoPop, #inline')) closeDiff(); });


// ------------------------------------------------------------------ the exact prompt a turn sent
let SYS_CACHE = null;
async function showPrompt(m) {
  const el = $('#promptView');
  SYS_CACHE = await api('GET', '/api/claude/system?' + q()).then(r => r.system).catch(() => _t("(불러오지 못함)"));
  const args = (m.sent.args || []).map(a => /\s/.test(a) ? JSON.stringify(a) : a).join(' ');
  el.innerHTML = `<div class="pv-box"><div class="dp-head"><b>${_t("보낸 프롬프트")}</b><span class="muted small">${m.t ? esc(new Date(m.t).toLocaleString(LOCALE())) : ''}</span><span class="spacer"></span><button class="ghost small" data-copy>${_t("복사")}</button><button class="icon" data-x title="${_t("닫기 (Esc)")}">✕</button></div>
    <div class="pv-body">
      <div class="pv-sec"><div class="pv-h">${_t("명령")}</div><pre>claude ${esc(args)}</pre></div>
      <div class="pv-sec"><div class="pv-h">${_t("사용자 메시지 (편집기 맥락 포함)")}${m.sent.images ? ' · ' + _t("이미지 {n}장", { n: m.sent.images }) : ''}</div><pre>${esc(m.sent.text)}</pre></div>
      <div class="pv-sec"><div class="pv-h">${_t("추가 시스템 프롬프트 (--append-system-prompt, 지금 기준)")}</div><pre>${esc(SYS_CACHE)}</pre></div>
      <div class="muted small">${_t("이 위에 Claude Code 기본 시스템 프롬프트와 프로젝트의 CLAUDE.md가 함께 들어갑니다.")}${(m.sent.args || []).includes('--resume') ? ' ' + _t("--resume이라 이전 대화 내용도 이어집니다.") : ''}</div>
    </div></div>`;
  el.classList.remove('hidden');
  el.onclick = e => {
    if (e.target === el || e.target.closest('[data-x]')) el.classList.add('hidden');
    else if (e.target.closest('[data-copy]')) navigator.clipboard.writeText(`claude ${args}\n\n--- user ---\n${m.sent.text}\n\n--- appended system prompt ---\n${SYS_CACHE}`).then(() => toast(_t("복사됨"), 1200));
  };
}
addEventListener('keydown', e => { if (e.key === 'Escape' && !$('#promptView').classList.contains('hidden')) $('#promptView').classList.add('hidden'); });

// ------------------------------------------------------------------ version history (shadow git, server: /api/versions)
const V = { list: [], sel: null, mode: 'own' };   // mode: 'own' = what this version changed, 'now' = this version → latest
const VER_ICON = { claude: '✦', manual: '✎', commit: '⬆', undo: '↶', 'pre-undo': '·', restore: '⟲', 'pre-restore': '·', open: '●' };
async function openVersions() {
  const el = $('#verPane'); el.classList.remove('hidden');
  el.innerHTML = `<div class="muted" style="padding:16px">${_t("불러오는 중…")}</div>`;
  try { V.list = (await api('GET', '/api/versions?' + q({ snap: 1 }))).versions; } catch (e) { el.innerHTML = `<div style="padding:16px">${esc(e.message)}</div>`; return; }
  if (!V.list.some(v => v.h === V.sel)) V.sel = V.list[0]?.h || null;
  renderVersions();
}
function verTime(t) { const d = new Date(t); return d.toLocaleString(LOCALE(), { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }); }
function renderVersions() {
  const el = $('#verPane');
  const items = V.list.map(v => {
    const k = v.meta?.kind || '', color = k === 'claude' && S.sessions.get(v.meta.conv) ? sessColor(S.sessions.get(v.meta.conv).color) : '';
    const files = v.files.filter(f => f.f !== '.latexstudio-notes.json').map(f => f.f.split('/').pop());
    const memo = v.files.some(f => f.f === '.latexstudio-notes.json');
    return `<div class="ver-row ${v.h === V.sel ? 'on' : ''} k-${esc(k)}" data-h="${v.h}"${color ? ` style="--sc:${color}"` : ''}>
      <span class="ver-ic">${VER_ICON[k] || '•'}</span>
      <div class="ver-main"><div class="ver-label">${esc(v.label)}</div>
      <div class="ver-meta">${verTime(v.t)} · ${relTime(new Date(v.t).toISOString())}${files.length ? ' · ' + esc(files.slice(0, 3).join(', ')) + (files.length > 3 ? ' ' + _t("외 {n}", { n: files.length - 3 }) : '') : ''}${memo ? ' · ' + _t("메모") : ''}</div>
      ${v.meta?.prompt ? `<div class="ver-prompt">“${esc(v.meta.prompt.slice(0, 120))}”</div>` : ''}</div></div>`;
  }).join('');
  el.innerHTML = `<div class="dp-head"><b>🕘 ${_t("버전 기록")}</b><span class="muted small dp-meta">${_t("Claude 작업 전후·직접 수정(1.5분 쉬면)·Commit 때 자동 저장 · git/Overleaf와 별개")}</span><span class="spacer"></span><button class="icon" data-a="close" title="${_t("닫기 (Esc)")}">✕</button></div>
    <div class="ver-wrap"><div class="ver-list">${items || `<div class="muted" style="padding:12px">${_t("아직 저장된 버전이 없습니다.")}</div>`}</div><div class="ver-diff"></div></div>`;
  el.onclick = ev => {
    const a = ev.target.closest('[data-a]')?.dataset.a, row = ev.target.closest('.ver-row');
    if (a === 'close') return closeVersions();
    if (row) { V.sel = row.dataset.h; el.querySelectorAll('.ver-row').forEach(r => r.classList.toggle('on', r === row)); showVersionDiff(); }
  };
  showVersionDiff();
}
function closeVersions() { $('#verPane').classList.add('hidden'); }
addEventListener('keydown', e => { if (e.key === 'Escape' && !$('#verPane').classList.contains('hidden') && $('#promptView').classList.contains('hidden')) closeVersions(); });
$('#verBtn').onclick = () => $('#verPane').classList.contains('hidden') ? openVersions() : closeVersions();

// line hunks between two texts (LCS on the changed middle), each rendered as a word-level before/after pair
function lineHunks(a = '', b = '') {
  const A = a.split('\n'), B = b.split('\n');
  let s = 0; while (s < A.length && s < B.length && A[s] === B[s]) s++;
  let e = 0; while (e < A.length - s && e < B.length - s && A[A.length - 1 - e] === B[B.length - 1 - e]) e++;
  const a2 = A.slice(s, A.length - e), b2 = B.slice(s, B.length - e), n = a2.length, m = b2.length;
  const ops = [];
  if (n * m > 4e6) { a2.forEach(() => ops.push('-')); b2.forEach(() => ops.push('+')); }
  else {
    const W = m + 1, dp = new Uint32Array((n + 1) * W);
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i * W + j] = a2[i] === b2[j] ? dp[(i + 1) * W + j + 1] + 1 : Math.max(dp[(i + 1) * W + j], dp[i * W + j + 1]);
    let i = 0, j = 0;
    while (i < n && j < m) { if (a2[i] === b2[j]) { ops.push('='); i++; j++; } else if (dp[(i + 1) * W + j] >= dp[i * W + j + 1]) { ops.push('-'); i++; } else { ops.push('+'); j++; } }
    while (i++ < n) ops.push('-'); while (j++ < m) ops.push('+');
  }
  const hunks = []; let ai = s, bi = s, cur = null, eq = 0;
  for (const o of ops) {
    if (o === '=') { if (cur) { eq++; if (eq > 1) { hunks.push(cur); cur = null; } else { cur.old.push(A[ai]); cur.new.push(B[bi]); } } ai++; bi++; continue; }
    if (!cur) { cur = { aLine: ai + 1, bLine: bi + 1, old: [], new: [] }; } eq = 0;
    if (o === '-') cur.old.push(A[ai++]); else cur.new.push(B[bi++]);
  }
  if (cur) hunks.push(cur);
  for (const h of hunks) while (h.old.length && h.new.length && h.old[h.old.length - 1] === h.new[h.new.length - 1]) { h.old.pop(); h.new.pop(); }
  return hunks;
}
function memoDiff(oldT, newT) {
  const parse = t => { try { return JSON.parse(t || '{}').notes || []; } catch { return []; } };
  const O = new Map(parse(oldT).map(n => [n.id, n])), Nw = new Map(parse(newT).map(n => [n.id, n]));
  const rows = [];
  for (const [id, n] of Nw) {
    const o = O.get(id), tag = `<b>#${n.num ?? '?'}</b> ${esc((n.note || '').slice(0, 80))} <span class="muted">“${esc((n.quote || '').slice(0, 60))}”</span>`;
    if (!o) rows.push(`<div class="vm add">＋ ${_t("새 메모")} ${tag}</div>`);
    else {
      const ch = [];
      if (!o.resolved && n.resolved) ch.push('✓ ' + _t("해결")); if (o.resolved && !n.resolved) ch.push(_t("다시 열림"));
      if (!o.archived && n.archived) ch.push(_t("보관됨")); if (o.archived && !n.archived) ch.push(_t("복원됨"));
      if ((o.note || '') !== (n.note || '')) ch.push(_t("내용 수정"));
      if ((o.quote || '') !== (n.quote || '')) ch.push(_t("인용 갱신"));
      if (ch.length) rows.push(`<div class="vm">${ch.join(' · ')} ${tag}</div>`);
    }
  }
  for (const [id, o] of O) if (!Nw.has(id)) rows.push(`<div class="vm del">－ ${_t("영구 삭제")} <b>#${o.num ?? '?'}</b> ${esc((o.note || '').slice(0, 80))}</div>`);
  return rows.join('') || `<div class="muted small">${_t("위치(하이라이트 좌표)만 갱신됨")}</div>`;
}
async function showVersionDiff() {
  const box = $('#verPane .ver-diff'); if (!box) return;
  const v = V.list.find(x => x.h === V.sel); if (!v) { box.innerHTML = ''; return; }
  const latest = V.list[0]?.h, idx = V.list.indexOf(v);
  const mode = V.mode === 'now' && v.h !== latest ? 'now' : 'own';
  box.innerHTML = `<div class="muted" style="padding:12px">${_t("비교 중…")}</div>`;
  let d;
  try { d = mode === 'now' ? await api('GET', '/api/versions/diff?' + q({ from: v.h, to: latest })) : await api('GET', '/api/versions/diff?' + q({ to: v.h })); }
  catch (e) { box.innerHTML = `<div style="padding:12px">${esc(e.message)}</div>`; return; }
  if (V.sel !== v.h) return;
  const prev = V.list[idx + 1];
  const head = `<div class="vd-head"><div class="seg small">
      <button class="${mode === 'own' ? 'on' : ''}" data-m="own" title="${_t("직전 버전 → 이 버전")}">${_t("이 버전에서 바뀐 것")}</button>
      <button class="${mode === 'now' ? 'on' : ''}" data-m="now" ${v.h === latest ? 'disabled' : ''} title="${_t("이 버전 → 최신")}">${_t("이후 지금까지 바뀐 것")}</button></div>
    <span class="muted small">${mode === 'own' ? (prev ? `${verTime(prev.t)} → ${verTime(v.t)}` : _t("첫 버전")) : `${verTime(v.t)} → ${_t("최신")}`}</span><span class="spacer"></span>
    <button class="ghost small" data-restore-all title="${_t("모든 텍스트 파일을 이 버전 상태로 되돌림 (지금 상태도 버전으로 남음)")}">⟲ ${_t("이 버전으로 복원")}</button></div>`;
  const files = d.files.map(f => {
    if (f.f === '.latexstudio-notes.json') return `<div class="dp-file">${_t("메모")}</div>${memoDiff(f.old, f.new)}`;
    if (!f.text) return `<div class="dp-file">${esc(f.f)} <span class="muted small">(${f.st === 'A' ? _t("추가") : f.st === 'D' ? _t("삭제됨") : _t("변경")} · ${_t("바이너리")})</span></div>`;
    const hs = lineHunks(f.old ?? '', f.new ?? '');
    const exists = S.files.some(x => x.path === f.f);
    return `<div class="dp-file">${esc(f.f)} <span class="muted small">${f.st === 'A' ? _t("새 파일") : f.st === 'D' ? _t("삭제됨") : _t("{n}곳", { n: hs.length })}</span><span class="spacer"></span><button class="ghost small" data-restore-file="${esc(f.f)}" data-h="${mode === 'own' ? (d.from || '') : v.h}" title="${mode === 'own' ? _t("이 버전 직전 상태로 이 파일만 되돌림") : _t("이 버전 상태로 이 파일만 되돌림")}">↶ ${mode === 'own' ? _t("이 변경 취소") : _t("이 파일 복원")}</button></div>`
      + hs.slice(0, 200).map(h => { const w = wordDiff2(h.old.join('\n'), h.new.join('\n'), 400);
        return `<div class="dp-hunk"><div class="dp-hh">${exists && h.new.length ? `<a class="loc" data-f="${esc(f.f)}" data-l="${h.bLine}">${esc(f.f.split('/').pop())}:${h.bLine}</a>` : `<span class="muted">${esc(f.f.split('/').pop())}:${h.aLine}</span>`}</div>
          <div class="dv-pair"><div class="dv-b"><span class="dv-tag">${_t("전")}</span>${w.before || `<i class="muted">${_t("(없음)")}</i>`}</div><div class="dv-a"><span class="dv-tag">${_t("후")}</span>${w.after || `<i class="muted">${_t("(삭제됨)")}</i>`}</div></div></div>`; }).join('');
  }).join('');
  box.innerHTML = head + `<div class="vd-body">${files || `<div class="muted" style="padding:12px">${_t("바뀐 파일 없음")}</div>`}</div>`;
  box.onclick = async ev => {
    const m = ev.target.closest('[data-m]'); if (m && !m.disabled) { V.mode = m.dataset.m; return showVersionDiff(); }
    const loc = ev.target.closest('a.loc'); if (loc) { ev.preventDefault(); closeVersions(); return gotoLoc(loc); }
    const rf = ev.target.closest('[data-restore-file]'), ra = ev.target.closest('[data-restore-all]');
    if (!rf && !ra) return;
    const h = rf ? rf.dataset.h : v.h, btn = rf || ra;
    if (!h) { toast(_t("이전 버전이 없습니다")); return; }
    if (btn.dataset.sure !== '1') { btn.dataset.sure = '1'; const t = btn.textContent; btn.textContent = _t("한 번 더 누르면 복원"); setTimeout(() => { if (btn.isConnected) { btn.dataset.sure = ''; btn.textContent = t; } }, 3000); return; }
    try {
      const r = await api('POST', '/api/versions/restore', { p: S.proj, h, f: rf ? rf.dataset.restoreFile : undefined });
      toast(r.restored.length ? _t("복원: {f}\n(복원 전 상태도 버전으로 남아 있음)", { f: r.restored.join(', ') }) : _t("이미 그 상태입니다"), 3500);
      openVersions();
    } catch (e) { toast(e.message); }
  };
}

// ------------------------------------------------------------------ inline ⌘K
const PRESETS = [
  [_t("다듬기"), 'Polish this for a top-tier ML/CS paper: clearer, more precise, more fluent academic English. Keep meaning and all LaTeX intact.'],
  [_t("문법만"), 'Fix only grammar, spelling and awkward phrasing. Change as little as possible.'],
  [_t("줄이기"), 'Make this more concise (about 30% shorter) without losing technical content.'],
  [_t("늘리기"), 'Expand this slightly with clearer motivation and transitions, keeping the same claims.'],
  [_t("영어로"), 'Translate into natural academic English, keeping LaTeX commands intact.'],
  [_t("한국어로"), 'Translate into natural Korean, keeping LaTeX commands intact.'],
  [_t("수식 정리"), 'Clean up the LaTeX math: consistent notation, proper environments (align, etc.), \\left/\\right only where needed.'],
];
const IL = { id: 0, from: 0, to: 0, orig: '', out: '', file: null, running: false, instruction: '' };
$('#inlinePresets').innerHTML = PRESETS.map(([k], i) => `<span class="chip" data-i="${i}">${k}</span>`).join('');
$('#inlinePresets').onclick = e => { const c = e.target.closest('[data-i]'); if (c) runInline(PRESETS[+c.dataset.i][1]); };
function openInline() {
  if (!S.cur) return;
  let { from, to } = view.state.selection.main;
  const d = view.state.doc;
  if (from === to) { // take the current paragraph
    let a = d.lineAt(from).number, b = a;
    while (a > 1 && d.line(a - 1).text.trim()) a--;
    while (b < d.lines && d.line(b + 1).text.trim()) b++;
    from = d.line(a).from; to = d.line(b).to;
    view.dispatch({ selection: { anchor: from, head: to } });
  }
  Object.assign(IL, { from, to, orig: d.sliceString(from, to), out: '', file: S.cur });
  const box = $('#inline');
  const c = view.coordsAtPos(to) || view.coordsAtPos(from) || { left: 200, bottom: 200 };
  box.classList.remove('hidden');
  box.style.left = Math.min(Math.max(8, c.left - 40), innerWidth - box.offsetWidth - 8) + 'px';
  box.style.top = Math.min(c.bottom + 8, innerHeight - 260) + 'px';
  $('#inlineDiff').classList.add('hidden'); $('#inlineActions').classList.add('hidden');
  $('#inlineInput').value = ''; $('#inlineInput').focus();
}
function closeInline() {
  if (IL.running) S.ws.send(JSON.stringify({ type: 'inline-stop', id: IL.id }));
  IL.running = false; $('#inline').classList.add('hidden'); view.focus();
}
function runInline(instruction) {
  instruction = instruction.trim(); if (!instruction) return;
  if (IL.running) S.ws.send(JSON.stringify({ type: 'inline-stop', id: IL.id }));
  IL.instruction = instruction; IL.id++; IL.out = ''; IL.running = true;
  const d = view.state.doc;
  S.ws.send(JSON.stringify({
    type: 'inline', id: IL.id, instruction, file: IL.file, selection: IL.orig,
    before: d.sliceString(Math.max(0, IL.from - 3000), IL.from), after: d.sliceString(IL.to, Math.min(d.length, IL.to + 1500)),
    model: aiModel('inline') || undefined, effort: aiEffort('inline'),
  }));
  $('#inlineDiff').classList.remove('hidden'); $('#inlineDiff').innerHTML = '<span class="typing"></span>';
  $('#inlineActions').classList.remove('hidden'); $('#inlineStatus').textContent = _t("생성 중…");
  $('#inlineAccept').disabled = true;
}
function onInline(m) {
  if (m.id !== IL.id) return;
  if (m.kind === 'delta') { IL.out += m.text; $('#inlineDiff').innerHTML = wordDiff(IL.orig, IL.out) + '<span class="typing"></span>'; }
  else if (m.kind === 'error') { $('#inlineStatus').textContent = m.text; }
  else if (m.kind === 'done') {
    IL.running = false;
    IL.out = IL.out.replace(/^```(?:latex|tex)?\n([\s\S]*?)\n?```\s*$/, '$1');
    $('#inlineDiff').innerHTML = wordDiff(IL.orig, IL.out);
    $('#inlineStatus').textContent = m.code ? (_t("실패: ") + (m.err || m.code)) : '';
    $('#inlineAccept').disabled = !IL.out;
  }
}
function acceptInline() {
  if (IL.running || !IL.out) return;
  if (S.cur !== IL.file) { toast(_t("다른 파일이 열려 있습니다")); return; }
  const d = view.state.doc;
  let { from, to } = IL;
  if (d.sliceString(from, to) !== IL.orig) {
    const idx = d.toString().indexOf(IL.orig);
    if (idx < 0) { toast(_t("원문이 바뀌어서 적용할 수 없습니다")); return; }
    from = idx; to = idx + IL.orig.length;
  }
  view.dispatch({ changes: { from, to, insert: IL.out }, selection: { anchor: from, head: from + IL.out.length } });
  closeInline();
}
$('#inlineInput').addEventListener('keydown', e => {
  if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); if (e.metaKey && IL.out && !IL.running) acceptInline(); else runInline(e.target.value); }
});
$('#inlineAccept').onclick = acceptInline;
$('#inlineReject').onclick = closeInline;
$('#inlineRetry').onclick = () => runInline(IL.instruction);
document.addEventListener('keydown', e => {
  if ($('#inline').classList.contains('hidden')) return;
  if (e.key === 'Escape') { e.preventDefault(); closeInline(); }
  else if (e.key === 'Enter' && e.metaKey && document.activeElement !== $('#inlineInput')) { e.preventDefault(); acceptInline(); }
}, true);
function wordDiff(a, b) {
  const tok = s => s.match(/\s+|\\[a-zA-Z]+|\w+|[^\s\w]/g) || [];
  const A = tok(a), B = tok(b);
  if (A.length * B.length > 4e6) return `<ins>${esc(b)}</ins>`;
  const n = A.length, m = B.length;
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const ops = [];
  const push = (t, x) => { const l = ops.at(-1); if (l && l[0] === t) l[1] += x; else ops.push([t, x]); };
  let i = 0, j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && A[i] === B[j]) { push('=', A[i]); i++; j++; }
    else if (j < m && (i >= n || dp[i][j + 1] >= dp[i + 1][j])) push('+', B[j++]);
    else push('-', A[i++]);
  }
  // merge "change, short common run, change" into one replaced chunk so rewrites read as phrases
  const groups = [];
  for (const op of ops) {
    const g = groups.at(-1);
    if (op[0] === '=') { groups.push({ eq: op[1] }); continue; }
    if (g && !('eq' in g)) { g[op[0]] += op[1]; continue; }
    const prev = groups[groups.length - 2];
    if (g && 'eq' in g && prev && !('eq' in prev) && g.eq.split(/\s+/).filter(Boolean).length <= 2) {
      groups.pop(); prev['-'] += g.eq; prev['+'] += g.eq; prev[op[0]] += op[1]; continue;
    }
    groups.push({ '-': op[0] === '-' ? op[1] : '', '+': op[0] === '+' ? op[1] : '' });
  }
  return groups.map(g => 'eq' in g ? esc(g.eq) : (g['-'] ? `<del>${esc(g['-'])}</del>` : '') + (g['+'] ? `<ins>${esc(g['+'])}</ins>` : '')).join('');
}

// ------------------------------------------------------------------ global keys, splitters
document.addEventListener('keydown', e => {
  if (!e.metaKey) return;
  if (e.key === 's') { e.preventDefault(); saveCurrent(true); }
  else if (e.key === 'j') { e.preventDefault(); toggleChat(); }
});
// Column widths: the editor keeps ≥ EDITOR_MIN; widening one side pane takes room from the other
// (instead of overflowing the grid and pushing the chat off the right edge).
const EDITOR_MIN = 240, PDF_MIN = 200, CHAT_MIN = 260, CHAT_MAX = 900;
function setCols({ tree, pdf, chat } = {}, anchor) {
  const root = document.documentElement, W = innerWidth, noChat = document.body.classList.contains('no-chat');
  const px = (k, v) => root.style.setProperty(k, Math.round(v) + 'px');
  if (tree != null) px('--tree', tree);
  tree = tree ?? $('#tree').offsetWidth;
  const avail = W - tree - 12 - EDITOR_MIN;                 // room left for pdf + chat
  if (noChat) { if (anchor === 'pdf') px('--pdf-nochat', Math.max(PDF_MIN, Math.min(pdf, avail))); return; }
  const pdfSet = pdf != null || !!root.style.getPropertyValue('--pdf');
  pdf = pdf ?? $('#pdfCol').offsetWidth; chat = Math.max(CHAT_MIN, Math.min(CHAT_MAX, chat ?? $('#chat').offsetWidth));
  if (pdf + chat > avail) {
    if (anchor === 'pdf') chat = Math.max(CHAT_MIN, avail - pdf);
    pdf = Math.max(PDF_MIN, avail - chat);
    chat = Math.max(CHAT_MIN, Math.min(chat, avail - pdf));
    px('--pdf', pdf);
  } else if (pdfSet) px('--pdf', Math.max(PDF_MIN, pdf));
  px('--chat', chat);
}
const saveCols = () => LS.set('cols', ['--tree', '--pdf', '--chat'].map(k => document.documentElement.style.getPropertyValue(k)));
for (const sp of document.querySelectorAll('.splitter')) {
  sp.addEventListener('pointerdown', e => {
    e.preventDefault(); sp.classList.add('drag'); sp.setPointerCapture(e.pointerId);
    const col = sp.dataset.col;
    document.body.classList.add('col-resizing');
    const move = ev => {
      const W = innerWidth, x = Math.max(0, Math.min(W, ev.clientX));
      if (col === 'tree') setCols({ tree: Math.max(120, Math.min(420, x)) }, 'tree');
      else if (col === 'pdf') {
        const right = document.body.classList.contains('no-chat') ? 0 : $('#chat').offsetWidth + 4;
        setCols({ pdf: W - right - x - 4 }, 'pdf');
      } else if (col === 'chat') setCols({ chat: W - x - 2 }, 'chat');
    };
    const up = () => { sp.classList.remove('drag'); document.body.classList.remove('col-resizing'); sp.removeEventListener('pointermove', move); saveCols(); };
    sp.addEventListener('pointermove', move); sp.addEventListener('pointerup', up, { once: true }); sp.addEventListener('lostpointercapture', up, { once: true });
  });
}
LS.get('cols', []).forEach((v, i) => v && document.documentElement.style.setProperty(['--tree', '--pdf', '--chat'][i], v));
setCols();
addEventListener('resize', () => setCols());

// ------------------------------------------------------------------ projects
async function openModal() {
  $('#modal').classList.remove('hidden'); $('#modalMsg').textContent = '';
  const { projects, root } = await api('GET', '/api/projects');
  $('#projList').innerHTML = projects.length ? projects.map(p => `<div class="proj-row" data-p="${esc(p.path)}"><b>${esc(p.name)}</b>${p.git ? '<span class="g">git</span>' : ''}<span class="p">${esc(p.path)}</span><button class="ghost small new-win" data-win="${esc(p.path)}" title="${_t('새 창에서 열기')}">↗ ${_t('새 창')}</button></div>`).join('')
    : `<div class="proj-row muted">${_t("프로젝트가 없습니다. 아래에서 만들거나 가져오세요. (기본 폴더: {r})", { r: esc(root) })}</div>`;
  $('#projList').querySelectorAll('[data-p]').forEach(r => r.onclick = e => {
    // ↗ new window: the native app turns window.open into another app window; a browser opens a tab
    const nw = e.target.closest('[data-win]'); if (nw) { window.open('/#p=' + encodeURIComponent(nw.dataset.win), '_blank'); if (S.proj) $('#modal').classList.add('hidden'); return; }
    $('#modal').classList.add('hidden'); switchProject(r.dataset.p);
  });
}
$('#projBtn').onclick = openModal;
$('#closeModal').onclick = () => S.proj && $('#modal').classList.add('hidden');
const modalAct = async (btn, busyLabel, fn) => {
  if (btn.disabled) return;
  const label = btn.innerHTML, msg = $('#modalMsg'), t0 = Date.now();
  const buttons = [...document.querySelectorAll('#modal button')];
  buttons.forEach(b => b.disabled = true);
  btn.innerHTML = `<span class="spin"></span>${busyLabel}`;
  msg.className = 'busy';
  const tick = () => { msg.textContent = `${busyLabel} ${Math.round((Date.now() - t0) / 1000)}s`; };
  tick(); const timer = setInterval(tick, 500);
  try {
    const r = await fn();
    msg.textContent = _t("완료 — 프로젝트 여는 중…");
    await switchProject(r.path);
    $('#modal').classList.add('hidden'); msg.textContent = '';
    toast(_t("{n} 열림", { n: r.path.split('/').pop() }));
  } catch (e) { msg.className = 'error'; msg.textContent = e.message; }
  finally { clearInterval(timer); btn.innerHTML = label; buttons.forEach(b => b.disabled = false); }
};
$('#olClone').onclick = e => modalAct(e.currentTarget, _t("클론 중…"), () => api('POST', '/api/git/clone', { url: $('#olUrl').value, token: $('#olToken').value }));
$('#newProjBtn').onclick = e => modalAct(e.currentTarget, _t("만드는 중…"), () => api('POST', '/api/projects/new', { name: $('#newProjName').value }));
$('#openPathBtn').onclick = e => modalAct(e.currentTarget, _t("여는 중…"), () => api('POST', '/api/projects/open', { path: $('#openPath').value }));

// ------------------------------------------------------------------ in-app viewer for images / PDF figures
const IMG_RE = /\.(png|jpe?g|gif|webp|svg|bmp|ico|avif)$/i;
const VW = { name: null, task: null };
const CD = { items: [], repo: [], key: null, saved: '', t: null, delArm: null };   // Claude doc editor state (see below)
function hideViewer() {
  if (CD.key) { cdSave(); CD.key = null; renderClaudeDocs(); }
  const el = $('#viewer'); el.classList.add('hidden'); el.classList.remove('cd-edit'); VW.task?.destroy(); VW.task = null; VW.name = null;
}
async function showViewer(name) {
  hideViewer(); VW.name = name;
  const el = $('#viewer'); el.classList.remove('hidden');
  const url = '/api/raw?' + q({ f: name, v: Date.now() });
  el.innerHTML = `<div class="pane-head"><b title="${esc(name)}">${esc(name)}</b><span class="spacer"></span><span class="muted small vw-info"></span>
    <button class="ghost small" data-a="open">${_t('기본 앱으로 열기')}</button><button class="ghost small" data-a="reveal">${_t('폴더에서 보기')}</button><button class="icon" data-a="close" title="${_t('닫기 (Esc)')}">✕</button></div><div class="vw-body"></div>`;
  el.onclick = e => {
    const a = e.target.closest('[data-a]')?.dataset.a;
    if (a === 'close') hideViewer();
    else if (a === 'open' || a === 'reveal') api('POST', '/api/file/open', { p: S.proj, f: name, reveal: a === 'reveal' }).catch(err => toast(err.message));
    else if (e.target.tagName === 'IMG') e.target.parentElement.classList.toggle('actual');
  };
  const body = el.querySelector('.vw-body');
  if (IMG_RE.test(name)) {
    const img = new Image(); img.src = url; img.alt = name;
    img.onload = () => { el.querySelector('.vw-info').textContent = `${img.naturalWidth}×${img.naturalHeight}`; };
    body.append(img);
  } else if (/\.pdf$/i.test(name)) {
    const task = pdfjs.getDocument({ url, isEvalSupported: false }); VW.task = task;
    try {
      const doc = await task.promise; if (VW.task !== task) return;
      el.querySelector('.vw-info').textContent = _t('PDF · {n}쪽', { n: doc.numPages });
      const width = Math.max(200, body.clientWidth - 28), dpr = devicePixelRatio || 1;
      for (let i = 1; i <= Math.min(doc.numPages, 50); i++) {
        const pg = await doc.getPage(i); if (VW.task !== task) return;
        const vp1 = pg.getViewport({ scale: 1 }), scale = Math.min(width / vp1.width, 3), vp = pg.getViewport({ scale: scale * dpr });
        const cv = document.createElement('canvas'); cv.width = vp.width; cv.height = vp.height; cv.style.width = (vp.width / dpr) + 'px';
        body.append(cv);
        await pg.render({ canvasContext: cv.getContext('2d'), viewport: vp }).promise;
      }
    } catch (e) { if (VW.task === task) body.innerHTML = `<div class="empty">${_t('PDF를 열지 못했습니다: ')}${esc(e.message)}</div>`; }
  } else {
    body.innerHTML = `<div class="empty">${_t('미리보기를 지원하지 않는 파일입니다. 기본 앱으로 열 수 있습니다.')}</div>`;
  }
}
addEventListener('keydown', e => { if (e.key === 'Escape' && (VW.name || CD.key) && !document.querySelector('.modal:not(.hidden)')) hideViewer(); });

// ------------------------------------------------------------------ Claude instructions & memory (bottom-left)
// Files live outside the paper folder (~/.latex-studio/claude/…, and Claude Code's own memory dir), so they never get
// committed. "This paper" + "All papers" are appended to every chat's system prompt; memory is Claude Code's auto memory.
const cdPane = $('#cdPane');
if (LS.get('cdCollapsed', false)) cdPane.classList.add('collapsed');
$('#cdHead').onclick = e => { if (e.target.closest('#cdRefresh')) return loadClaudeDocs(); cdPane.classList.toggle('collapsed'); LS.set('cdCollapsed', cdPane.classList.contains('collapsed')); };
async function loadClaudeDocs() {
  if (!S.proj) return;
  try { const r = await api('GET', '/api/claude/docs?' + q()); CD.items = r.items; CD.repo = r.repo; } catch { return; }
  renderClaudeDocs();
}
function renderClaudeDocs() {
  const kb = n => n < 1024 ? n + ' B' : (n / 1024).toFixed(1) + ' KB';
  const row = (it, label, ic) => `<div class="cd-row${it.exists ? '' : ' missing'}${CD.key === it.key ? ' active' : ''}" data-k="${esc(it.key)}" title="${esc(it.path)}"><span>${ic}</span><span class="nm">${esc(label)}${it.exists ? '' : ' ' + _t('(새로 만들기)')}</span>${it.exists ? `<span class="sz">${kb(it.size)}</span>` : ''}</div>`;
  const by = k => CD.items.filter(x => x.kind === k);
  let h = `<div class="cd-sec">${_t('지침 (매 요청에 포함)')}</div>`;
  for (const it of by('paper')) h += row(it, _t('이 논문'), '📌');
  for (const it of by('global')) h += row(it, _t('모든 논문 공통'), '🌐');
  h += `<div class="cd-sec">${_t('Claude 메모리 (자동)')}</div>`;
  const mem = by('memory');
  h += mem.length ? mem.map(it => row(it, it.name, it.name === 'MEMORY.md' ? '🧠' : '·')).join('') : `<div class="cd-note">${_t('아직 없음. Claude가 대화 중에 스스로 기록합니다.')}</div>`;
  if (CD.repo.length) h += `<div class="cd-note">${_t('논문 폴더 안에도 있음: {f}', { f: CD.repo.map(esc).join(', ') })}</div>`;
  $('#cdList').innerHTML = h;
}
$('#cdList').onclick = e => { const r = e.target.closest('[data-k]'); if (r) openClaudeDoc(r.dataset.k); };
async function cdSave() {
  clearTimeout(CD.t); const ta = $('#viewer textarea'); if (!ta || !CD.key || ta.value === CD.saved) return;
  const text = ta.value, key = CD.key;
  try { await api('PUT', '/api/claude/doc', { p: S.proj, key, text }); if (CD.key === key) { CD.saved = text; $('#viewer .vw-info').textContent = _t('저장됨'); } loadClaudeDocs(); }
  catch (err) { toast(_t('저장 실패: ') + err.message); }
}
async function openClaudeDoc(key) {
  const it = CD.items.find(x => x.key === key); if (!it) return;
  if (CD.key) await cdSave();
  let r; try { r = await api('GET', '/api/claude/doc?' + q({ key })); } catch (err) { return toast(err.message); }
  hideViewer(); CD.key = key; CD.saved = r.text; CD.delArm = null;
  const el = $('#viewer'); el.classList.remove('hidden'); el.classList.add('cd-edit');
  const title = it.kind === 'paper' ? _t('이 논문 · Claude 지침') : it.kind === 'global' ? _t('모든 논문 공통 · Claude 지침') : _t('Claude 메모리 · {f}', { f: it.name });
  const tpl = it.kind === 'paper' ? _t('# 이 논문에 대한 지침\n\n- 학회/양식: \n- 페이지 제한: \n- 용어 통일: \n- 건드리지 말 파일: \n') : it.kind === 'global' ? _t('# 모든 논문 공통 지침\n\n- 답변 언어: 한국어\n- 문체: \n') : '';
  el.innerHTML = `<div class="pane-head"><b>${esc(title)}</b><span class="spacer"></span><span class="muted small vw-info">${r.exists ? '' : _t('아직 없음 · 입력하면 만들어집니다')}</span>
    ${r.exists && it.kind === 'memory' ? `<button class="ghost small" data-a="del">${_t('삭제')}</button>` : ''}<button class="ghost small" data-a="reveal">${_t('폴더에서 보기')}</button><button class="icon" data-a="close" title="${_t('닫기 (Esc)')}">✕</button></div>
    <div class="cd-path" title="${esc(r.path)}">${esc(r.path)}</div><textarea spellcheck="false"></textarea>`;
  const ta = el.querySelector('textarea'); ta.value = r.exists ? r.text : tpl;
  ta.oninput = () => { el.querySelector('.vw-info').textContent = _t('편집 중…'); clearTimeout(CD.t); CD.t = setTimeout(cdSave, 700); };
  ta.onkeydown = e => { if ((e.metaKey || e.ctrlKey) && e.key === 's') { e.preventDefault(); cdSave(); } };
  if (!r.exists) { CD.saved = ta.value; }   // the template itself isn't saved until the user types
  el.onclick = async e => {
    const a = e.target.closest('[data-a]')?.dataset.a;
    if (a === 'close') hideViewer();
    else if (a === 'reveal') api('POST', '/api/claude/reveal', { p: S.proj, key }).catch(err => toast(err.message));
    else if (a === 'del') {
      const b = e.target.closest('[data-a]');
      if (CD.delArm !== key) { CD.delArm = key; b.textContent = _t('삭제?'); b.classList.add('danger'); return; }
      try { await api('DELETE', '/api/claude/doc', { p: S.proj, key }); } catch (err) { return toast(err.message); }
      clearTimeout(CD.t); CD.key = null; hideViewer(); loadClaudeDocs();
    }
  };
  renderClaudeDocs(); ta.focus();
}

// ------------------------------------------------------------------ folder browser (open a local folder)
async function browse(dir) {
  const b = $('#browser'); b.classList.remove('hidden');
  let r;
  try { r = await api('GET', '/api/browse?' + new URLSearchParams({ dir: dir ?? ($('#openPath').value.trim() || '~') })); }
  catch (e) { if (dir === undefined) return browse('~'); b.innerHTML = `<div class="br-foot error">${esc(e.message)}</div>`; return; }
  const tilde = p => p === r.home ? '~' : p.startsWith(r.home + '/') ? '~' + p.slice(r.home.length) : p;
  $('#openPath').value = tilde(r.dir);
  const join = d => (r.dir === '/' ? '' : r.dir) + '/' + d;
  b.innerHTML = `<div class="br-head"><button class="icon" data-d="${esc(r.parent || '')}" ${r.parent ? '' : 'disabled'} title="${_t('상위 폴더')}">↑</button><button class="icon" data-d="${esc(r.home)}" title="${_t('홈 폴더')}">~</button><span class="br-path" title="${esc(r.dir)}">${esc(tilde(r.dir))}</span>${r.git ? '<span class="g">git</span>' : ''}${r.tex ? `<span class="muted small">.tex ×${r.tex}</span>` : ''}</div>
    <div class="br-list">${r.dirs.map(d => `<div class="br-row" data-d="${esc(join(d))}">📁 ${esc(d)}</div>`).join('') || `<div class="br-row muted">${_t('하위 폴더 없음')}</div>`}</div>
    <div class="br-foot"><span class="muted small">${_t('폴더를 눌러 들어가고, 원하는 폴더에서 열기를 누르세요.')}</span><span class="spacer"></span><button class="primary small" data-open>${_t('이 폴더 열기')}</button></div>`;
  b.onclick = e => {
    if (e.target.closest('[data-open]')) return $('#openPathBtn').click();
    const el = e.target.closest('[data-d]'); if (el?.dataset.d) browse(el.dataset.d);
  };
  b.ondblclick = e => { const el = e.target.closest('.br-row[data-d]'); if (el) { $('#openPath').value = el.dataset.d; $('#openPathBtn').click(); } };
}
$('#browseBtn').onclick = () => $('#browser').classList.contains('hidden') ? browse() : $('#browser').classList.add('hidden');

// ------------------------------------------------------------------ settings · Claude account check
// Before the first request, the right pane shows which Claude account/plan will be used and the permission mode,
// and Claude stays locked until the user confirms (settings.claudeConfirmed, stored server-side).
const ACC = { st: null, settings: BOOT };
function planName(st) {
  const t = { max_20x: 'Max 20x', max_5x: 'Max 5x', pro: 'Pro', team: 'Team', enterprise: 'Enterprise', free: 'Free' };
  return t[st.planTier] || t[st.subscriptionType] || (st.subscriptionType ? st.subscriptionType[0].toUpperCase() + st.subscriptionType.slice(1) : '');
}
function acctHtml(st, gate) {
  const ck = k => `<span class="ck ${k}">${k === 'ok' ? '✓' : k === 'no' ? '✕' : '!'}</span>`;
  if (!st) return `<div class="acct-row"><span class="spin"></span><div>${_t('Claude Code 상태 확인 중…')}</div></div>`;
  let h = `<div class="acct-row">${ck(st.installed ? 'ok' : 'no')}<div><b>Claude Code</b> ${st.installed ? `<span class="muted small">${esc(st.version)}</span>`
    : `<div class="small">${_t('설치되어 있지 않습니다. 설치한 뒤 다시 확인을 누르세요:')}<br><code>npm install -g @anthropic-ai/claude-code</code></div>`}</div></div>`;
  if (st.installed) {
    if (!st.loggedIn) h += `<div class="acct-row">${ck('no')}<div><b>${_t('로그인 안 됨')}</b><div class="small">${_t('터미널에서 {c}를 실행해 로그인한 뒤 다시 확인을 누르세요.', { c: '<code>claude auth login</code>' })}</div></div></div>`;
    else {
      const sub = st.authMethod === 'claude.ai';
      const third = st.apiProvider && st.apiProvider !== 'firstParty';
      h += `<div class="acct-row">${ck('ok')}<div><b>${_t('로그인됨')}</b> ${st.email ? `<span class="muted small">${esc(st.email)}</span>` : ''}</div></div>`;
      h += `<div class="acct-row">${ck(sub ? 'ok' : 'warn')}<div>${sub ? `<b>${_t('Claude 구독')}</b> · ${esc(planName(st) || '?')}<div class="note">${_t('요청은 이 구독의 사용량 한도에서 차감됩니다.')}</div>`
        : third ? `<b>${esc(st.apiProvider)}</b><div class="note">${_t('클라우드 제공자 계정으로 실행되며 토큰 단위로 과금됩니다.')}</div>`
        : `<b>${_t('API 키')}</b> <span class="muted small">${esc(st.authMethod || '')}</span><div class="note">${_t('구독이 아니라 API 키로 실행되어 토큰 단위로 과금됩니다.')}</div>`}</div></div>`;
    }
  }
  const pm = ACC.settings.permissionMode;
  h += `<div class="sec-title" style="margin-top:4px">${_t('Claude 권한')}</div>
    <label class="perm"><input type="radio" name="perm${gate ? 'G' : 'S'}" value="acceptEdits" ${pm !== 'bypassPermissions' ? 'checked' : ''}><div><b>${_t('파일 수정만 (권장)')}</b><div class="note">${_t('프로젝트 파일을 읽고 고칠 수 있습니다. 셸 명령은 실행하지 않습니다.')}</div></div></label>
    <label class="perm"><input type="radio" name="perm${gate ? 'G' : 'S'}" value="bypassPermissions" ${pm === 'bypassPermissions' ? 'checked' : ''}><div><b>${_t('전체 권한')}</b><div class="note">${_t('셸 명령까지 묻지 않고 실행합니다 (--dangerously-skip-permissions). 믿을 수 있는 프로젝트에서만 쓰세요.')}</div></div></label>`;
  const ready = st.installed && st.loggedIn;
  h += `<div class="gate-actions"><button class="ghost small" data-acc="recheck">${_t('다시 확인')}</button>${gate ? `<button class="claude small" data-acc="confirm" ${ready ? '' : 'disabled'}>${_t('이 계정으로 Claude 사용')}</button>`
    : ACC.settings.claudeConfirmed ? `<button class="ghost small" data-acc="revoke">${_t('Claude 잠그기')}</button>` : ''}</div>`;
  return h;
}
function renderAcct() {
  const st = ACC.st, ok = !!(st?.installed && st.loggedIn && ACC.settings.claudeConfirmed);
  $('#chat').classList.toggle('gated', !ok);
  const g = $('#claudeGate'); g.classList.toggle('hidden', ok);
  if (!ok) g.innerHTML = `<div class="gate-card"><h3>✦ ${_t('Claude를 쓰기 전에 확인하세요')}</h3><div class="note">${_t('LaTeX Studio는 이 컴퓨터의 Claude Code로 요청을 보냅니다. 어느 계정·요금제로 실행되는지 확인하고 시작하세요.')}</div>${acctHtml(st, true)}</div>`;
  const b = $('#planBadge'); b.classList.toggle('hidden', !ok); if (ok) b.textContent = st.authMethod === 'claude.ai' ? (planName(st) || 'Claude') : 'API';
  if (!$('#setModal').classList.contains('hidden')) $('#acctBox').innerHTML = acctHtml(st, false);
}
async function loadAcct(refresh) {
  if (refresh) { ACC.st = null; renderAcct(); }
  try { const r = await api('GET', '/api/claude/status' + (refresh ? '?refresh=1' : '')); ACC.settings = r.settings; ACC.st = r; }
  catch (e) { ACC.st = { installed: false, error: e.message }; }
  renderAcct();
}
async function onAcctClick(e) {
  const perm = e.target.closest('input[type=radio][value]');
  if (perm) { ACC.settings = await api('PUT', '/api/settings', { permissionMode: perm.value }); return; }
  const a = e.target.closest('[data-acc]')?.dataset.acc;
  if (a === 'recheck') loadAcct(true);
  else if (a === 'confirm') { ACC.settings = await api('PUT', '/api/settings', { claudeConfirmed: true }); renderAcct(); toast(_t('Claude를 쓸 준비가 됐습니다'), 1800); }
  else if (a === 'revoke') { ACC.settings = await api('PUT', '/api/settings', { claudeConfirmed: false }); renderAcct(); }
}
$('#claudeGate').addEventListener('click', onAcctClick);
$('#acctBox').addEventListener('click', onAcctClick);
function openSettings() {
  $('#setModal').classList.remove('hidden');
  $('#langSeg').querySelectorAll('[data-l]').forEach(b => b.classList.toggle('on', b.dataset.l === getLang()));
  $('#acctBox').innerHTML = acctHtml(ACC.st, false);
}
$('#setBtn').onclick = openSettings;
$('#planBadge').onclick = openSettings;
$('#closeSet').onclick = () => $('#setModal').classList.add('hidden');
$('#setModal').onclick = e => { if (e.target.id === 'setModal') $('#setModal').classList.add('hidden'); };
$('#langSeg').onclick = async e => {
  const l = e.target.closest('[data-l]')?.dataset.l; if (!l || l === getLang()) return;
  await api('PUT', '/api/settings', { lang: l }); location.reload();
};
loadAcct();

function connectWs() {
  S.ws?.close();
  const ws = new WebSocket(`ws://${location.host}/ws?${q()}`);
  S.ws = ws;
  ws.onmessage = ev => {
    const m = JSON.parse(ev.data);
    if (m.type === 'compile') onCompile(m);
    else if (m.type === 'fs') {
      const meta = S.files.find(f => f.path === m.file);
      if (m.event !== 'change') { clearTimeout(connectWs.t); connectWs.t = setTimeout(loadTree, 300); }
      if (m.event === 'change' || m.event === 'unlink') onExternalChange(m.file, m.event);
      if ((m.event === 'change' || m.event === 'add') && (meta?.text ?? /\.(tex|bib|sty|cls)$/.test(m.file)) && S.cfg.autoCompile && !anyRunning()) scheduleCompile(800);
      clearTimeout(refreshGit.t); refreshGit.t = setTimeout(refreshGit, 1500);
    }
    else if (m.type === 'claude') {
      if (m.kind === 'start' && !S.convId && m.nonce && m.nonce === S.pendingNonce) { S.convId = m.conv; S.pendingNonce = null; LS.set('conv.' + S.proj, m.conv); }
      if (m.kind === 'error' && (!m.conv || m.conv === S.convId)) toast(m.text, 4000);
      else if (m.conv === S.convId) onClaude(m);
    }
    else if (m.type === 'sessions') onSessions(m.list);
    else if (m.type === 'inline') onInline(m);
    else if (m.type === 'notes') loadNotes();
    else if (m.type === 'versions') { if (!$('#verPane').classList.contains('hidden')) { clearTimeout(V.rt); V.rt = setTimeout(async () => { try { V.list = (await api('GET', '/api/versions?' + q())).versions; renderVersions(); } catch {} }, 300); } }
  };
  ws.onclose = () => { if (S.ws === ws) setTimeout(() => S.ws === ws && connectWs(), 1500); };
}

async function switchProject(p) {
  if (S.proj) await saveCurrent(false);
  S.proj = p; S.open.clear(); S.cur = null; S.compile = null; P.doc = null;
  pdfEl.innerHTML = `<div class="empty">${_t("컴파일 중…")}</div>`;
  history.replaceState(null, '', '#p=' + encodeURIComponent(p));
  LS.set('lastProj', p);
  $('#projName').textContent = p.split('/').pop();
  document.title = p.split('/').pop() + ' · LaTeX Studio';
  S.cfg = await api('GET', '/api/config?' + q());
  $('#engineSel').value = S.cfg.engine; $('#autoChk').checked = !!S.cfg.autoCompile;
  N.list = []; N.all = []; closeAnnoPop(); $('#notesList').classList.add('hidden');
  S.convId = undefined; S.sessions = new Map(); renderSessions(); $('#chatHist').classList.add('hidden'); $('#messages').innerHTML = HINT_HTML; closeDiff();
  for (const x of CI.splice(0)) URL.revokeObjectURL(x.url); renderImages();
  await loadTree();
  connectWs();
  loadNotes(); loadClaudeDocs();
  const prev = LS.get('open.' + p, null);
  const toOpen = (prev?.files || []).filter(f => S.files.some(x => x.path === f));
  for (const f of toOpen) if (f !== prev.cur) await openFile(f);
  await openFile(toOpen.includes(prev?.cur) ? prev.cur : S.cfg.main);
  renderChips(); refreshGit();
  const last = await api('GET', '/api/compile/last?' + q());
  if (last) onCompile(last); else compileNow();
}

(async () => {
  // #pick (File ▸ New Window): start at the project picker instead of the last project
  const h = location.hash === '#pick' ? null : new URLSearchParams(location.hash.slice(1)).get('p') || LS.get('lastProj', null);
  if (h) { try { await api('GET', '/api/config?' + new URLSearchParams({ p: h })); await switchProject(h); return; } catch {} }
  openModal();
})();
window.addEventListener('beforeunload', () => {
  if (S.cur) S.open.get(S.cur).state = view.state;
  for (const [n, f] of S.open) if (f.dirty) fetch('/api/file?' + q({ f: n }), { method: 'PUT', body: f.state.doc.toString(), headers: { 'Content-Type': 'text/plain' }, keepalive: true });
});

// the app shell must never scroll as a whole (focus/scrollIntoView could push the top bar off-screen)
window.addEventListener('scroll', () => { if (scrollX || scrollY) scrollTo(0, 0); });
document.getElementById('layout').addEventListener('scroll', e => { e.currentTarget.scrollTop = 0; e.currentTarget.scrollLeft = 0; });
