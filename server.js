// LaTeX Studio — local Overleaf-like editor with Claude built in.
import express from 'express';
import { WebSocketServer } from 'ws';
import chokidar from 'chokidar';
import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 5050);
const HOST = process.env.HOST || '127.0.0.1';
const ROOT = path.resolve(process.env.LS_ROOT || path.join(os.homedir(), 'latex-projects'));
const STATE_DIR = path.join(os.homedir(), '.latex-studio');
const RECENT_FILE = path.join(STATE_DIR, 'recent.json');
const CHATS_DIR = path.join(STATE_DIR, 'chats'); // per-project chat transcripts: <sha1(proj)>/<id>.json
const BUILD = '.ls-build';
const CFG = '.latexstudio.json';
const NOTES = '.latexstudio-notes.json'; // PDF highlight memos (shared with Claude)
const IGNORE = new Set(['.git', BUILD, 'node_modules', '.DS_Store']);
const TEXT_EXT = new Set(['.tex', '.bib', '.sty', '.cls', '.bst', '.txt', '.md', '.bbx', '.cbx', '.def', '.cfg', '.clo', '.ltx', '.dtx', '.ins', '.latexmkrc', '.json', '.yaml', '.yml', '.csv', '.py', '.sh', '.tikz', '.pgf']);
const TEXBIN = '/Library/TeX/texbin';
const IS_WIN = process.platform === 'win32';
// On Windows the variable is usually spelled "Path", entries are ';'-separated, and the macOS dirs don't apply.
// Add the default MiKTeX (per-user / all-users) and Git for Windows locations, in case they are not on PATH.
const PATH_KEY = IS_WIN ? (Object.keys(process.env).find(k => k.toUpperCase() === 'PATH') || 'Path') : 'PATH';
const EXTRA_BIN = IS_WIN
  ? [
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'MiKTeX', 'miktex', 'bin', 'x64'),
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'MiKTeX', 'miktex', 'bin', 'x64'),
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Git', 'cmd'),
  ].filter(Boolean)
  : [TEXBIN, '/opt/homebrew/bin', '/usr/local/bin'];
const ENV = { ...process.env, [PATH_KEY]: [...EXTRA_BIN, process.env[PATH_KEY]].join(path.delimiter) };

fs.mkdirSync(ROOT, { recursive: true });
fs.mkdirSync(STATE_DIR, { recursive: true });

// ---------- settings (~/.latex-studio/settings.json) ----------
// lang: UI + server message language; permissionMode: how much Claude may do without asking
//   'acceptEdits' (default) = read/edit files only, shell commands are refused · 'bypassPermissions' = full Claude Code, no prompts
// claudeConfirmed: the user has checked which Claude account/plan will be used (right pane) before the first request
const SETTINGS_FILE = path.join(STATE_DIR, 'settings.json');
const SETTINGS_DEFAULT = { lang: 'en', permissionMode: 'acceptEdits', claudeConfirmed: false };
let SETTINGS = (() => { try { return { ...SETTINGS_DEFAULT, ...JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')) }; } catch { return { ...SETTINGS_DEFAULT }; } })();
function saveSettings(patch) {
  const next = { ...SETTINGS };
  if (patch.lang === 'en' || patch.lang === 'ko') next.lang = patch.lang;
  if (patch.permissionMode === 'acceptEdits' || patch.permissionMode === 'bypassPermissions') next.permissionMode = patch.permissionMode;
  if (typeof patch.claudeConfirmed === 'boolean') next.claudeConfirmed = patch.claudeConfirmed;
  SETTINGS = next; fs.writeFileSync(SETTINGS_FILE, JSON.stringify(SETTINGS, null, 2)); return SETTINGS;
}
const tr = (en, ko) => SETTINGS.lang === 'ko' ? ko : en;

// ---------- project registry ----------
function readRecent() {
  try { return JSON.parse(fs.readFileSync(RECENT_FILE, 'utf8')); } catch { return []; }
}
function writeRecent(list) { fs.writeFileSync(RECENT_FILE, JSON.stringify([...new Set(list)].slice(0, 30), null, 2)); }
function allowedProject(p) {
  if (!p) return null;
  const abs = path.resolve(p);
  const inRoot = abs.startsWith(ROOT + path.sep);
  if (!inRoot && !readRecent().includes(abs)) return null;
  if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) return null;
  return abs;
}
function safeJoin(proj, rel) {
  const abs = path.resolve(proj, rel || '');
  if (abs !== proj && !abs.startsWith(proj + path.sep)) throw new Error('bad path');
  return abs;
}
function isTextFile(f) {
  const b = path.basename(f);
  if (b === 'latexmkrc' || b === '.latexmkrc' || b === 'Makefile') return true;
  return TEXT_EXT.has(path.extname(f).toLowerCase());
}

async function listFiles(proj) {
  const out = [];
  async function walk(dir, rel) {
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (IGNORE.has(e.name) || e.name === CFG || e.name === NOTES) continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) { out.push({ path: r, dir: true }); await walk(path.join(dir, e.name), r); }
      else out.push({ path: r, dir: false, text: isTextFile(e.name) });
    }
  }
  await walk(proj, '');
  return out;
}

async function readCfg(proj) {
  let cfg = {};
  try { cfg = JSON.parse(await fsp.readFile(path.join(proj, CFG), 'utf8')); } catch {}
  if (!cfg.main || !fs.existsSync(path.join(proj, cfg.main))) cfg.main = await detectMain(proj);
  if (!cfg.engine) cfg.engine = await detectEngine(proj, cfg.main);
  if (cfg.autoCompile === undefined) cfg.autoCompile = true;
  return cfg;
}
async function writeCfg(proj, cfg) {
  await fsp.writeFile(path.join(proj, CFG), JSON.stringify(cfg, null, 2));
  ensureGitExclude(proj);
}
async function detectMain(proj) {
  const files = (await listFiles(proj)).filter(f => !f.dir && f.path.endsWith('.tex'));
  const cands = [];
  for (const f of files) {
    try {
      const s = await fsp.readFile(path.join(proj, f.path), 'utf8');
      if (/^[^%\n]*\\documentclass/m.test(s)) cands.push(f.path);
    } catch {}
  }
  const pref = cands.find(c => /^(main|paper|thesis|ms)\.tex$/.test(c)) || cands.find(c => !c.includes('/')) || cands[0];
  return pref || files[0]?.path || 'main.tex';
}
async function detectEngine(proj, main) {
  try {
    const s = await fsp.readFile(path.join(proj, main), 'utf8');
    if (/\\usepackage(\[[^\]]*\])?\{(fontspec|unicode-math|xeCJK)\}|\\setmainfont|\\setmainhangulfont/.test(s)) return 'xelatex';
  } catch {}
  return 'pdflatex';
}
function ensureGitExclude(proj) {
  const ex = path.join(proj, '.git', 'info', 'exclude');
  if (!fs.existsSync(path.join(proj, '.git'))) return;
  try {
    fs.mkdirSync(path.dirname(ex), { recursive: true });
    let s = fs.existsSync(ex) ? fs.readFileSync(ex, 'utf8') : '';
    for (const pat of [`${BUILD}/`, CFG, NOTES]) if (!s.split('\n').includes(pat)) s += (s.endsWith('\n') || !s ? '' : '\n') + pat + '\n';
    fs.writeFileSync(ex, s);
  } catch {}
}

// ---------- per-project runtime (ws clients, watcher, compile, claude) ----------
const projects = new Map();
function rt(proj) {
  let r = projects.get(proj);
  if (r) return r;
  r = { proj, clients: new Set(), compiling: false, pending: false, last: null, sess: new Map(), inline: new Map(), recentWrites: new Map() };
  r.watcher = chokidar.watch(proj, {
    ignored: p => { const rel = path.relative(proj, p); return rel.split(path.sep).some(seg => IGNORE.has(seg)) || rel === CFG; },
    ignoreInitial: true, awaitWriteFinish: { stabilityThreshold: 120, pollInterval: 40 },
  });
  r.watcher.on('all', (ev, p) => {
    const rel = path.relative(proj, p).split(path.sep).join('/');
    const own = r.recentWrites.get(rel);
    if (own && Date.now() - own < 1500 && (ev === 'change' || (rel === NOTES && ev === 'add'))) return; // our own save
    if (rel === NOTES) { broadcast(r, { type: 'notes' }); return; } // e.g. Claude edited/resolved memos
    broadcast(r, { type: 'fs', event: ev, file: rel });
  });
  projects.set(proj, r);
  // bring back every session that was still open (not ✕-closed) when the server last stopped, so their edit marks and
  // cursors survive a restart; convs saved before the `live` flag existed count if they were active in the last day
  { const day = Date.now() - 864e5, list = listConvs(proj);
    const open = list.map(x => readConv(proj, x.id)).filter(c => c && !c.closed && (c.live || Date.parse(c.updated || 0) > day));
    if (!open.length && list[0]) { const c = readConv(proj, list[0].id); if (c && !c.closed) open.push(c); }
    for (const c of open.reverse()) makeLive(r, sessFrom(r, c)); }
  checkpoint(proj, tr('Project opened', '프로젝트 열기'), { kind: 'open' }).catch(() => {});   // baseline version // reopen → the last conversation shows in the session list
  ensureGitExclude(proj);
  return r;
}
function broadcast(r, msg) {
  const s = JSON.stringify(msg);
  for (const c of r.clients) if (c.readyState === 1) c.send(s);
}

// ---------- compile ----------
function parseLog(log, proj) {
  const errors = [], warnings = [], badboxes = [];
  const lines = log.split('\n');
  const fileLine = /^(?:\.\/)?((?:[^:\n]*\/)?[^:\n/]+\.(?:tex|sty|cls|bib|ltx|def|cfg)):(\d+): (.*)$/;
  for (let i = 0; i < lines.length; i++) {
    const L = lines[i];
    let m = L.match(fileLine);
    if (m) {
      let file = m[1];
      if (path.isAbsolute(file)) file = path.relative(proj, file);
      if (file.startsWith('..')) file = '[TeX] ' + path.basename(file); // error inside a system package
      let msg = m[3];
      const ctx = [];
      for (let j = i + 1; j < Math.min(i + 6, lines.length); j++) { if (/^l\.\d+/.test(lines[j])) { ctx.push(lines[j], lines[j + 1] || ''); break; } }
      errors.push({ file, line: +m[2], message: msg, context: ctx.join('\n').trim() });
      continue;
    }
    m = L.match(/^! (.*)$/);
    if (m) {
      let line = null;
      for (let j = i + 1; j < Math.min(i + 12, lines.length); j++) { const k = lines[j].match(/^l\.(\d+)/); if (k) { line = +k[1]; break; } }
      errors.push({ file: null, line, message: m[1] });
      continue;
    }
    m = L.match(/^((?:LaTeX|Package|Class)(?: [\w-]+)? Warning): (.*)$/);
    if (m) {
      let msg = m[2]; let j = i + 1;
      while (j < lines.length && /^\(\S+\)\s/.test(lines[j])) { msg += ' ' + lines[j].replace(/^\(\S+\)\s+/, ''); j++; }
      const ln = msg.match(/on input line (\d+)/);
      warnings.push({ file: null, line: ln ? +ln[1] : null, message: `${m[1]}: ${msg}` });
      continue;
    }
    m = L.match(/^(Overfull|Underfull) \\[hv]box .*?(?:at lines? (\d+))?/);
    if (m) badboxes.push({ file: null, line: m[2] ? +m[2] : null, message: L.trim() });
  }
  // dedupe identical errors (file-line-error + "!" both appear sometimes)
  const seen = new Set();
  const uniq = errors.filter(e => { const k = `${e.line}|${e.message}`; if (seen.has(k)) return false; seen.add(k); return true; });
  return { errors: uniq, warnings, badboxes };
}

const TEX_ENV = () => ({ ...ENV, max_print_line: '10000', error_line: '254', half_error_line: '238' });
const COMPILE_TIMEOUT = 180000;

// latexmk drives the whole build (macOS/Linux). done(code, output)
function latexmk(proj, cfg, done) {
  const flag = { pdflatex: '-pdf', xelatex: '-xelatex', lualatex: '-lualatex' }[cfg.engine] || '-pdf';
  const args = [flag, '-f', '-g', '-interaction=nonstopmode', '-file-line-error', '-synctex=1', `-outdir=${BUILD}`, cfg.main];
  const child = spawn('latexmk', args, { cwd: proj, env: TEX_ENV(), stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', d => { out += d; });
  child.stderr.on('data', d => { out += d; });
  const timer = setTimeout(() => child.kill('SIGKILL'), COMPILE_TIMEOUT);
  child.on('error', e => { out += `\n${e.message}\n`; });
  child.on('close', code => { clearTimeout(timer); done(code ?? 1, out); });
}

// Windows: latexmk needs Perl, which Smart App Control may block (unsigned DLLs). Run the signed MiKTeX/TeX Live
// binaries directly instead: engine → bibtex/biber/makeindex when needed → rerun until references settle.
function texLoop(proj, cfg, done) {
  const engine = { pdflatex: 'pdflatex', xelatex: 'xelatex', lualatex: 'lualatex' }[cfg.engine] || 'pdflatex';
  const name = path.basename(cfg.main.replace(/\.tex$/, ''));
  const outDir = path.join(proj, BUILD);
  const at = ext => path.join(outDir, name + ext);
  const deadline = Date.now() + COMPILE_TIMEOUT;
  let out = '';
  const step = (cmd, args) => new Promise(resolve => {
    out += `\n=== ${cmd} ${args.join(' ')}\n`;
    const child = spawn(cmd, args, { cwd: proj, env: TEX_ENV(), stdio: ['ignore', 'pipe', 'pipe'] }); // closed stdin: TeX/MiKTeX must never wait for input
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { out += d; });
    const timer = setTimeout(() => child.kill('SIGKILL'), Math.max(1000, deadline - Date.now()));
    child.on('error', e => { out += `${e.message}\n`; });
    child.on('close', code => { clearTimeout(timer); resolve(code ?? 1); });
  });
  const read = async f => { try { return await fsp.readFile(f, 'latin1'); } catch { return ''; } };
  const tex = () => step(engine, ['-interaction=nonstopmode', '-file-line-error', '-synctex=1', `-output-directory=${BUILD}`, cfg.main]);
  (async () => {
    await fsp.mkdir(outDir, { recursive: true });
    // subfolders of \include'd files must exist in the output dir for their .aux files
    for (const f of await listFiles(proj)) if (f.dir && !f.path.startsWith(BUILD)) await fsp.mkdir(path.join(outDir, f.path), { recursive: true }).catch(() => {});
    let code = await tex();
    const aux = await read(at('.aux'));
    let extra = false;
    if (fs.existsSync(at('.bcf'))) { await step('biber', [`--input-directory=${BUILD}`, `--output-directory=${BUILD}`, name]); extra = true; }
    else if (/\\bibdata\{/.test(aux)) { await step('bibtex', [path.join(BUILD, name)]); extra = true; }
    if (fs.existsSync(at('.idx'))) { await step('makeindex', ['-o', at('.ind'), at('.idx')]); extra = true; }
    const rerun = log => /Rerun to get|Label\(s\) may have changed|Please \(?re\)?run/i.test(log);
    for (let i = 0; i < 4 && Date.now() < deadline; i++) {
      if (!extra && !rerun(await read(at('.log')))) break;
      extra = false;
      code = await tex();
    }
    done(code, out);
  })().catch(e => done(1, out + `\n${e.message}\n`));
}

async function compile(r) {
  if (r.compiling) { r.pending = true; return; }
  r.compiling = true; r.pending = false;
  const cfg = await readCfg(r.proj);
  const t0 = Date.now();
  broadcast(r, { type: 'compile', status: 'running' });
  (IS_WIN ? texLoop : latexmk)(r.proj, cfg, async (code, out) => {
    const base = cfg.main.replace(/\.tex$/, '');
    const logPath = path.join(r.proj, BUILD, path.basename(base) + '.log');
    let log = '';
    try { log = await fsp.readFile(logPath, 'latin1'); } catch {}
    const parsed = parseLog(log, r.proj);
    for (const e of parsed.errors) if (!e.file) e.file = cfg.main;
    const pdf = path.join(r.proj, BUILD, path.basename(base) + '.pdf');
    const hasPdf = fs.existsSync(pdf);
    r.last = { status: parsed.errors.length ? 'error' : (code === 0 ? 'ok' : (hasPdf ? 'warn' : 'error')), ms: Date.now() - t0, ...parsed, log, latexmk: out.slice(-20000), pdfMtime: hasPdf ? fs.statSync(pdf).mtimeMs : 0, main: cfg.main };
    r.compiling = false;
    broadcast(r, { type: 'compile', ...r.last, log: undefined, latexmk: undefined });
    if (r.pending) compile(r);
  });
}

function pdfPath(proj, cfg) { return path.join(proj, BUILD, path.basename(cfg.main.replace(/\.tex$/, '')) + '.pdf'); }

function run(cmd, args, opts = {}) {
  return new Promise(resolve => {
    execFile(cmd, args, { env: { ...ENV, GIT_TERMINAL_PROMPT: '0', ...(opts.env || {}) }, cwd: opts.cwd, maxBuffer: 20 * 1024 * 1024, timeout: opts.timeout || 120000, input: opts.input },
      (err, stdout, stderr) => resolve({ code: err ? (err.code ?? 1) : 0, stdout: String(stdout), stderr: String(stderr) }));
  });
}
function runInput(cmd, args, input, opts = {}) {
  return new Promise(resolve => {
    const c = spawn(cmd, args, { env: { ...ENV, GIT_TERMINAL_PROMPT: '0' }, cwd: opts.cwd });
    let o = '', e = '';
    c.on('error', err => resolve({ code: 1, stdout: o, stderr: e + err.message })); // e.g. binary not found: don't crash the server
    c.stdin.on('error', () => {});
    c.stdout.on('data', d => o += d); c.stderr.on('data', d => e += d);
    c.on('close', code => resolve({ code, stdout: o, stderr: e }));
    c.stdin.end(input);
  });
}

// ---------- version history: a private shadow git repo per project (~/.latex-studio/history/<hash>.git) ----------
// Never touches the project's own .git / Overleaf. Snapshots are taken around every Claude turn, after the user's own
// edits go quiet, before undo/restore and on Commit, so any two points can be diffed later. Memos are included.
const HIST_DIR = path.join(STATE_DIR, 'history');
const histGit = proj => path.join(HIST_DIR, crypto.createHash('sha1').update(proj).digest('hex').slice(0, 16) + '.git');
function hgit(proj, args, opts = {}) {
  return run('git', ['--git-dir', histGit(proj), '--work-tree', proj, '-c', 'core.quotepath=off', '-c', 'user.name=LaTeX Studio', '-c', 'user.email=studio@localhost', ...args], { cwd: proj, ...opts });
}
const histQ = new Map();   // per-project serial queue
function histRun(proj, fn) { const p = (histQ.get(proj) || Promise.resolve()).then(fn, fn); histQ.set(proj, p.catch(() => {})); return p; }
async function histInit(proj) {
  const gd = histGit(proj);
  if (fs.existsSync(path.join(gd, 'HEAD'))) return;
  fs.mkdirSync(HIST_DIR, { recursive: true });
  await run('git', ['init', '--bare', '-q', gd]);
  await run('git', ['--git-dir', gd, 'config', 'core.bare', 'false']);
  fs.mkdirSync(path.join(gd, 'info'), { recursive: true });
  // build output, latexmk junk and big binaries stay out; the memo file stays in (it is excluded from the project's git)
  fs.writeFileSync(path.join(gd, 'info', 'exclude'), ['.git/', `${BUILD}/`, 'node_modules/', '.DS_Store', CFG, '*.aux', '*.log', '*.fls', '*.fdb_latexmk', '*.synctex.gz', '*.out', '*.bbl', '*.blg', '*.toc', '*.pdf', '*.zip', '*.mp4', '*.mov'].join('\n') + '\n');
}
// snapshot the project if anything changed since the last one; returns the new commit hash (or null)
function checkpoint(proj, label, meta = {}) {
  return histRun(proj, async () => {
    await histInit(proj);
    await hgit(proj, ['add', '-A', '.']);
    await hgit(proj, ['add', '-f', '--', NOTES]).catch(() => {});
    const head = (await hgit(proj, ['rev-parse', '-q', '--verify', 'HEAD'])).code === 0;
    if (head && (await hgit(proj, ['diff', '--cached', '--quiet'])).code === 0) return null;
    if (head && meta.kind === 'manual') {
      const changed = (await hgit(proj, ['diff', '--cached', '--name-only'])).stdout.trim().split('\n').filter(Boolean);
      if (changed.length === 1 && changed[0] === NOTES) {
        // memo boxes re-anchored after a recompile (rects/ctx/quote/page) is not worth a version; real memo edits are
        const strip = t => { try { return JSON.stringify((JSON.parse(t).notes || []).map(({ rects, ctx, quote, page, source, ...n }) => n)); } catch { return t; } };
        const before = (await hgit(proj, ['show', `HEAD:${NOTES}`])).stdout, after = await fsp.readFile(path.join(proj, NOTES), 'utf8').catch(() => '');
        if (strip(before) === strip(after)) return null;
        label = tr('Memo changed', '메모 변경');
      }
    }
    const body = JSON.stringify(meta);
    const r = await hgit(proj, ['commit', '-q', '--no-verify', '-m', String(label).replace(/\s+/g, ' ').slice(0, 200), '-m', body]);
    if (r.code) return null;
    const h = (await hgit(proj, ['rev-parse', 'HEAD'])).stdout.trim();
    const rr = projects.get(proj); if (rr) broadcast(rr, { type: 'versions' });
    return h;
  });
}
// the user's own typing: one snapshot after 90s of quiet
const idleT = new Map();
function checkpointSoon(proj) {
  clearTimeout(idleT.get(proj));
  idleT.set(proj, setTimeout(() => { idleT.delete(proj); checkpoint(proj, tr('Manual edit', '직접 수정'), { kind: 'manual' }); }, 90000));
}
async function flushManual(proj) { if (idleT.has(proj)) { clearTimeout(idleT.get(proj)); idleT.delete(proj); } return checkpoint(proj, tr('Manual edit', '직접 수정'), { kind: 'manual' }); }
const validRev = h => typeof h === 'string' && /^[0-9a-f]{7,40}$/.test(h);
async function listVersions(proj, limit = 300) {
  await histInit(proj);
  const r = await hgit(proj, ['log', `-n${limit}`, '--format=%x1e%H%x1f%ct%x1f%s%x1f%b%x1f', '--name-status', '--no-renames']);
  if (r.code) return [];
  return r.stdout.split('\x1e').filter(Boolean).map(chunk => {
    const [h, t, subj, body, rest = ''] = chunk.split('\x1f');
    let meta = {}; try { meta = JSON.parse(body.trim() || '{}'); } catch {}
    const files = rest.trim().split('\n').filter(Boolean).map(l => { const [st, ...f] = l.split('\t'); return { st, f: f.join('\t') }; });
    return { h, t: +t * 1000, label: subj, meta, files };
  });
}
// changed files between two snapshots ("" = the one before `to`); text files come with both versions for a word diff
async function diffVersions(proj, from, to) {
  if (!validRev(to)) throw new Error('bad version');
  if (!from) { const p = await hgit(proj, ['rev-parse', '-q', '--verify', to + '^']); from = p.code ? null : p.stdout.trim(); }
  else if (!validRev(from)) throw new Error('bad version');
  const ns = from ? await hgit(proj, ['diff', '--name-status', '--no-renames', from, to]) : await hgit(proj, ['show', '--format=', '--name-status', '--no-renames', to]);
  const out = [];
  for (const l of ns.stdout.trim().split('\n').filter(Boolean)) {
    const [st, ...ff] = l.split('\t'); const f = ff.join('\t');
    const text = TEXT_EXT.has(path.extname(f).toLowerCase()) || f === NOTES;
    const get = async rev => { if (!rev) return null; const r = await hgit(proj, ['show', `${rev}:${f}`]); return r.code ? null : r.stdout; };
    out.push({ f, st, text, old: text ? await get(from) : null, new: text ? await get(to) : null });
  }
  return { from, to, files: out };
}

// ---------- claude ----------
let KEEP_API_KEY = false; // true only when there is no subscription login but ANTHROPIC_API_KEY is set
function claudeEnv() {
  const env = { ...ENV };
  for (const k of Object.keys(env)) if (k === 'CLAUDECODE' || k.startsWith('CLAUDE_CODE_')) delete env[k];
  if (!KEEP_API_KEY) delete env.ANTHROPIC_API_KEY; // prefer the logged-in subscription over a stray key (see /api/claude/status)
  return env;
}
function claudeBin() {
  for (const p of [path.join(os.homedir(), IS_WIN ? '.local/bin/claude.exe' : '.local/bin/claude'), '/opt/homebrew/bin/claude', '/usr/local/bin/claude']) if (fs.existsSync(p)) return p;
  return 'claude';
}

async function snapshotProject(proj) {
  const snap = new Map();
  for (const f of await listFiles(proj)) {
    if (f.dir || !f.text) continue;
    try {
      const abs = path.join(proj, f.path);
      if ((await fsp.stat(abs)).size > 2 * 1024 * 1024) continue;
      snap.set(f.path, await fsp.readFile(abs, 'utf8'));
    } catch {}
  }
  return snap;
}

function spawnClaude(r, { args, onEvent, onDone, input }) {
  const child = spawn(claudeBin(), args, { cwd: r.proj, env: claudeEnv() });
  let buf = '', err = '';
  child.stdout.on('data', d => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line) continue;
      try { onEvent(JSON.parse(line)); } catch {}
    }
  });
  child.stderr.on('data', d => { err += d; });
  let finished = false;
  const finish = (code, e) => { if (!finished) { finished = true; onDone(code, e); } };
  child.on('error', e => finish(1, err + e.message)); // e.g. claude not installed: report instead of crashing the server
  child.stdin.on('error', () => {});
  child.on('close', code => finish(code, err));
  child.stdin.end(input);
  return child;
}

const CHAT_SYS = `You are embedded in "LaTeX Studio", a local Overleaf-like LaTeX editor. The working directory is the user's LaTeX project.
- Edit project files directly with the Edit/Write tools when asked to change the document; the editor reloads changed files and recompiles automatically, so do NOT try to compile yourself.
- Make focused, minimal edits; preserve the author's macros, style and voice. Never touch the ${BUILD}/ directory.
- When you mention a place in the document, cite it so the editor can link it: path/file.tex:LINE (or path/file.tex:START-END) with real line numbers from the file (read it first), p.N for a PDF page, and #N for a memo. The user clicks these to jump there, so use them generously when explaining what you changed or what you found.
- Keep chat replies short. Reply in the language the user writes in (Korean or English). Use LaTeX in the document; plain prose in chat.
- The user can highlight text in the PDF viewer and attach memos. They are stored in ${NOTES} in the project root: {"notes":[{id, num, page, quote (highlighted PDF text), note (the user's memo), source:{file,line} (approximate, via SyncTeX), resolved, created}]}. Each memo has a user-facing number "num": "#3", "메모 3", "3번 메모" all mean the memo with num 3 (not the array index). Refer to memos as #num in replies. When the user mentions memos/notes/메모/하이라이트, read that file; locate the passage by the quote text (line numbers are approximate). After addressing a memo, set "resolved": true in that file (keep valid JSON). Never remove memos from the array; to delete one when asked, set "archived": true instead. Ignore archived memos unless the user asks about them. The viewer reloads it automatically.`;

function editorContext(ctx = {}) {
  const parts = [];
  if (ctx.file) parts.push(`Currently open file: ${ctx.file}${ctx.line ? ` (cursor at line ${ctx.line})` : ''}`);
  if (ctx.selection) parts.push(`Selected text (lines ${ctx.selFrom}-${ctx.selTo}):\n<<<\n${ctx.selection}\n>>>`);
  if (ctx.notes?.length) parts.push(`PDF memos the user attached (also in ${NOTES}):\n${ctx.notes.map(n => `- memo #${n.num ?? '?'} (id ${n.id}) p.${n.page}${n.source ? ` ~${n.source.file}:${n.source.line}` : ''}${n.resolved ? ' (resolved)' : ''}\n    highlighted: "${String(n.quote || '').slice(0, 600)}"\n    memo: ${n.note || '(empty)'}`).join('\n')}`);
  if (ctx.errors?.length) parts.push(`Latest compile errors:\n${ctx.errors.slice(0, 15).map(e => `${e.file}:${e.line ?? '?'}: ${e.message}${e.context ? `\n    ${e.context.replace(/\n/g, '\n    ')}` : ''}`).join('\n')}`);
  return parts.length ? `[Editor context]\n${parts.join('\n\n')}\n\n` : '';
}

// ---------- chat sessions (several may run at once; each has a colour, a transcript and its own edit log) ----------
function chatDir(proj) { return path.join(CHATS_DIR, crypto.createHash('sha1').update(proj).digest('hex').slice(0, 16)); }
const convFile = (proj, id) => path.join(chatDir(proj), id + '.json');
// ---------- Claude instructions & memory (kept OUTSIDE the paper folder, so they never end up in its git repo) ----------
// ~/.latex-studio/claude/CLAUDE.md            all papers
// ~/.latex-studio/claude/<hash>/CLAUDE.md     this paper
// <claude config>/projects/<cwd-slug>/memory/  Claude Code's own auto memory for this paper (it reads/writes it itself)
const CLAUDE_STORE = path.join(STATE_DIR, 'claude');
const claudeHome = () => process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
const projHash = proj => crypto.createHash('sha1').update(proj).digest('hex').slice(0, 16);
const paperDoc = proj => path.join(CLAUDE_STORE, projHash(proj), 'CLAUDE.md');
const globalDoc = () => path.join(CLAUDE_STORE, 'CLAUDE.md');
function memDir(proj) { let p = proj; try { p = fs.realpathSync(proj); } catch {} return path.join(claudeHome(), 'projects', p.replace(/[^A-Za-z0-9]/g, '-'), 'memory'); }
const validMem = f => typeof f === 'string' && /^[\w.\-]{1,80}\.md$/.test(f) && !f.startsWith('.');
function claudeDocPath(proj, key) {
  if (key === 'paper') return paperDoc(proj);
  if (key === 'global') return globalDoc();
  if (typeof key === 'string' && key.startsWith('mem:') && validMem(key.slice(4))) return path.join(memDir(proj), key.slice(4));
  return null;
}
const readText = f => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };
// system prompt for chat sessions: the base prompt + both instruction files (re-read on every turn, so edits apply immediately)
function chatSystem(proj) {
  const g = readText(globalDoc()).trim(), pp = readText(paperDoc(proj)).trim();
  let sys = CHAT_SYS + `\n\nThe user's standing instructions for LaTeX Studio live outside the repository (never commit or copy them into it):
- ${globalDoc()} (all papers)
- ${paperDoc(proj)} (this paper)
If the user asks you to remember a rule or preference for this paper (or for all papers), edit the matching file (create it if missing).`;
  if (g) sys += `\n\n# Instructions for all papers (${globalDoc()})\n${g}`;
  if (pp) sys += `\n\n# Instructions for this paper (${paperDoc(proj)})\n${pp}`;
  return sys;
}

const validId = id => typeof id === 'string' && /^[a-z0-9]{6,32}$/.test(id);
function readConv(proj, id) { try { return validId(id) ? JSON.parse(fs.readFileSync(convFile(proj, id), 'utf8')) : null; } catch { return null; } }
// when Claude last finished answering (the last 'done' event), falling back to the last save
function repliedAt(c) {
  for (let i = (c.events || []).length - 1; i >= 0; i--) if (c.events[i].kind === 'done' && c.events[i].t) return new Date(c.events[i].t).toISOString();
  return c.updated || c.created;
}
function listConvs(proj) {
  let names = []; try { names = fs.readdirSync(chatDir(proj)).filter(f => f.endsWith('.json')); } catch {}
  return names.map(f => readConv(proj, f.slice(0, -5))).filter(Boolean)
    .map(c => ({ id: c.id, title: c.title, created: c.created, updated: c.updated, replied: repliedAt(c), color: c.color, turns: c.events.filter(e => e.kind === 'start').length }))
    .sort((a, b) => (b.updated || '').localeCompare(a.updated || ''));
}
function latestConv(proj) { const l = listConvs(proj)[0]; return l ? readConv(proj, l.id) : null; }
function saveConv(s) {
  s.conv.updated = new Date().toISOString(); s.conv.session = s.session; s.conv.lastEdits = s.edits; s.conv.queue = s.queue;
  fs.mkdirSync(path.dirname(s.file), { recursive: true });
  fs.writeFile(s.file, JSON.stringify(s.conv), () => {});
}
const SESS_COLORS = 8;
function freeColor(r, except) {
  const used = new Set([...r.sess.values()].filter(x => x.live && x !== except).map(x => x.conv.color));
  for (let i = 0; i < SESS_COLORS; i++) if (!used.has(i)) return i;
  return Math.floor(Math.random() * SESS_COLORS);
}
function sessFrom(r, conv) {
  const s = { conv, file: convFile(r.proj, conv.id), session: conv.session || null, child: null, snapshot: null, edits: conv.lastEdits || [], queue: conv.queue || [], paused: !!conv.queue?.length, changed: [], activity: null, live: false, concurrent: false, thinkT: null };
  r.sess.set(conv.id, s); return s;
}
function sessOf(r, id) { return r.sess.get(id) || (validId(id) && (c => c && sessFrom(r, c))(readConv(r.proj, id))) || null; }
function makeLive(r, s) {
  if (s.live) return;
  delete s.conv.closed;
  if (s.conv.color == null || [...r.sess.values()].some(x => x !== s && x.live && x.conv.color === s.conv.color)) s.conv.color = freeColor(r, s);
  s.live = true; s.conv.live = true;
}
const clip = (v, n = 60000) => typeof v === 'string' && v.length > n ? v.slice(0, n) : v;
function sessSummary(s) {
  return { id: s.conv.id, title: s.conv.title, color: s.conv.color, running: !!s.child, activity: s.activity, updated: s.conv.updated, replied: repliedAt(s.conv), changed: s.changed, paused: !!s.paused,
    queue: s.queue.map(q => ({ id: q.qid, prompt: clip(q.prompt, 400), images: (q.images || []).length })),
    edits: s.edits.filter(e => !e.failed && !e.undone).map(e => ({ i: e.i, tool: e.tool, file: e.file, old: clip(e.old), new: clip(e.new) })) };
}
function broadcastSessions(r) {
  clearTimeout(r.sessT);
  r.sessT = setTimeout(() => broadcast(r, { type: 'sessions', list: [...r.sess.values()].filter(x => x.live).map(sessSummary) }), 40);
}
const EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
const validModel = m => typeof m === 'string' && /^[a-z0-9][a-z0-9.\-\[\]]{1,60}$/i.test(m);
function modelArgs(args, msg) {
  if (validModel(msg.model)) args.push('--model', msg.model);
  if (EFFORTS.has(msg.effort)) args.push('--effort', msg.effort);
}
const IMG_MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };
const validImg = f => typeof f === 'string' && /^[a-z0-9]{6,40}\.(png|jpe?g|gif|webp)$/.test(f);
const convView = (s) => s ? { id: s.conv.id, title: s.conv.title, color: s.conv.color, events: s.conv.events, running: !!s.child } : null;
// broadcast a chat event (tagged with its session) and append it to that transcript (deltas merged into one text event)
function chatEmit(r, s, m) {
  broadcast(r, { type: 'claude', conv: s.conv.id, ...m });
  const ev = s.conv.events;
  if (m.kind === 'text_start') ev.push({ kind: 'text', text: '' });
  else if (m.kind === 'delta') { const L = ev[ev.length - 1]; if (L?.kind === 'text') L.text += m.text; else ev.push({ kind: 'text', text: m.text }); }
  else { const { nonce, ...rest } = m; ev.push({ ...rest, t: Date.now() }); }
}
function relInProj(proj, p) {
  if (typeof p !== 'string') return null;
  const rel = path.relative(proj, path.resolve(proj, p));
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.split(path.sep).join('/') : null;
}
// keep an exact log of what this session changed, so its edits can be shown, located and reverted independently of other sessions
function recordTool(r, s, c) {
  const inp = c.input || {}, rel = relInProj(r.proj, inp.file_path);
  if (c.name === 'Read' && rel) s.activity = { kind: 'read', file: rel, line: +inp.offset || 1 };
  else if ((c.name === 'Edit' || c.name === 'MultiEdit') && rel) {
    for (const e of c.name === 'Edit' ? [inp] : (inp.edits || [])) s.edits.push({ i: s.edits.length, id: c.id, tool: 'Edit', file: rel, old: e.old_string ?? '', new: e.new_string ?? '', all: !!e.replace_all });
    s.activity = { kind: 'edit', file: rel, i: s.edits.length - 1 };
  } else if (c.name === 'Write' && rel) {
    s.edits.push({ i: s.edits.length, id: c.id, tool: 'Write', file: rel, old: s.snapshot?.has(rel) ? s.snapshot.get(rel) : null, new: inp.content ?? '' });
    s.activity = { kind: 'edit', file: rel, i: s.edits.length - 1 };
  } else s.activity = { kind: 'tool', name: c.name, detail: String(inp.description || inp.pattern || inp.command || inp.query || inp.url || '').slice(0, 80) };
}

// ---------- session titles: quick heuristic first, then a short title from haiku in the background (user renames win)
function roughTitle(p) {
  let t = String(p || '').replace(/\[Editor context\][\s\S]*$/, '').replace(/\s+/g, ' ').trim();
  t = t.replace(/^(please|pls|could you|can you|좀|혹시)\s+/i, '');
  const first = t.split(/(?<=[.?!。])\s|\n/)[0] || t;
  return (first.length > 40 ? first.slice(0, 38).replace(/\s+\S*$/, '') + '…' : first) || tr('New chat', '새 대화');
}
function nameSession(r, s, prompt) {
  const p = String(prompt || '').slice(0, 1500);
  if (p.trim().length < 4) return;
  const ko = /[가-힣]/.test(p.replace(/\[Editor context\][\s\S]*$/, ''));
  const ask = `Name this chat with a short, specific title (2-5 words), like a tab label. It is one of several parallel chats about the same LaTeX paper, so generic words (LaTeX, 논문, paper, 편집, 수정, edit, 요청, request) don't distinguish it: name the concrete subject instead (section, memo, figure, claim, citation...). ${ko ? 'Write the title in Korean (keep technical terms as written). Examples: "결론 기여 강조", "수렴 조건 설명", "Table 2 booktabs 변환".' : 'Write the title in English. Examples: "Abstract speed claim", "Conclusion contributions", "Table 2 booktabs".'} No quotes, no trailing punctuation, no emoji. Output only the title.\n\nRequest:\n${p}`;
  let out = '';
  const child = spawn(claudeBin(), ['-p', '--model', 'haiku', '--tools', '', '--no-session-persistence', '--output-format', 'json', ask], { cwd: os.tmpdir(), env: claudeEnv() });
  child.stdout.on('data', d => { out += d; });
  child.on('error', () => {});
  const timer = setTimeout(() => child.kill('SIGTERM'), 30000);
  child.on('close', () => {
    clearTimeout(timer);
    let t = ''; try { t = String(JSON.parse(out).result || ''); } catch { return; }
    t = t.split('\n')[0].replace(/^["'“”‘’`*#\s]+|["'“”‘’`*.\s。]+$/g, '').replace(/^(title|제목)\s*[:：]\s*/i, '').replace(/^[ㄱ-ㅎㅏ-ㅣ]+(?=\S)/, '').trim().slice(0, 60);
    if (!t || !s.conv.autoTitle) return;
    s.conv.title = t; saveConv(s); broadcastSessions(r);
  });
  child.stdin.end();
}

async function startChat(r, ws, msg) {
  const fail = text => { const m = { type: 'claude', conv: msg.conv || null, nonce: msg.nonce, kind: 'error', text }; if (ws?.readyState === 1) ws.send(JSON.stringify(m)); else broadcast(r, m); };
  let s = msg.conv ? sessOf(r, msg.conv) : null;
  if (!SETTINGS.claudeConfirmed) return fail(tr('Check your Claude account in the right pane first.', '먼저 오른쪽 패널에서 Claude 계정을 확인하세요.'));
  if (msg.conv && !s) return fail(tr('Chat not found.', '대화를 찾을 수 없습니다.'));
  // busy → queue it (runs when the current turn ends); "now" puts it first and interrupts the current turn
  if (s?.child || s?.starting) {
    const item = { qid: crypto.randomBytes(4).toString('hex'), prompt: String(msg.prompt || ''), context: msg.context, images: msg.images, model: msg.model, effort: msg.effort };
    if (msg.now) s.queue.unshift(item); else s.queue.push(item);
    saveConv(s); broadcastSessions(r);
    if (msg.now) interruptFor(s);
    return;
  }
  if (!s) { s = sessFrom(r, { id: Date.now().toString(36) + crypto.randomBytes(3).toString('hex'), proj: r.proj, title: roughTitle(msg.prompt), autoTitle: true, created: new Date().toISOString(), events: [] }); nameSession(r, s, msg.prompt); }
  s.starting = true;
  makeLive(r, s);
  await flushManual(r.proj).catch(() => {});   // the user's own edits so far get their own version
  s.snapshot = await snapshotProject(r.proj);
  s.edits = []; s.changed = []; s.concurrent = false; s.activity = { kind: 'start' };
  for (const o of r.sess.values()) if (o !== s && o.child) { o.concurrent = true; s.concurrent = true; }
  const imgs = (Array.isArray(msg.images) ? msg.images : []).filter(validImg).slice(0, 10)
    .map(f => ({ f, abs: path.join(chatDir(r.proj), 'img', f) })).filter(x => fs.existsSync(x.abs));
  let prompt = (msg.interrupted ? '[I interrupted your previous reply to send this message right away.]\n\n' : '') + editorContext(msg.context) + msg.prompt;
  if (imgs.length) prompt += `\n\n[The user attached ${imgs.length} image(s), shown above. Files on disk (copy into the project, e.g. figures/, if asked to use one in the paper): ${imgs.map(x => x.abs).join(', ')}]`;
  const others = [...r.sess.values()].filter(o => o !== s && o.child);
  if (others.length) prompt += `\n\n[Note: ${others.length} other Claude session(s) are editing this project at the same time (${others.map(o => `"${o.conv.title.slice(0, 40)}"`).join(', ')}). Re-read a file right before editing it and keep edits local, so you don't overwrite their changes.]`;
  const content = [...imgs.map(x => ({ type: 'image', source: { type: 'base64', media_type: IMG_MIME[path.extname(x.f).slice(1)], data: fs.readFileSync(x.abs).toString('base64') } })), { type: 'text', text: prompt }];
  const input = JSON.stringify({ type: 'user', message: { role: 'user', content } }) + '\n';
  fs.mkdirSync(path.dirname(paperDoc(r.proj)), { recursive: true });
  const sys = chatSystem(r.proj);
  const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
    ...(SETTINGS.permissionMode === 'bypassPermissions' ? ['--dangerously-skip-permissions'] : ['--permission-mode', 'acceptEdits']),
    '--append-system-prompt', sys, '--add-dir', CLAUDE_STORE];
  modelArgs(args, msg);
  if (s.session) args.push('--resume', s.session);
  s.lastPrompt = msg.prompt; s.paused = false;
  chatEmit(r, s, { kind: 'start', prompt: msg.prompt, nonce: msg.nonce, color: s.conv.color, images: imgs.length ? imgs.map(x => x.f) : undefined,
    sent: { text: prompt, args: args.filter(a => a !== sys).map(a => a === '--append-system-prompt' ? '--append-system-prompt <CHAT_SYS>' : a), images: imgs.length } });
  saveConv(s); broadcastSessions(r);
  s.starting = false;
  s.child = spawnClaude(r, {
    args, input,
    onEvent: ev => {
      if (ev.type === 'system' && ev.subtype === 'init') { s.session = ev.session_id; chatEmit(r, s, { kind: 'model', model: ev.model, effort: EFFORTS.has(msg.effort) ? msg.effort : null }); }
      else if (ev.type === 'stream_event') {
        const e = ev.event;
        if (e?.type === 'content_block_start' && e.content_block?.type === 'thinking') { s.thinkT = Date.now(); s.thinkIdx = e.index; s.activity = { kind: 'thinking' }; chatEmit(r, s, { kind: 'thinking' }); broadcastSessions(r); }
        else if (e?.type === 'content_block_stop' && s.thinkT && e.index === s.thinkIdx) { chatEmit(r, s, { kind: 'thinking_end', ms: Date.now() - s.thinkT }); s.thinkT = null; }
        if (e?.type === 'content_block_delta' && e.delta?.type === 'text_delta') chatEmit(r, s, { kind: 'delta', text: e.delta.text });
        else if (e?.type === 'content_block_start' && e.content_block?.type === 'text') { s.activity = { kind: 'writing' }; chatEmit(r, s, { kind: 'text_start' }); broadcastSessions(r); }
      } else if (ev.type === 'assistant') {
        for (const c of ev.message?.content || []) if (c.type === 'tool_use') { recordTool(r, s, c); chatEmit(r, s, { kind: 'tool', id: c.id, name: c.name, input: trimInput(c.input) }); broadcastSessions(r); }
      } else if (ev.type === 'user') {
        for (const c of ev.message?.content || []) {
          if (c.type !== 'tool_result') continue;
          if (c.is_error) { for (const e of s.edits) if (e.id === c.tool_use_id) e.failed = true; broadcastSessions(r); }
          // the tool's output, so the chat can show it under the call (capped: transcripts are kept on disk)
          const out = typeof c.content === 'string' ? c.content : (Array.isArray(c.content) ? c.content.filter(x => x?.type === 'text').map(x => x.text).join('\n') : '');
          chatEmit(r, s, { kind: 'tool_out', id: c.tool_use_id, text: out.length > 3000 ? out.slice(0, 3000) + '\n…' : out, isError: !!c.is_error });
        }
      } else if (ev.type === 'result') {
        s.session = ev.session_id || s.session;
        chatEmit(r, s, { kind: 'result', isError: ev.is_error, text: ev.is_error ? ev.result : undefined, cost: ev.total_cost_usd, ms: ev.duration_ms });
      }
    },
    onDone: async (code, err) => {
      s.child = null; s.activity = null;
      s.changed = await changedFiles(r, s);
      if (code && /No conversation found/i.test(err)) { s.session = null; err += tr('\n(The previous Claude session was not found; the next message starts a fresh one.)', '\n(이전 세션을 찾을 수 없어 다음 메시지부터 새 세션으로 이어집니다.)'); }
      if (s.changed.length) checkpoint(r.proj, `Claude · ${s.conv.title}`, { kind: 'claude', conv: s.conv.id, prompt: String(s.lastPrompt || '').slice(0, 300), files: s.changed }).catch(() => {});
      const stopped = !!(s.interrupting || s.userStopped);
      chatEmit(r, s, { kind: 'done', code: stopped ? 0 : code, err: code && !stopped ? err.slice(-2000) : undefined, changed: s.changed, stopped: stopped ? (s.interrupting ? 'interrupt' : 'stop') : undefined });
      saveConv(s); broadcastSessions(r);
      if (s.changed.some(f => /\.(tex|bib|sty|cls|bst)$/.test(f)) && (await readCfg(r.proj)).autoCompile) compile(r);
      // next queued message: sent automatically unless the user pressed Stop (then the queue waits for "send now")
      const interrupted = s.interrupting; s.interrupting = false;
      if (s.userStopped && !interrupted) { s.userStopped = false; if (s.queue.length) { s.paused = true; broadcastSessions(r); } return; }
      s.userStopped = false;
      if (s.queue.length) drainQueue(r, s, interrupted);
    },
  });
}
function interruptFor(s) { if (s.child) { s.interrupting = true; s.child.kill('SIGTERM'); } }
function drainQueue(r, s, interrupted = false) {
  const next = s.queue.shift(); if (!next) return;
  s.paused = false; saveConv(s);
  startChat(r, null, { ...next, conv: s.conv.id, interrupted, nonce: undefined }).catch(e => console.error('chat', e));
}
function trimInput(input = {}) {
  const o = {};
  for (const [k, v] of Object.entries(input)) o[k] = typeof v === 'string' && v.length > 4000 ? v.slice(0, 4000) + '…' : v;
  return o;
}
// files this session changed: its own Edit/Write log, plus (only if no other session ran meanwhile) anything else that differs from its snapshot, e.g. Bash edits
async function changedFiles(r, s) {
  const files = new Set(s.edits.filter(e => !e.failed).map(e => e.file));
  if (!s.concurrent && s.snapshot) {
    const now = await snapshotProject(r.proj);
    for (const [f, t] of now) if (s.snapshot.get(f) !== t) files.add(f);
    for (const f of s.snapshot.keys()) if (!now.has(f)) files.add(f);
  }
  return [...files];
}
// revert this session's last turn by reversing its own edits (so other sessions' edits to the same files survive)
async function undoSess(r, s) {
  const restored = new Set(), failed = new Set();
  const read = async f => { try { return await fsp.readFile(safeJoin(r.proj, f), 'utf8'); } catch { return null; } };
  for (const e of [...s.edits].reverse()) {
    if (e.failed || e.undone) continue;
    const abs = safeJoin(r.proj, e.file), cur = await read(e.file);
    if (e.tool === 'Write') {
      if (cur !== e.new) { failed.add(e.file); continue; }
      if (e.old == null) await fsp.rm(abs, { force: true }); else await fsp.writeFile(abs, e.old);
    } else {
      if (cur == null || !e.new || !cur.includes(e.new)) { failed.add(e.file); continue; }
      await fsp.writeFile(abs, e.all ? cur.split(e.new).join(e.old) : cur.replace(e.new, () => e.old));
    }
    e.undone = true; restored.add(e.file);
  }
  // changes made outside Edit/Write (e.g. Bash) — only restorable from the snapshot when no other session was active
  if (!s.concurrent && s.snapshot) for (const f of s.changed) {
    if (s.edits.some(e => e.file === f)) continue;
    const abs = safeJoin(r.proj, f);
    if (s.snapshot.has(f)) await fsp.writeFile(abs, s.snapshot.get(f)); else await fsp.rm(abs, { force: true });
    restored.add(f);
  }
  s.changed = []; saveConv(s);
  return { restored: [...restored], failed: [...failed].filter(f => !restored.has(f)) };
}

const INLINE_SYS = `You rewrite a fragment of a LaTeX document. Output ONLY the replacement LaTeX source for the selected fragment — no explanations, no markdown code fences, no surrounding quotes. Preserve commands, citations (\\cite), labels, refs, math and macros unless the instruction says otherwise. Keep the same language as the original unless asked to translate. Match the surrounding style. Preserve the original's leading/trailing newlines.`;

function startInline(r, ws, msg) {
  const id = msg.id;
  if (!SETTINGS.claudeConfirmed) { ws.readyState === 1 && ws.send(JSON.stringify({ type: 'inline', id, kind: 'done', code: 1, err: tr('Check your Claude account in the right pane first.', '먼저 오른쪽 패널에서 Claude 계정을 확인하세요.') })); return; }
  const prompt = `Instruction: ${msg.instruction}

File: ${msg.file}
--- context before ---
${msg.before || ''}
--- SELECTED FRAGMENT (rewrite this) ---
${msg.selection}
--- context after ---
${msg.after || ''}
---
Return only the rewritten fragment.`;
  const args = ['-p', prompt, '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--tools', '', '--system-prompt', INLINE_SYS];
  modelArgs(args, msg);
  const send = m => ws.readyState === 1 && ws.send(JSON.stringify({ type: 'inline', id, ...m }));
  let text = '';
  const child = spawnClaude(r, {
    args,
    onEvent: ev => {
      if (ev.type === 'stream_event' && ev.event?.type === 'content_block_delta' && ev.event.delta?.type === 'text_delta') { text += ev.event.delta.text; send({ kind: 'delta', text: ev.event.delta.text }); }
      else if (ev.type === 'result') { if (ev.is_error) send({ kind: 'error', text: ev.result }); else if (!text && ev.result) { text = ev.result; send({ kind: 'delta', text }); } }
    },
    onDone: (code, err) => { r.inline.delete(id); send({ kind: 'done', code, err: code ? err.slice(-1500) : undefined }); },
  });
  r.inline.set(id, child);
}

// ---------- git ----------
async function gitStatus(proj) {
  if (!fs.existsSync(path.join(proj, '.git'))) return { git: false };
  const st = await run('git', ['status', '--porcelain=v1', '-b'], { cwd: proj });
  const lines = st.stdout.split('\n').filter(Boolean);
  const head = lines[0] || '';
  const ahead = +(head.match(/ahead (\d+)/)?.[1] || 0), behind = +(head.match(/behind (\d+)/)?.[1] || 0);
  const remote = (await run('git', ['remote', 'get-url', 'origin'], { cwd: proj })).stdout.trim();
  return { git: true, branch: head.replace(/^## /, '').split('...')[0], dirty: lines.length - 1, ahead, behind, remote };
}
async function gitSync(proj, message) {
  const logs = [];
  const step = async (...a) => { const res = await run('git', a, { cwd: proj }); logs.push(`$ git ${a.join(' ')}\n${res.stdout}${res.stderr}`.trim()); return res; };
  await step('add', '-A');
  const diff = await run('git', ['diff', '--cached', '--quiet'], { cwd: proj });
  if (diff.code !== 0) await step('commit', '-m', message || `LaTeX Studio update ${new Date().toLocaleString('ko-KR')}`);
  const hasRemote = (await run('git', ['remote'], { cwd: proj })).stdout.trim();
  if (hasRemote) {
    const pull = await step('pull', '--rebase', '--autostash');
    if (pull.code !== 0) { await step('rebase', '--abort'); return { ok: false, log: logs.join('\n\n'), error: tr('pull failed (possible conflict). Check the log.', 'pull 실패 (충돌 가능성). 로그 확인 필요.') }; }
    const push = await step('push');
    if (push.code !== 0) return { ok: false, log: logs.join('\n\n'), error: tr('push failed', 'push 실패') };
  }
  return { ok: true, log: logs.join('\n\n') };
}

// ---------- http ----------
const app = express();
// ---------- local-only guard ----------
// The server can run Claude Code on this machine, so only this machine's own pages may talk to it:
// the Host header must be a loopback name (blocks DNS rebinding) and any Origin must be this server (blocks other websites).
const EXTRA_HOSTS = (process.env.LS_ALLOWED_HOSTS || '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
const hostOk = h => { h = String(h || '').toLowerCase(); const name = h.replace(/:\d+$/, ''); return ['127.0.0.1', 'localhost', '[::1]'].includes(name) || EXTRA_HOSTS.includes(h) || EXTRA_HOSTS.includes(name); };
const originOk = o => { if (!o) return true; try { return hostOk(new URL(o).host); } catch { return false; } };
app.use((req, res, next) => {
  if (!hostOk(req.headers.host)) return res.status(403).send('forbidden host');
  if (req.method !== 'GET' && req.method !== 'HEAD' && !originOk(req.headers.origin)) return res.status(403).send('forbidden origin');
  if (req.headers['sec-fetch-site'] === 'cross-site') return res.status(403).send('forbidden');
  next();
});
app.use(express.json({ limit: '20mb' }));
app.use(express.text({ limit: '20mb', type: 'text/plain' }));
app.use(express.static(path.join(__dirname, 'public')));

const wrap = fn => async (req, res) => {
  try { await fn(req, res); } catch (e) { res.status(400).json({ error: String(e.message || e) }); }
};
const projOf = req => { const p = allowedProject(req.query.p || req.body?.p); if (!p) throw new Error('unknown project'); return p; };

app.get('/api/settings', (req, res) => res.json(SETTINGS));
app.put('/api/settings', wrap(async (req, res) => res.json(saveSettings(req.body || {}))));

// Claude Code install / login / plan, for the check in the right pane (cached; ?refresh=1 re-checks)
let claudeStatusCache = null;
app.get('/api/claude/status', wrap(async (req, res) => {
  if (!req.query.refresh && claudeStatusCache && Date.now() - claudeStatusCache.t < 5 * 60e3) return res.json({ ...claudeStatusCache.v, settings: SETTINGS });
  const bin = claudeBin();
  const opt = { env: claudeEnv(), timeout: 30000 };
  const v = await new Promise(ok => execFile(bin, ['--version'], opt, (e, out) => ok(e ? null : String(out).trim())));
  let st = { installed: !!v, version: v };
  if (v) {
    const auth = () => new Promise(ok => execFile(bin, ['auth', 'status', '--json'], { ...opt, env: claudeEnv() }, (e, out) => { try { ok(JSON.parse(String(out || ''))); } catch { ok(null); } }));
    KEEP_API_KEY = false;
    let j = await auth();
    if (!j?.loggedIn && process.env.ANTHROPIC_API_KEY) { KEEP_API_KEY = true; j = await auth(); }
    st = { ...st, loggedIn: !!j?.loggedIn, authMethod: j?.authMethod || null, subscriptionType: j?.subscriptionType || null, planTier: j?.planTier || null, email: j?.email || null, apiProvider: j?.apiProvider || null };
  }
  claudeStatusCache = { t: Date.now(), v: st };
  res.json({ ...st, settings: SETTINGS });
}));

// folder browser for "open a local folder" (directories only)
app.get('/api/browse', wrap(async (req, res) => {
  const dir = path.resolve(String(req.query.dir || os.homedir()).replace(/^~(?=$|\/)/, os.homedir()));
  const ents = await fsp.readdir(dir, { withFileTypes: true });
  const dirs = ents.filter(e => (e.isDirectory() || e.isSymbolicLink()) && !e.name.startsWith('.')).map(e => e.name)
    .filter(n => { try { return fs.statSync(path.join(dir, n)).isDirectory(); } catch { return false; } }).sort((a, b) => a.localeCompare(b));
  const tex = ents.filter(e => e.isFile() && e.name.endsWith('.tex')).length;
  res.json({ dir, parent: path.dirname(dir) !== dir ? path.dirname(dir) : null, home: os.homedir(), dirs, tex, git: fs.existsSync(path.join(dir, '.git')) });
}));

app.get('/api/projects', wrap(async (req, res) => {
  const list = [];
  for (const e of await fsp.readdir(ROOT, { withFileTypes: true })) if (e.isDirectory() && !e.name.startsWith('.')) list.push(path.join(ROOT, e.name));
  for (const p of readRecent()) if (!list.includes(p) && fs.existsSync(p)) list.push(p);
  res.json({ root: ROOT, projects: list.map(p => ({ path: p, name: path.basename(p), git: fs.existsSync(path.join(p, '.git')) })) });
}));
app.post('/api/projects/open', wrap(async (req, res) => {
  const abs = path.resolve(req.body.path.replace(/^~(?=$|\/)/, os.homedir()));
  if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) throw new Error(tr('Folder not found: ', '폴더가 없습니다: ') + abs);
  writeRecent([abs, ...readRecent()]);
  res.json({ path: abs });
}));
app.post('/api/projects/new', wrap(async (req, res) => {
  const name = String(req.body.name || '').trim();
  if (!/^[\w.\- ]+$/.test(name)) throw new Error(tr('Use only letters, digits, space and -_. in the name', '이름에 영문/숫자/-_. 만 쓰세요'));
  const dir = path.join(ROOT, name);
  if (fs.existsSync(dir)) throw new Error(tr('Already exists', '이미 존재'));
  await fsp.mkdir(dir);
  await fsp.writeFile(path.join(dir, 'main.tex'), `\\documentclass{article}
\\usepackage[utf8]{inputenc}
\\usepackage{amsmath,amssymb,graphicx,hyperref}

\\title{${name}}
\\author{}
\\date{\\today}

\\begin{document}
\\maketitle

\\section{Introduction}
Hello, \\LaTeX!

\\end{document}
`);
  await run('git', ['init', '-q'], { cwd: dir });
  res.json({ path: dir });
}));
app.post('/api/git/clone', wrap(async (req, res) => {
  const url = String(req.body.url || '').trim();
  const token = String(req.body.token || '').trim();
  if (!/^(https:\/\/\S+|git@[\w.-]+:\S+|ssh:\/\/\S+)$/.test(url)) throw new Error(tr('Enter a git URL', 'git URL을 넣으세요') + ' (https://github.com/user/repo, git@github.com:user/repo.git, https://git.overleaf.com/<id>)');
  let name = String(req.body.name || '').trim() || url.replace(/\/+$/, '').split('/').pop().replace(/\.git$/, '');
  if (!/^[\w.\- ]+$/.test(name)) throw new Error('bad name');
  const dir = path.join(ROOT, name);
  if (fs.existsSync(dir)) throw new Error(tr('Already exists: ', '이미 존재: ') + dir);
  if (token && url.startsWith('https://')) {
    const u = new URL(url);
    // store the token in the OS keychain: macOS Keychain / Windows Credential Manager / whatever helper git is configured with
    const helper = { darwin: ['-c', 'credential.helper=osxkeychain'], win32: ['-c', 'credential.helper=manager'] }[process.platform] || [];
    await runInput('git', [...helper, 'credential', 'approve'],
      `protocol=${u.protocol.replace(':', '')}\nhost=${u.host}\nusername=git\npassword=${token}\n\n`);
  }
  const r2 = await run('git', ['clone', url, dir], { timeout: 300000 });
  if (r2.code !== 0) throw new Error(tr('clone failed: ', 'clone 실패: ') + (r2.stderr || r2.stdout).slice(-800));
  if (token) await run('git', ['config', 'credential.username', 'git'], { cwd: dir });
  ensureGitExclude(dir);
  res.json({ path: dir });
}));

app.get('/api/tree', wrap(async (req, res) => res.json(await listFiles(projOf(req)))));
app.get('/api/file', wrap(async (req, res) => {
  const abs = safeJoin(projOf(req), req.query.f);
  res.type('text/plain').send(await fsp.readFile(abs, 'utf8'));
}));
app.get('/api/raw', wrap(async (req, res) => res.sendFile(safeJoin(projOf(req), req.query.f), { dotfiles: 'allow' })));
// open a project file with the OS default app, or reveal it in the file manager
app.post('/api/file/open', wrap(async (req, res) => {
  const abs = safeJoin(projOf(req), req.body.f);
  if (!fs.existsSync(abs)) throw new Error('not found');
  const [cmd, args] = process.platform === 'darwin' ? ['open', req.body.reveal ? ['-R', abs] : [abs]]
    : process.platform === 'win32' ? ['explorer', [req.body.reveal ? `/select,${abs}` : abs]]
    : ['xdg-open', [req.body.reveal ? path.dirname(abs) : abs]];
  spawn(cmd, args, { detached: true, stdio: 'ignore' }).unref();
  res.json({ ok: true });
}));
app.put('/api/file', wrap(async (req, res) => {
  const proj = projOf(req);
  const abs = safeJoin(proj, req.query.f);
  rt(proj).recentWrites.set(req.query.f, Date.now());
  await fsp.mkdir(path.dirname(abs), { recursive: true });
  await fsp.writeFile(abs, typeof req.body === 'string' ? req.body : '');
  checkpointSoon(proj);
  res.json({ ok: true });
}));
app.post('/api/file/new', wrap(async (req, res) => {
  const proj = projOf(req);
  const f = String(req.body.f || '').trim();
  const abs = safeJoin(proj, f);
  if (fs.existsSync(abs)) throw new Error(tr('Already exists', '이미 존재'));
  if (f.endsWith('/')) await fsp.mkdir(abs, { recursive: true });
  else { await fsp.mkdir(path.dirname(abs), { recursive: true }); await fsp.writeFile(abs, ''); }
  res.json({ ok: true });
}));
app.post('/api/file/rename', wrap(async (req, res) => {
  const proj = projOf(req);
  const to = safeJoin(proj, req.body.to);
  if (fs.existsSync(to)) throw new Error(tr('Target already exists', '대상이 이미 존재'));
  await fsp.mkdir(path.dirname(to), { recursive: true });
  await fsp.rename(safeJoin(proj, req.body.from), to);
  res.json({ ok: true });
}));
app.post('/api/file/delete', wrap(async (req, res) => {
  const proj = projOf(req);
  const abs = safeJoin(proj, req.body.f);
  if (abs === proj) throw new Error('no');
  await fsp.rm(abs, { recursive: true, force: true });
  res.json({ ok: true });
}));
app.post('/api/upload', express.raw({ type: '*/*', limit: '100mb' }), wrap(async (req, res) => {
  const proj = projOf(req);
  const abs = safeJoin(proj, req.query.f);
  await fsp.mkdir(path.dirname(abs), { recursive: true });
  await fsp.writeFile(abs, req.body);
  res.json({ ok: true });
}));

app.get('/api/notes', wrap(async (req, res) => {
  let data = { notes: [] };
  try { data = JSON.parse(await fsp.readFile(path.join(projOf(req), NOTES), 'utf8')); } catch {}
  res.json({ notes: Array.isArray(data.notes) ? data.notes : [] });
}));
app.put('/api/notes', wrap(async (req, res) => {
  const proj = projOf(req);
  const notes = Array.isArray(req.body.notes) ? req.body.notes : [];
  rt(proj).recentWrites.set(NOTES, Date.now());
  await fsp.writeFile(path.join(proj, NOTES), JSON.stringify({ version: 1, notes }, null, 2));
  ensureGitExclude(proj);
  res.json({ ok: true });
}));

app.get('/api/config', wrap(async (req, res) => res.json(await readCfg(projOf(req)))));
app.put('/api/config', wrap(async (req, res) => {
  const proj = projOf(req);
  const cfg = { ...(await readCfg(proj)), ...req.body.cfg };
  await writeCfg(proj, cfg);
  res.json(cfg);
}));

app.post('/api/compile', wrap(async (req, res) => { const r = rt(projOf(req)); compile(r); res.json({ ok: true }); }));
app.get('/api/compile/last', wrap(async (req, res) => { const r = rt(projOf(req)); res.json(r.last || null); }));
app.get('/api/compile/log', wrap(async (req, res) => { const r = rt(projOf(req)); res.json({ log: r.last?.log || '', latexmk: r.last?.latexmk || '' }); }));
app.get('/api/pdf', wrap(async (req, res) => {
  const proj = projOf(req);
  const p = pdfPath(proj, await readCfg(proj));
  if (!fs.existsSync(p)) return res.status(404).end();
  res.set('Cache-Control', 'no-store');
  res.sendFile(p, { dotfiles: 'allow' });
}));
app.get('/api/pdf/download', wrap(async (req, res) => {
  const proj = projOf(req);
  const p = pdfPath(proj, await readCfg(proj));
  res.download(p, path.basename(proj) + '.pdf', { dotfiles: 'allow' });
}));

app.get('/api/synctex/view', wrap(async (req, res) => {
  const proj = projOf(req);
  const cfg = await readCfg(proj);
  const input = safeJoin(proj, req.query.f);
  const r2 = await run('synctex', ['view', '-i', `${req.query.line}:${req.query.col || 0}:${input}`, '-o', pdfPath(proj, cfg)], { cwd: proj });
  const recs = [];
  let cur = null;
  for (const L of r2.stdout.split(/\r?\n/)) {
    const m = L.match(/^(Page|x|y|h|v|W|H):(.*)$/);
    if (!m) continue;
    if (m[1] === 'Page') { cur = { page: +m[2] }; recs.push(cur); } else if (cur) cur[m[1]] = +m[2];
  }
  res.json(recs);
}));
app.get('/api/synctex/edit', wrap(async (req, res) => {
  const proj = projOf(req);
  const cfg = await readCfg(proj);
  const r2 = await run('synctex', ['edit', '-o', `${req.query.page}:${req.query.x}:${req.query.y}:${pdfPath(proj, cfg)}`], { cwd: proj });
  const so = r2.stdout.replace(/\r/g, ''); // Windows synctex prints CRLF
  const input = so.match(/^Input:(.*)$/m)?.[1];
  const line = so.match(/^Line:(-?\d+)$/m)?.[1];
  if (!input) return res.json(null);
  let rel = path.relative(proj, path.resolve(proj, input)).split(path.sep).join('/');
  rel = rel.replace(/^(\.\/)+/, '').replace(/\/\.\//g, '/');
  res.json({ file: rel, line: Math.max(1, +line) });
}));

app.get('/api/git/status', wrap(async (req, res) => res.json(await gitStatus(projOf(req)))));
app.post('/api/git/sync', wrap(async (req, res) => { const proj = projOf(req); await flushManual(proj); const out = await gitSync(proj, req.body.message); if (out.ok) checkpoint(proj, `Commit${req.body.message ? ' · ' + req.body.message : ''}`, { kind: 'commit' }); res.json(out); }));
app.get('/api/versions', wrap(async (req, res) => { const proj = projOf(req); if (req.query.snap) await flushManual(proj); res.json({ versions: await histRun(proj, () => listVersions(proj)) }); }));
app.get('/api/versions/diff', wrap(async (req, res) => res.json(await diffVersions(projOf(req), req.query.from || '', req.query.to))));
app.post('/api/versions/restore', wrap(async (req, res) => {
  const proj = projOf(req), { h, f } = req.body;
  if (!validRev(h)) throw new Error('bad version');
  if (f != null) safeJoin(proj, f);
  await flushManual(proj);
  await checkpoint(proj, tr('Before restore', '복원 전'), { kind: 'pre-restore' });
  const files = (f != null ? [f] : (await hgit(proj, ['ls-tree', '-r', '--name-only', h])).stdout.trim().split('\n').filter(Boolean))
    .filter(x => TEXT_EXT.has(path.extname(x).toLowerCase()) || x === NOTES);   // text only; binaries (figures) are left alone;
  const restored = [];
  for (const file of files) {
    const r = await hgit(proj, ['show', `${h}:${file}`]);
    if (r.code) { if (f != null) { await fsp.rm(safeJoin(proj, file), { force: true }); restored.push(file); } continue; }   // file didn't exist then
    const abs = safeJoin(proj, file), cur = await fsp.readFile(abs, 'utf8').catch(() => null);
    if (cur === r.stdout) continue;
    rt(proj).recentWrites.set(file, 0);
    await fsp.mkdir(path.dirname(abs), { recursive: true }); await fsp.writeFile(abs, r.stdout); restored.push(file);
  }
  const short = h.slice(0, 7);
  await checkpoint(proj, `${tr('Restore', '복원')} · ${f ?? tr('all', '전체')} ← ${short}`, { kind: 'restore', from: h, files: restored });
  if (restored.some(x => /\.(tex|bib|sty|cls)$/.test(x))) compile(rt(proj));
  res.json({ restored });
}));
app.post('/api/clientlog', express.text({ type: '*/*', limit: '16kb' }), (req, res) => { console.log(`[client ${new Date().toISOString()}] ${String(req.body).slice(0, 4000)}`); res.end(); });
app.get('/api/claude/system', (req, res) => { const p = allowedProject(req.query.p); res.json({ system: p ? chatSystem(p) : CHAT_SYS }); });
app.get('/api/claude/docs', wrap(async (req, res) => {
  const proj = projOf(req), md = memDir(proj);
  const st = f => { try { const x = fs.statSync(f); return { exists: true, size: x.size, mtime: x.mtimeMs }; } catch { return { exists: false }; } };
  let mem = []; try { mem = fs.readdirSync(md).filter(validMem); } catch {}
  mem.sort((a, b) => (b === 'MEMORY.md') - (a === 'MEMORY.md') || a.localeCompare(b));
  const repo = ['CLAUDE.md', 'CLAUDE.local.md', '.claude/CLAUDE.md'].filter(f => fs.existsSync(path.join(proj, f)));
  res.json({ items: [
    { key: 'paper', kind: 'paper', name: 'CLAUDE.md', path: paperDoc(proj), ...st(paperDoc(proj)) },
    { key: 'global', kind: 'global', name: 'CLAUDE.md', path: globalDoc(), ...st(globalDoc()) },
    ...mem.map(f => ({ key: 'mem:' + f, kind: 'memory', name: f, path: path.join(md, f), ...st(path.join(md, f)) })),
  ], repo, memDir: md });
}));
app.get('/api/claude/doc', wrap(async (req, res) => {
  const f = claudeDocPath(projOf(req), req.query.key); if (!f) throw new Error('bad key');
  res.json({ text: readText(f), path: f, exists: fs.existsSync(f) });
}));
app.put('/api/claude/doc', express.json({ limit: '2mb' }), wrap(async (req, res) => {
  const f = claudeDocPath(projOf(req), req.body.key); if (!f || typeof req.body.text !== 'string') throw new Error('bad request');
  await fsp.mkdir(path.dirname(f), { recursive: true });
  await fsp.writeFile(f, req.body.text);
  res.json({ ok: true });
}));
app.post('/api/claude/reveal', wrap(async (req, res) => {
  const f = claudeDocPath(projOf(req), req.body.key); if (!f) throw new Error('bad key');
  const target = fs.existsSync(f) ? f : path.dirname(f);
  await fsp.mkdir(path.dirname(f), { recursive: true });
  const [cmd, args] = process.platform === 'darwin' ? ['open', fs.existsSync(f) ? ['-R', target] : [target]] : process.platform === 'win32' ? ['explorer', [`/select,${target}`]] : ['xdg-open', [path.dirname(f)]];
  spawn(cmd, args, { detached: true, stdio: 'ignore' }).unref(); res.json({ ok: true });
}));
app.delete('/api/claude/doc', express.json(), wrap(async (req, res) => {
  const key = req.body.key, f = claudeDocPath(projOf(req), key); if (!f) throw new Error('bad key');
  await fsp.rm(f, { force: true }); res.json({ ok: true });
}));
app.post('/api/git/pull', wrap(async (req, res) => {
  const r2 = await run('git', ['pull', '--rebase', '--autostash'], { cwd: projOf(req) });
  res.json({ ok: r2.code === 0, log: r2.stdout + r2.stderr });
}));

const sessReq = req => { const r = rt(projOf(req)); const s = sessOf(r, req.body?.id ?? req.query.id); if (!s) { const e = new Error(tr('Chat not found', '대화를 찾을 수 없습니다')); throw e; } return [r, s]; };
app.post('/api/claude/undo', wrap(async (req, res) => {
  const [r, s] = sessReq(req);
  if (s.child) return res.status(409).json({ error: tr('The session is still working', '세션이 아직 작업 중입니다') });
  await checkpoint(r.proj, tr('Before undo', '되돌리기 전'), { kind: 'pre-undo', conv: s.conv.id });
  const out = await undoSess(r, s); broadcastSessions(r);
  if (out.restored.length) checkpoint(r.proj, `${tr('Undo', '되돌림')} · ${s.conv.title}`, { kind: 'undo', conv: s.conv.id, files: out.restored });
  if (out.restored.length) compile(r);
  res.json(out);
}));
app.post('/api/claude/stop', wrap(async (req, res) => {
  const r = rt(projOf(req));
  if (req.body.id) { const s = r.sess.get(req.body.id); if (s?.child) { s.userStopped = true; s.child.kill('SIGTERM'); } }
  else { for (const s of r.sess.values()) s.child?.kill('SIGTERM'); for (const c of r.inline.values()) c.kill('SIGTERM'); }
  res.json({ ok: true });
}));
// queued message: "now" (interrupt the current turn, or start it if idle) or "remove"
app.post('/api/claude/queue', wrap(async (req, res) => {
  const [r, s] = sessReq(req);
  const i = s.queue.findIndex(q => q.qid === req.body.qid);
  if (i < 0) return res.status(404).json({ error: tr('That message is no longer queued.', '이미 대기열에 없는 메시지입니다.') });
  const [item] = s.queue.splice(i, 1);
  if (req.body.action === 'now') {
    s.queue.unshift(item);
    if (s.child) interruptFor(s); else if (!s.starting) drainQueue(r, s);
  }
  if (!s.queue.length) s.paused = false;
  saveConv(s); broadcastSessions(r);
  res.json({ ok: true });
}));
app.post('/api/claude/dismiss', wrap(async (req, res) => {
  const [r, s] = sessReq(req);
  if (s.child) return res.status(409).json({ error: tr('The session is still working', '세션이 아직 작업 중입니다') });
  s.live = false; s.conv.closed = true; delete s.conv.live; s.edits = []; s.changed = []; saveConv(s); broadcastSessions(r);
  res.json({ ok: true });
}));
app.post('/api/claude/rename', wrap(async (req, res) => {
  const proj = projOf(req), r = rt(proj), id = req.body?.id;
  const title = String(req.body?.title || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  if (!title) return res.status(400).json({ error: tr('Title is empty', '제목이 비어 있습니다') });
  const s = r.sess.get(id);
  if (s) { s.conv.title = title; s.conv.autoTitle = false; saveConv(s); broadcastSessions(r); return res.json({ ok: true }); }
  const c = readConv(proj, id); if (!c) return res.status(404).json({ error: tr('Chat not found', '대화를 찾을 수 없습니다') });
  c.title = title; c.autoTitle = false;
  fs.writeFileSync(convFile(proj, id), JSON.stringify(c));
  res.json({ ok: true });
}));
app.get('/api/claude/chat', wrap(async (req, res) => { const [, s] = sessReq(req); res.json({ conv: convView(s) }); }));
app.post('/api/claude/upload', express.raw({ type: '*/*', limit: '25mb' }), wrap(async (req, res) => {
  const proj = projOf(req);
  const ext = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' }[String(req.headers['content-type']).split(';')[0]];
  if (!ext) return res.status(400).json({ error: tr('Only PNG/JPEG/GIF/WebP images can be attached', 'PNG/JPEG/GIF/WebP 이미지만 첨부할 수 있습니다') });
  const f = Date.now().toString(36) + crypto.randomBytes(4).toString('hex') + '.' + ext;
  await fsp.mkdir(path.join(chatDir(proj), 'img'), { recursive: true });
  await fsp.writeFile(path.join(chatDir(proj), 'img', f), req.body);
  res.json({ f });
}));
app.get('/api/claude/image', wrap(async (req, res) => {
  const f = req.query.f; if (!validImg(f)) return res.status(400).end();
  res.sendFile(path.join(chatDir(projOf(req)), 'img', f), { maxAge: '30d', dotfiles: 'allow' });
}));
app.get('/api/claude/chats', wrap(async (req, res) => {
  const r = rt(projOf(req));
  res.json({ chats: listConvs(r.proj).map(c => { const s = r.sess.get(c.id); return { ...c, color: s ? s.conv.color : c.color, live: !!s?.live, running: !!s?.child }; }) });
}));
app.post('/api/claude/chats/delete', wrap(async (req, res) => {
  const r = rt(projOf(req));
  if (!validId(req.body.id)) return res.status(400).json({ error: 'bad id' });
  const s = r.sess.get(req.body.id);
  if (s?.child) return res.status(409).json({ error: tr('The session is still working', '세션이 아직 작업 중입니다') });
  if (s) { r.sess.delete(req.body.id); broadcastSessions(r); }
  const old = readConv(r.proj, req.body.id);
  for (const e of old?.events || []) for (const f of e.images || []) if (validImg(f)) await fsp.rm(path.join(chatDir(r.proj), 'img', f), { force: true });
  await fsp.rm(convFile(r.proj, req.body.id), { force: true });
  res.json({ ok: true });
}));

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws', verifyClient: ({ req }) => hostOk(req.headers.host) && !!req.headers.origin && originOk(req.headers.origin) });
wss.on('connection', (ws, req) => {
  const u = new URL(req.url, 'http://x');
  const proj = allowedProject(u.searchParams.get('p'));
  if (!proj) return ws.close();
  const r = rt(proj);
  r.clients.add(ws);
  if (r.last) ws.send(JSON.stringify({ type: 'compile', ...r.last, log: undefined, latexmk: undefined }));
  ws.send(JSON.stringify({ type: 'sessions', list: [...r.sess.values()].filter(x => x.live).map(sessSummary) }));
  ws.on('message', data => {
    let msg; try { msg = JSON.parse(data); } catch { return; }
    if (msg.type === 'chat') startChat(r, ws, msg).catch(e => console.error('chat', e));
    else if (msg.type === 'inline') startInline(r, ws, msg);
    else if (msg.type === 'inline-stop') r.inline.get(msg.id)?.kill('SIGTERM');
  });
  ws.on('close', () => r.clients.delete(ws));
});

server.listen(PORT, HOST, () => console.log(`LaTeX Studio → http://${HOST === '0.0.0.0' ? '127.0.0.1' : HOST}:${PORT}  (projects: ${ROOT})`));
