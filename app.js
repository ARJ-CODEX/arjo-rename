'use strict';
/* ARJO Rename renderer. Sandboxed: all filesystem work goes through
   the narrow preload bridge; preview math uses the shared core. */
(function () {
  const core = window.ArjoRenameCore;
  const bridge = window.arjoRename || null;
  const $ = id => document.getElementById(id);

  let entries = [];
  let plan = core.buildPlan([], core.defaultRules(), null);
  let userPresets = [];
  let lastLogId = null;
  let busy = false;
  let previewSeq = 0;
  let previewTimer = null;
  let confirmAction = null;

  function setStatus(text, isError) {
    const el = $('status');
    el.textContent = text || '';
    el.classList.toggle('error', !!isError);
  }
  function fail(err) {
    setStatus(err && err.message ? err.message : String(err), true);
  }

  /* ---------- rules <-> form ---------- */
  function readRules() {
    return core.validateRules({
      prefix: $('rule-prefix').value, suffix: $('rule-suffix').value,
      find: $('rule-find').value, replace: $('rule-replace').value,
      useRegex: $('rule-regex').checked, regexIgnoreCase: $('rule-ignorecase').checked,
      caseMode: $('rule-case').value, spacesTo: $('rule-spaces').value,
      trim: $('rule-trim').checked, collapseSpaces: $('rule-collapse').checked,
      stripDiacritics: $('rule-diacritics').checked,
      numbering: {
        enabled: $('num-enabled').checked, start: $('num-start').value,
        step: $('num-step').value, pad: $('num-pad').value,
        position: $('num-position').value, separator: $('num-separator').value,
      },
      date: {
        enabled: $('date-enabled').checked, format: $('date-format').value,
        source: $('date-source').value, position: $('date-position').value,
        separator: $('date-separator').value,
      },
      metadata: {
        enabled: $('meta-enabled').checked, template: $('meta-template').value,
        position: $('meta-position').value, separator: $('meta-separator').value,
      },
      extension: { mode: $('ext-mode').value, value: $('ext-value').value },
    });
  }
  function writeRules(rules) {
    const r = core.validateRules(rules);
    $('rule-prefix').value = r.prefix; $('rule-suffix').value = r.suffix;
    $('rule-find').value = r.find; $('rule-replace').value = r.replace;
    $('rule-regex').checked = r.useRegex; $('rule-ignorecase').checked = r.regexIgnoreCase;
    $('rule-case').value = r.caseMode; $('rule-spaces').value = r.spacesTo;
    $('rule-trim').checked = r.trim; $('rule-collapse').checked = r.collapseSpaces;
    $('rule-diacritics').checked = r.stripDiacritics;
    $('num-enabled').checked = r.numbering.enabled; $('num-start').value = r.numbering.start;
    $('num-step').value = r.numbering.step; $('num-pad').value = r.numbering.pad;
    $('num-position').value = r.numbering.position; $('num-separator').value = r.numbering.separator;
    $('date-enabled').checked = r.date.enabled; $('date-format').value = r.date.format;
    $('date-source').value = r.date.source; $('date-position').value = r.date.position;
    $('date-separator').value = r.date.separator;
    $('meta-enabled').checked = r.metadata.enabled; $('meta-template').value = r.metadata.template;
    $('meta-position').value = r.metadata.position; $('meta-separator').value = r.metadata.separator;
    $('ext-mode').value = r.extension.mode; $('ext-value').value = r.extension.value;
    refreshPreview();
  }

  /* ---------- preview ---------- */
  function renderPlan() {
    const body = $('preview-body');
    body.textContent = '';
    const frag = document.createDocumentFragment();
    plan.rows.forEach((row, i) => {
      const tr = document.createElement('tr');
      const from = document.createElement('td'); from.className = 'name'; from.textContent = row.from;
      const to = document.createElement('td'); to.className = 'name'; to.textContent = row.to;
      if (row.reasons.length && row.status !== 'unchanged') {
        const reason = document.createElement('span');
        reason.className = 'reason'; reason.textContent = row.reasons.join('; ');
        to.appendChild(reason);
      }
      const folder = document.createElement('td'); folder.className = 'folder'; folder.textContent = row.dir;
      const status = document.createElement('td');
      const pill = document.createElement('span');
      pill.className = 'pill pill-' + row.status;
      pill.textContent = row.status === 'ok' ? 'Ready' : row.status;
      status.appendChild(pill);
      const action = document.createElement('td');
      const remove = document.createElement('button');
      remove.type = 'button'; remove.className = 'row-remove'; remove.textContent = 'Remove';
      remove.setAttribute('aria-label', 'Remove ' + row.from + ' from the list');
      remove.addEventListener('click', () => {
        // Remove by identity, not row index: plan rows can drop
        // duplicate/invalid entries, so indexes may not line up.
        const at = entries.findIndex(e => e.dir === row.dir && e.name === row.from);
        if (at >= 0) entries.splice(at, 1);
        refreshPreview();
      });
      action.appendChild(remove);
      tr.append(from, to, folder, status, action);
      frag.appendChild(tr);
    });
    body.appendChild(frag);
    $('preview-empty').hidden = plan.rows.length > 0;
    const s = plan.summary;
    $('summary').textContent = s.total + ' files · ' + s.ok + ' ready · ' +
      s.unchanged + ' unchanged · ' + s.conflict + ' conflicts · ' + s.invalid + ' invalid' +
      (s.truncated ? ' · list capped at ' + core.MAX_ENTRIES : '');
    $('entries-hint').textContent = entries.length
      ? entries.length + ' entries loaded. Nothing is renamed until you press Apply.'
      : 'No files yet. Pick files or a folder to start; nothing is renamed until you press Apply.';
    $('apply').disabled = busy || !plan.canApply;
    $('export-csv').disabled = busy || !plan.rows.length;
    $('export-json').disabled = busy || !plan.rows.length;
    $('undo-last').disabled = busy || !lastLogId;
  }

  function refreshPreview() {
    const rules = readRules();
    plan = core.buildPlan(entries, rules, null);
    renderPlan();
    // Authoritative check against names on disk, debounced.
    const seq = ++previewSeq;
    clearTimeout(previewTimer);
    if (!bridge || !entries.length) return;
    previewTimer = setTimeout(async () => {
      try {
        const checked = await bridge.preview(entries, rules);
        if (seq !== previewSeq) return;
        plan = checked;
        renderPlan();
      } catch (e) { if (seq === previewSeq) fail(e); }
    }, 180);
  }

  function addEntries(incoming, errors, truncated) {
    const seen = new Set(entries.map(e => e.dir + '\u0000' + e.name));
    let added = 0;
    for (const e of incoming || []) {
      const key = e.dir + '\u0000' + e.name;
      if (seen.has(key)) continue;
      if (entries.length >= core.MAX_ENTRIES) { truncated = true; break; }
      seen.add(key); entries.push(e); added += 1;
    }
    entries = core.sortEntries(entries, $('sort-mode').value);
    refreshPreview();
    const notes = [];
    if (added) notes.push('Added ' + added + ' entries.');
    if (truncated) notes.push('List capped at ' + core.MAX_ENTRIES + ' entries.');
    if (errors && errors.length) notes.push(errors.slice(0, 3).join(' '));
    if (notes.length) setStatus(notes.join(' '), !added && errors && errors.length > 0);
  }

  /* ---------- actions ---------- */
  async function guard(fn) {
    if (busy) return;
    if (!bridge) { setStatus('Filesystem actions need the ARJO Rename desktop app.', true); return; }
    busy = true; renderPlan();
    try { await fn(); } catch (e) { fail(e); }
    finally { busy = false; renderPlan(); }
  }

  $('pick-files').addEventListener('click', () => guard(async () => {
    const result = await bridge.pickFiles();
    if (result && !result.canceled) addEntries(result.entries, result.errors, false);
  }));
  $('pick-folder').addEventListener('click', () => guard(async () => {
    const extensions = $('opt-exts').value.split(/[,\s]+/).filter(Boolean);
    const result = await bridge.pickFolder({
      recursive: $('opt-recursive').checked,
      maxDepth: Number($('opt-depth').value) || 3,
      includeDirs: $('opt-dirs').checked,
      includeHidden: $('opt-hidden').checked,
      extensions,
    });
    if (result && !result.canceled) addEntries(result.entries, result.errors, result.truncated);
  }));
  $('clear-entries').addEventListener('click', () => {
    entries = []; refreshPreview(); setStatus('List cleared. No files were changed.');
  });
  $('sort-mode').addEventListener('change', () => {
    entries = core.sortEntries(entries, $('sort-mode').value);
    refreshPreview();
  });
  $('rules-reset').addEventListener('click', () => writeRules(core.defaultRules()));

  function openConfirm(title, body, action) {
    $('confirm-title').textContent = title;
    $('confirm-body').textContent = body;
    confirmAction = action;
    $('confirm-modal').hidden = false;
    $('confirm-cancel').focus();
  }
  function closeConfirm() {
    $('confirm-modal').hidden = true;
    confirmAction = null;
  }
  $('confirm-cancel').addEventListener('click', closeConfirm);
  $('confirm-modal').addEventListener('click', e => { if (e.target === e.currentTarget) closeConfirm(); });
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && !$('confirm-modal').hidden) closeConfirm();
  });
  $('confirm-ok').addEventListener('click', () => {
    const action = confirmAction;
    closeConfirm();
    if (action) action();
  });

  $('apply').addEventListener('click', () => {
    if (!plan.canApply) return;
    const s = plan.summary;
    openConfirm('Apply rename?',
      s.ok + ' files will be renamed' + (s.unchanged ? ' (' + s.unchanged + ' unchanged)' : '') +
      '. A rollback log is written first, and Undo can restore the original names.',
      () => guard(async () => {
        const result = await bridge.apply(entries, readRules());
        lastLogId = result.logId;
        const renamed = new Map(result.moves.map(m => [m.dir + '\u0000' + m.from, m.to]));
        entries = entries.map(e => {
          const to = renamed.get(e.dir + '\u0000' + e.name);
          return to ? { ...e, name: to, id: e.dir + '/' + to } : e;
        });
        entries = core.sortEntries(entries, $('sort-mode').value);
        refreshPreview();
        setStatus('Renamed ' + result.renamed + ' files. Undo is available if you need it.' +
          (result.warning ? ' ' + result.warning : ''), !!result.warning);
        loadHistory();
      }));
  });

  async function undo(id) {
    await guard(async () => {
      const result = await bridge.undo(id);
      if (id === lastLogId) lastLogId = null;
      setStatus('Restored ' + result.restored + ' original names.' +
        (result.warning ? ' ' + result.warning : ''), !!result.warning);
      // Keep the loaded list; point renamed entries back at their
      // restored names instead of discarding the user's selection.
      if (Array.isArray(result.moves)) {
        const restored = new Map(result.moves.map(m => [m.dir + '\u0000' + m.to, m.from]));
        entries = entries.map(e => {
          const from = restored.get(e.dir + '\u0000' + e.name);
          return from ? { ...e, name: from, id: e.dir + '/' + from } : e;
        });
        entries = core.sortEntries(entries, $('sort-mode').value);
      }
      refreshPreview();
      await loadHistory();
    });
  }
  $('undo-last').addEventListener('click', () => { if (lastLogId) undo(lastLogId); });

  for (const [id, format] of [['export-csv', 'csv'], ['export-json', 'json']]) {
    $(id).addEventListener('click', () => guard(async () => {
      const result = await bridge.exportPlan(entries, readRules(), format);
      if (result && !result.canceled) setStatus('Plan exported to ' + result.path);
    }));
  }

  /* ---------- presets ---------- */
  function renderPresets() {
    const list = $('preset-list');
    list.textContent = '';
    const all = core.builtinPresets().map(p => ({ ...p, builtin: true }))
      .concat(userPresets.map(p => ({ ...p, builtin: false })));
    if (!all.length) {
      const p = document.createElement('p'); p.className = 'hint';
      p.textContent = 'No presets yet.'; list.appendChild(p); return;
    }
    for (const preset of all) {
      const row = document.createElement('div'); row.className = 'preset-row';
      const text = document.createElement('div'); text.className = 'grow';
      const name = document.createElement('strong'); name.textContent = preset.name;
      const meta = document.createElement('span'); meta.className = 'meta';
      meta.textContent = preset.builtin ? '  · built-in' : '  · yours';
      text.append(name, meta);
      const load = document.createElement('button');
      load.type = 'button'; load.className = 'btn'; load.textContent = 'Load';
      load.addEventListener('click', () => {
        writeRules(preset.rules);
        showView('rename');
        setStatus('Preset "' + preset.name + '" loaded.');
      });
      row.append(text, load);
      if (!preset.builtin) {
        const del = document.createElement('button');
        del.type = 'button'; del.className = 'btn'; del.textContent = 'Delete';
        del.addEventListener('click', () => guard(async () => {
          userPresets = await bridge.presetDelete(preset.name);
          renderPresets();
          setStatus('Preset "' + preset.name + '" deleted.');
        }));
        row.appendChild(del);
      }
      list.appendChild(row);
    }
  }
  $('preset-save').addEventListener('click', () => guard(async () => {
    const name = $('preset-name').value.trim();
    if (!name) { setStatus('Give the preset a name first.', true); return; }
    userPresets = await bridge.presetSave({ name, rules: readRules() });
    $('preset-name').value = '';
    renderPresets();
    setStatus('Preset "' + name + '" saved.');
  }));

  /* ---------- history ---------- */
  async function loadHistory() {
    const list = $('history-list');
    if (!bridge) {
      list.textContent = '';
      const p = document.createElement('p'); p.className = 'hint';
      p.textContent = 'History needs the desktop app.'; list.appendChild(p); return;
    }
    try {
      const logs = await bridge.history();
      list.textContent = '';
      if (!logs.length) {
        const p = document.createElement('p'); p.className = 'hint';
        p.textContent = 'No batches yet. Applied batches appear here with an Undo button.';
        list.appendChild(p); return;
      }
      for (const log of logs) {
        const row = document.createElement('div'); row.className = 'preset-row';
        const text = document.createElement('div'); text.className = 'grow';
        const name = document.createElement('strong');
        name.textContent = log.count + ' files · ' + log.status;
        const meta = document.createElement('span'); meta.className = 'meta';
        meta.textContent = '  · ' + (log.createdAt || log.id);
        text.append(name, meta);
        row.appendChild(text);
        if (log.status === 'applied' || log.status === 'pending') {
          const btn = document.createElement('button');
          btn.type = 'button'; btn.className = 'btn'; btn.textContent = 'Undo this batch';
          btn.addEventListener('click', () => undo(log.id));
          row.appendChild(btn);
        }
        list.appendChild(row);
      }
    } catch (e) { fail(e); }
  }
  $('history-refresh').addEventListener('click', loadHistory);

  /* ---------- views & guide ---------- */
  function showView(name) {
    document.querySelectorAll('.menu-item').forEach(b =>
      b.classList.toggle('is-active', b.dataset.view === name));
    document.querySelectorAll('.view').forEach(v =>
      v.classList.toggle('is-active', v.id === 'view-' + name));
    if (name === 'history') loadHistory();
    if (name === 'presets') renderPresets();
  }
  document.querySelectorAll('.menu-item').forEach(b =>
    b.addEventListener('click', () => showView(b.dataset.view)));

  const guideBody = $('guide-body');
  for (const section of window.ArjoRenameGuide || []) {
    const h = document.createElement('h3'); h.textContent = section.title;
    const p = document.createElement('p'); p.textContent = section.body;
    guideBody.append(h, p);
  }

  // Live preview on any rule change.
  document.querySelectorAll('#view-rename input, #view-rename select').forEach(el => {
    el.addEventListener('input', refreshPreview);
    el.addEventListener('change', refreshPreview);
  });

  /* Close guard state for the main process. */
  window.__arjCloseState = function () {
    if (busy) return { running: true, detail: 'A rename operation is still running.' };
    if (entries.length) {
      return { dirty: true, detail: entries.length + ' loaded entries and the current rules will be discarded. No files have been renamed unless you pressed Apply.' };
    }
    return null;
  };

  /* Smoke-test seed: in-memory demo rows only, never touches disk. */
  window.__smokeSeed = function () {
    entries = [
      { id: '/tmp/demo/Photo 1.JPG', dir: '/tmp/demo', name: 'Photo 1.JPG', size: 204800, mtimeMs: 1700000000000, isDir: false },
      { id: '/tmp/demo/Photo 2.JPG', dir: '/tmp/demo', name: 'Photo 2.JPG', size: 102400, mtimeMs: 1700003600000, isDir: false },
      { id: '/tmp/demo/notes final.txt', dir: '/tmp/demo', name: 'notes final.txt', size: 1200, mtimeMs: 1700007200000, isDir: false },
    ];
    writeRules({ ...core.defaultRules(), prefix: 'trip-', caseMode: 'kebab',
      numbering: { enabled: true, start: 1, step: 1, pad: 3, position: 'suffix', separator: '-' },
      extension: { mode: 'lower', value: '' } });
    return plan.summary;
  };

  renderPresets();
  refreshPreview();
  if (bridge) {
    bridge.presets().then(list => { userPresets = list || []; renderPresets(); }).catch(fail);
    loadHistory();
  }
})();
