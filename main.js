'use strict';
/* ARJO Rename main process. Least-privilege IPC, no shell, sandboxed
   renderer, single instance. The renderer only ever sends entries and
   rules; plans are rebuilt and checked here before any rename, and
   target names from the renderer are never trusted. */
const { app, BrowserWindow, ipcMain, shell, dialog } = require('electron');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const core = require('./core');
const engine = require('./engine');

const ALLOWED_LINKS = [
  'https://github.com/ARJ-CODEX',
  'https://arj-apps.pages.dev',
  'https://arj-donate.pages.dev',
];
let win = null;
let busy = false;

function logDir() { return path.join(app.getPath('userData'), 'rollback-logs'); }
function presetsPath() { return path.join(app.getPath('userData'), 'presets.json'); }

async function loadPresets() {
  try {
    const raw = await fsp.readFile(presetsPath(), 'utf8');
    if (raw.length > 1024 * 1024) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.map(p => core.validatePreset(p)).filter(Boolean).slice(0, core.MAX_PRESETS);
  } catch { return []; }
}
let presetsQueue = Promise.resolve();
/* Load-modify-write runs inside the queue: two concurrent saves
   must not both load the old list and have the second write erase
   the first one's preset. */
function updatePresets(mutator) {
  const run = presetsQueue.then(async () => {
    const list = await loadPresets();
    const clean = mutator(list)
      .map(p => core.validatePreset(p)).filter(Boolean).slice(0, core.MAX_PRESETS);
    await engine.writeJsonAtomic(presetsPath(), clean);
    return clean;
  });
  presetsQueue = run.catch(() => {});
  return run;
}

function assertSender(event) {
  if (!win || win.isDestroyed() || event.sender !== win.webContents) {
    throw new Error('unexpected sender');
  }
}
function checkedEntries(payload) {
  const entries = payload && Array.isArray(payload.entries) ? payload.entries : null;
  if (!entries) throw new Error('no entries supplied');
  if (entries.length > core.MAX_ENTRIES) throw new Error('too many entries in one batch');
  return entries;
}
async function withBusy(fn) {
  if (busy) throw new Error('another operation is still running');
  busy = true;
  try { return await fn(); } finally { busy = false; }
}

function registerIpc() {
  ipcMain.handle('ar:pick-files', async event => {
    assertSender(event);
    const result = await dialog.showOpenDialog(win, {
      title: 'Pick files to rename',
      properties: ['openFile', 'multiSelections'],
    });
    if (result.canceled) return { canceled: true, entries: [], errors: [] };
    const { entries, errors } = await engine.entriesForPaths(result.filePaths);
    return { canceled: false, entries, errors };
  });

  ipcMain.handle('ar:pick-folder', async (event, options) => {
    assertSender(event);
    const result = await dialog.showOpenDialog(win, {
      title: 'Pick a folder to rename files in',
      properties: ['openDirectory'],
    });
    if (result.canceled || !result.filePaths.length) {
      return { canceled: true, entries: [], errors: [], truncated: false };
    }
    return withBusy(async () => {
      const scanned = await engine.scanFolder(result.filePaths[0], options || {});
      return { canceled: false, ...scanned };
    });
  });

  ipcMain.handle('ar:preview', async (event, payload) => {
    assertSender(event);
    const entries = checkedEntries(payload);
    return engine.buildCheckedPlan(entries, payload.rules);
  });

  ipcMain.handle('ar:apply', async (event, payload) => {
    assertSender(event);
    const entries = checkedEntries(payload);
    return withBusy(async () => {
      // Fresh entries from disk: sizes/dates the renderer sent are
      // re-read, so a stale or tampered payload cannot steer renames.
      const paths = entries.map(e => {
        const v = core.validateEntry(e);
        if (!v) throw new Error('an entry was invalid');
        return path.join(v.dir, v.name);
      });
      const { entries: fresh, errors } = await engine.entriesForPaths(paths);
      if (errors.length || fresh.length !== paths.length) {
        throw new Error('some files changed or disappeared; reload the list and preview again');
      }
      const plan = await engine.buildCheckedPlan(fresh, payload.rules);
      const result = await engine.applyPlan(plan, { logDir: logDir() });
      return { renamed: result.renamed, logId: result.logId, moves: result.moves, warning: result.warning };
    });
  });

  ipcMain.handle('ar:undo', async (event, payload) => {
    assertSender(event);
    return withBusy(() => engine.undoLog(logDir(), payload && payload.id));
  });

  ipcMain.handle('ar:history', async event => {
    assertSender(event);
    return engine.listLogs(logDir());
  });

  ipcMain.handle('ar:presets', async event => {
    assertSender(event);
    return loadPresets();
  });

  ipcMain.handle('ar:preset-save', async (event, preset) => {
    assertSender(event);
    const clean = core.validatePreset(preset);
    if (!clean) throw new Error('preset needs a name');
    return updatePresets(list => {
      const existing = list.findIndex(p => p.name.toLowerCase() === clean.name.toLowerCase());
      if (existing >= 0) list[existing] = clean;
      else {
        if (list.length >= core.MAX_PRESETS) throw new Error('preset limit reached (' + core.MAX_PRESETS + ')');
        list.push(clean);
      }
      return list;
    });
  });

  ipcMain.handle('ar:preset-delete', async (event, payload) => {
    assertSender(event);
    const name = core.cleanText(payload && payload.name, 60);
    return updatePresets(list => list.filter(p => p.name !== name));
  });

  ipcMain.handle('ar:export', async (event, payload) => {
    assertSender(event);
    const entries = checkedEntries(payload);
    const format = payload.format === 'json' ? 'json' : 'csv';
    const plan = await engine.buildCheckedPlan(entries, payload.rules);
    const result = await dialog.showSaveDialog(win, {
      title: 'Export rename plan',
      defaultPath: 'arjo-rename-plan.' + format,
      filters: [{ name: format.toUpperCase(), extensions: [format] }],
    });
    if (result.canceled || !result.filePath) return { canceled: true };
    const body = format === 'json' ? core.planToJson(plan) : core.planToCsv(plan);
    // Atomic write with read-back: a failed export never leaves a
    // truncated plan behind, and success is only reported verified.
    await engine.writeTextAtomic(result.filePath, body);
    return { canceled: false, path: result.filePath };
  });
}

/* Close law: closing from the root always asks Stay/Exit first
   (Stay is the default); loaded entries or a running operation get
   wording naming exactly what would be lost or stopped. */
let allowClose = false;
let closePromptOpen = false;
async function rendererCloseState(target) {
  try {
    if (!target || target.isDestroyed() || target.webContents.isDestroyed()) return null;
    return await Promise.race([
      target.webContents.executeJavaScript('window.__arjCloseState ? window.__arjCloseState() : null'),
      new Promise(resolve => setTimeout(() => resolve(null), 1500)),
    ]);
  } catch { return null; }
}
function installCloseGuard(target) {
  target.on('close', event => {
    if (allowClose) return;
    event.preventDefault();
    if (closePromptOpen) return;
    closePromptOpen = true;
    void (async () => {
      try {
        const state = await rendererCloseState(target);
        const detail = state && typeof state.detail === 'string'
          ? core.cleanText(state.detail, 500) : '';
        const { response } = await dialog.showMessageBox(target, {
          type: detail ? 'warning' : 'question',
          title: 'Exit ARJO Rename?',
          message: detail ? 'Exit ARJO Rename and discard what is in progress?' : 'Exit ARJO Rename?',
          detail: detail || 'Choose Stay to keep using ARJO Rename, or Exit to close it.',
          buttons: ['Stay', 'Exit'],
          defaultId: 0, cancelId: 0, noLink: true,
        });
        if (response !== 1) return;
        allowClose = true;
        if (!target.isDestroyed()) target.close();
      } finally { closePromptOpen = false; }
    })();
  });
}

function createWindow() {
  win = new BrowserWindow({
    width: 1220, height: 880, minWidth: 380, minHeight: 560,
    backgroundColor: '#0a0a0c', title: 'ARJO Rename',
    icon: path.join(__dirname, 'icon-512.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: true,
    },
  });
  win.removeMenu();
  win.loadFile(path.join(__dirname, 'index.html'));
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (ALLOWED_LINKS.includes(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', e => e.preventDefault());
  win.webContents.on('will-attach-webview', e => e.preventDefault());
  win.webContents.session.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
  win.on('closed', () => { win = null; });
  installCloseGuard(win);
  if (process.env.ARJO_RENAME_SMOKE === '1') {
    win.webContents.once('did-finish-load', () => { void uiSmoke(); });
  }
}

/* GUI smoke (ARJO_RENAME_SMOKE=1, run under Xvfb): seeds in-memory
   demo rows, renders at 420/760/1180 px, checks horizontal overflow
   and the menu link count, prints one JSON line, exits 0 or 1.
   It never renames a real file. */
async function uiSmoke() {
  const results = [];
  let ok = true;
  try {
    await win.webContents.executeJavaScript('window.__smokeSeed()');
    for (const width of [420, 760, 1180]) {
      win.setSize(width, 820);
      await new Promise(r => setTimeout(r, 350));
      const probe = await win.webContents.executeJavaScript(`(() => {
        const footer = document.querySelector('.sidebar-foot');
        const fr = footer.getBoundingClientRect();
        return {
          innerWidth: window.innerWidth,
          scrollWidth: document.documentElement.scrollWidth,
          bodyScrollWidth: document.body.scrollWidth,
          footerVisible: fr.height > 0 && fr.bottom <= window.innerHeight + 1,
          footerText: footer.textContent.trim().replace(/\\s+/g, ' '),
          linkCount: document.querySelectorAll('.arj-links a').length,
          rows: document.querySelectorAll('#preview-body tr').length,
          summary: document.getElementById('summary').textContent,
          title: document.title,
        };
      })()`);
      const pass = probe.scrollWidth <= probe.innerWidth + 1 &&
        probe.bodyScrollWidth <= probe.innerWidth + 1 &&
        probe.footerVisible && probe.linkCount === 3 && probe.rows === 3;
      if (!pass) ok = false;
      results.push({ width, pass, ...probe });
    }
    if (process.env.ARJO_RENAME_SHOT) {
      win.setSize(1180, 860);
      await new Promise(r => setTimeout(r, 400));
      const image = await win.webContents.capturePage();
      fs.writeFileSync(process.env.ARJO_RENAME_SHOT, image.toPNG());
    }
  } catch (e) {
    ok = false;
    results.push({ error: String(e && e.message || e) });
  }
  console.log(JSON.stringify({ smoke: 'arjo-rename', ok, results }));
  allowClose = true;
  app.exit(ok ? 0 : 1);
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win) { if (win.isMinimized()) win.restore(); win.focus(); }
  });
  app.whenReady().then(() => {
    registerIpc();
    createWindow();
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });
  app.on('window-all-closed', () => { app.quit(); });
}
