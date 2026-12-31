'use strict';
/* ARJO Rename filesystem engine (main process only).
   Safety model:
   - Entries only ever come from the native picker or a folder scan.
   - A plan is rebuilt in the main process; renderer target names are
     never trusted.
   - Apply preflights every source and target, writes a rollback log
     before touching anything, then renames in two phases through
     unique temporary names in the same folder (swaps and case-only
     renames work; a failure rolls completed renames back). Staging
     in the same folder means a rename never crosses volumes, so no
     copy-and-delete fallback ever runs.
   - The log records each file's device+inode identity before the
     first rename. An interrupted (pending) batch is recovered by
     identity, not by name existence, so swaps, chains, case-only
     renames and staging-name leftovers are told apart from foreign
     files; inode numbers alone would collide across volumes.
   - Symlinks are renamed as links, never followed. */
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const core = require('./core');

const MAX_DEPTH = 8;

async function entryFor(fullPath) {
  const st = await fsp.lstat(fullPath);
  return {
    id: fullPath,
    dir: path.dirname(fullPath),
    name: path.basename(fullPath),
    size: st.isFile() ? st.size : 0,
    mtimeMs: Math.round(st.mtimeMs),
    isDir: st.isDirectory(),
  };
}

/* Validate picker results: absolute, existing, capped. */
async function entriesForPaths(paths) {
  const out = [];
  const errors = [];
  for (const p of (Array.isArray(paths) ? paths : []).slice(0, core.MAX_ENTRIES)) {
    if (typeof p !== 'string' || !path.isAbsolute(p) || p.includes('\u0000')) {
      errors.push('ignored an invalid path'); continue;
    }
    try {
      const e = await entryFor(path.resolve(p));
      if (core.validateEntry(e)) out.push(e);
      else errors.push('ignored "' + path.basename(p) + '" (name out of bounds)');
    } catch { errors.push('could not read "' + path.basename(p) + '"'); }
  }
  return { entries: out, errors };
}

/* Scan a folder. Options are clamped: depth 0..8, total cap
   MAX_ENTRIES, hidden files and folders opt-in, extension filter is
   a short allow-list. Symlinked folders are never descended into. */
async function scanFolder(dir, options) {
  const o = (options && typeof options === 'object') ? options : {};
  const recursive = !!o.recursive;
  const includeDirs = !!o.includeDirs;
  const includeHidden = !!o.includeHidden;
  const depthNum = Number(o.maxDepth);
  const maxDepth = recursive
    ? Math.min(MAX_DEPTH, Math.max(0, Number.isFinite(depthNum) ? Math.trunc(depthNum) : 3))
    : 0;
  const extFilter = Array.isArray(o.extensions)
    ? o.extensions.map(x => String(x).toLowerCase().replace(/^\./, ''))
        .filter(x => /^[a-z0-9_-]{1,16}$/.test(x)).slice(0, 32)
    : [];
  if (typeof dir !== 'string' || !path.isAbsolute(dir)) throw new Error('folder path is invalid');
  const root = path.resolve(dir);
  const rootStat = await fsp.lstat(root);
  if (!rootStat.isDirectory()) throw new Error('selected path is not a folder');

  const entries = [];
  const errors = [];
  let truncated = false;
  async function walk(current, depth) {
    let names;
    try { names = await fsp.readdir(current); }
    catch { errors.push('could not read folder "' + current + '"'); return; }
    names.sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
    for (const name of names) {
      if (entries.length >= core.MAX_ENTRIES) { truncated = true; return; }
      if (!includeHidden && name.startsWith('.')) continue;
      const full = path.join(current, name);
      let st;
      try { st = await fsp.lstat(full); } catch { continue; }
      const isDir = st.isDirectory();
      if (isDir && depth < maxDepth && !st.isSymbolicLink()) {
        if (includeDirs) {
          const e = { id: full, dir: current, name, size: 0, mtimeMs: Math.round(st.mtimeMs), isDir: true };
          if (core.validateEntry(e)) entries.push(e);
        }
        await walk(full, depth + 1);
        continue;
      }
      if (isDir && !includeDirs) continue;
      if (!isDir && extFilter.length) {
        const ext = core.splitName(name).ext.replace(/^\./, '').toLowerCase();
        if (!extFilter.includes(ext)) continue;
      }
      const e = {
        id: full, dir: current, name,
        size: st.isFile() ? st.size : 0,
        mtimeMs: Math.round(st.mtimeMs), isDir,
      };
      if (core.validateEntry(e)) entries.push(e);
    }
  }
  await walk(root, 0);
  return { entries, errors, truncated, root };
}

/* Names currently on disk per folder, for conflict detection. */
async function existingByDir(entries) {
  const map = new Map();
  for (const e of entries) {
    if (map.has(e.dir)) continue;
    try { map.set(e.dir, new Set(await fsp.readdir(e.dir))); }
    catch { map.set(e.dir, new Set()); }
  }
  return map;
}

async function buildCheckedPlan(rawEntries, rawRules) {
  const probe = core.buildPlan(rawEntries, rawRules, null);
  const valid = probe.rows.map(r => ({ id: r.id, dir: r.dir, name: r.from, size: r.size, mtimeMs: r.mtimeMs, isDir: r.isDir }));
  const existing = await existingByDir(valid);
  return core.buildPlan(valid, rawRules, existing);
}

function logId() {
  return new Date().toISOString().replace(/[:.]/g, '-') + '-' + crypto.randomBytes(4).toString('hex');
}

async function writeTextAtomic(file, body) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp-' + process.pid + '-' + crypto.randomBytes(4).toString('hex');
  try {
    const handle = await fsp.open(tmp, 'wx', 0o600);
    try { await handle.writeFile(body); await handle.sync(); }
    finally { await handle.close(); }
    await fsp.rename(tmp, file);
    // Best-effort directory sync so the rename itself survives a crash.
    try {
      const dirHandle = await fsp.open(path.dirname(file), 'r');
      try { await dirHandle.sync(); } finally { await dirHandle.close(); }
    } catch {}
    const back = await fsp.readFile(file, 'utf8');
    if (back !== body) throw new Error('write read-back mismatch');
  } catch (e) {
    try { await fsp.unlink(tmp); } catch {}
    throw e;
  }
}
async function writeJsonAtomic(file, value) {
  return writeTextAtomic(file, JSON.stringify(value, null, 2) + '\n');
}

/* Traversal guard only. An existing Linux name may legally contain a
   backslash, a trailing dot/space, or control characters, and the
   whole point of this app is renaming such names clean — and undo
   must be able to restore them. Strict target cleanliness is the
   plan builder's job (core.nameProblem); the engine refuses only
   what could escape the folder or break the filesystem. */
function unsafeName(name) {
  if (typeof name !== 'string' || name.length === 0) return 'empty name';
  if (name === '.' || name === '..') return 'reserved name "' + name + '"';
  if (name.includes('/') || name.includes('\u0000')) return 'contains a path separator';
  if (core.byteLen(name) > core.MAX_NAME_BYTES) return 'longer than ' + core.MAX_NAME_BYTES + ' bytes';
  return null;
}
async function pathExists(full) {
  try { await fsp.lstat(full); return true; } catch { return false; }
}

/* Device+inode identity as a string (bigint stat: 64-bit inode
   numbers must not lose precision through a JSON number). The
   device half matters: inode numbers repeat across volumes, so an
   inode alone could match an unrelated file on another volume. */
async function identityFor(full) {
  const st = await fsp.lstat(full, { bigint: true });
  return st.dev.toString() + ':' + st.ino.toString();
}
const STAGING_NAME = /^\.arjo-rename-(?:back-)?[0-9a-f]+-\d+$/;

/* Two-phase rename of [{dir, from, to}]. Preflight first: every
   source must exist, every target must be free or vacated by the
   batch itself. Any failure mid-flight rolls back what completed.
   renameImpl is injectable for tests; production uses fs.rename. */
async function twoPhaseRename(moves, renameImpl) {
  const rename = renameImpl || ((a, b) => fsp.rename(a, b));
  if (!Array.isArray(moves) || !moves.length) throw new Error('nothing to rename');
  // Structural refusals before anything is touched. Duplicate
  // targets would silently overwrite each other in phase 2 (POSIX
  // rename replaces), duplicate sources cannot both be staged, and
  // a folder plus its contents cannot move in one batch because
  // staging the folder moves the child's path. The plan builder
  // blocks all three in preview; this is the last line for undo
  // logs and any other caller.
  const seenFrom = new Set();
  const seenToFold = new Set();
  const sourcePaths = new Set();
  for (const m of moves) {
    if (!m || typeof m.dir !== 'string' || !path.isAbsolute(m.dir)) {
      throw new Error('refusing relative folder');
    }
    if (unsafeName(m.to) || unsafeName(m.from)) {
      throw new Error('refusing unsafe name "' + m.to + '"');
    }
    if (m.from === m.to) throw new Error('refusing no-op rename of "' + m.from + '"');
    const dir = path.resolve(m.dir);
    const fromKey = dir + '\u0000' + m.from;
    const toFoldKey = dir + '\u0000' + m.to.toLowerCase();
    if (seenFrom.has(fromKey)) throw new Error('duplicate source "' + m.from + '" in one batch');
    if (seenToFold.has(toFoldKey)) throw new Error('duplicate target "' + m.to + '" in one batch');
    seenFrom.add(fromKey);
    seenToFold.add(toFoldKey);
    sourcePaths.add(path.join(dir, m.from));
  }
  for (const m of moves) {
    let dir = path.resolve(m.dir);
    while (true) {
      if (sourcePaths.has(dir)) {
        throw new Error('refusing to rename a folder and its contents in one batch ("' + dir + '")');
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  const vacating = new Set(moves.map(m => path.resolve(m.dir) + '\u0000' + m.from));
  for (const m of moves) {
    // Traversal guard: resolved target must stay in the same folder.
    if (path.dirname(path.resolve(m.dir, m.to)) !== path.resolve(m.dir)) {
      throw new Error('refusing target outside its folder');
    }
    await fsp.lstat(path.join(m.dir, m.from)); // throws if missing
    if (!vacating.has(path.resolve(m.dir) + '\u0000' + m.to)) {
      if (await pathExists(path.join(m.dir, m.to))) {
        throw new Error('"' + m.to + '" already exists in ' + m.dir);
      }
    }
  }
  const token = crypto.randomBytes(6).toString('hex');
  const staged = moves.map((m, i) => ({
    ...m, tmp: '.arjo-rename-' + token + '-' + i,
  }));
  const doneFinal = [];
  const doneStaged = [];
  // POSIX rename silently replaces an existing destination, so
  // re-check each destination immediately before renaming onto it:
  // a name created by someone else after preflight must abort the
  // batch, never be overwritten. (A race in the final instant
  // remains possible without renameat2; this narrows it to that.)
  const renameOntoFree = async (from, to) => {
    if (await pathExists(to)) throw new Error('"' + path.basename(to) + '" already exists');
    await rename(from, to);
  };
  try {
    for (const m of staged) {
      await renameOntoFree(path.join(m.dir, m.from), path.join(m.dir, m.tmp));
      doneStaged.push(m);
    }
    for (const m of staged) {
      await renameOntoFree(path.join(m.dir, m.tmp), path.join(m.dir, m.to));
      doneFinal.push(m);
    }
  } catch (err) {
    // Roll back: finals back to originals, staged back to originals.
    // Originals are all free now (phase 1 vacated them), except a
    // final whose original name another final took in a swap; stage
    // those through a second temporary name.
    const rollbackErrors = [];
    const finals = doneFinal.slice().reverse();
    const restaged = [];
    for (const m of finals) {
      const back = '.arjo-rename-back-' + token + '-' + restaged.length;
      try {
        await renameOntoFree(path.join(m.dir, m.to), path.join(m.dir, back));
        restaged.push({ ...m, back });
      } catch (e) { rollbackErrors.push(m.to + ': ' + e.message); }
    }
    for (const m of restaged) {
      try { await renameOntoFree(path.join(m.dir, m.back), path.join(m.dir, m.from)); }
      catch (e) { rollbackErrors.push(m.from + ': ' + e.message); }
    }
    for (const m of doneStaged) {
      if (doneFinal.includes(m)) continue;
      try { await renameOntoFree(path.join(m.dir, m.tmp), path.join(m.dir, m.from)); }
      catch (e) { rollbackErrors.push(m.from + ': ' + e.message); }
    }
    // Never claim a rollback that did not finish: an incomplete
    // rollback leaves files under new or staging names, and the
    // caller keeps the log pending so History undo can recover
    // them by identity instead of recording a false success.
    const wrapped = new Error(rollbackErrors.length
      ? 'rename failed and rollback was incomplete: ' + err.message +
        ' (rollback problems: ' + rollbackErrors.join('; ') +
        '); some files may be under new or staging names — use History undo to recover them'
      : 'rename failed and was rolled back: ' + err.message);
    wrapped.rollbackErrors = rollbackErrors;
    throw wrapped;
  }
  return moves.length;
}

/* Apply a checked plan. Refuses unless the plan can apply cleanly.
   Writes the rollback log before the first rename and updates its
   status afterwards, so even a crash leaves an undo record. */
async function applyPlan(plan, options) {
  const o = options || {};
  if (!plan || !plan.canApply) {
    throw new Error('plan has conflicts or invalid names; fix them before applying');
  }
  const moves = plan.rows.filter(r => r.status === 'ok')
    .map(r => ({ dir: r.dir, from: r.from, to: r.to }));
  if (!moves.length) throw new Error('nothing to rename');
  if (moves.length > core.MAX_ENTRIES) throw new Error('too many files in one batch');

  let logFile = null;
  let log = null;
  if (o.logDir) {
    // Record every file's identity before touching anything, so a
    // crash or an incomplete rollback can still be recovered
    // exactly (swap/chain/staging states included).
    for (const m of moves) {
      try { m.identity = await identityFor(path.join(m.dir, m.from)); }
      catch {
        throw new Error('"' + m.from + '" could not be read before renaming; reload the list and preview again');
      }
    }
    log = {
      app: 'ARJO Rename', kind: 'rename-log', version: 1,
      id: logId(), createdAt: new Date().toISOString(),
      status: 'pending', rules: plan.rules, moves,
    };
    logFile = path.join(o.logDir, log.id + '.json');
    await writeJsonAtomic(logFile, log);
  }
  try {
    await twoPhaseRename(moves, o.renameImpl);
  } catch (e) {
    if (logFile) {
      // A failed rollback is not a successful one: keep the log
      // pending (undoable, identity-recoverable) instead of
      // recording 'rolled-back', which History would refuse to undo
      // while files still sit under new or staging names.
      log.status = (e && Array.isArray(e.rollbackErrors) && e.rollbackErrors.length)
        ? 'pending' : 'rolled-back';
      log.error = String(e.message || e).slice(0, 500);
      try { await writeJsonAtomic(logFile, log); } catch {}
    }
    throw e;
  }
  let warning = null;
  if (logFile) {
    log.status = 'applied';
    log.appliedAt = new Date().toISOString();
    try { await writeJsonAtomic(logFile, log); }
    catch {
      // The renames already happened; reporting failure would be a
      // false failure and leave the list pointing at old names. The
      // log stays 'pending', which History can still undo.
      warning = 'Files were renamed, but the rollback log status could not be updated; it remains undoable from History.';
    }
  }
  return { renamed: moves.length, logId: log ? log.id : null, logFile, moves, warning };
}

function validateLog(input) {
  if (!input || typeof input !== 'object' || input.kind !== 'rename-log') return null;
  if (!Array.isArray(input.moves) || input.moves.length > core.MAX_ENTRIES) return null;
  if (!input.moves.length) return null;
  const moves = [];
  const seenFrom = new Set();
  const seenToFold = new Set();
  const sourcePaths = new Set();
  for (const m of input.moves) {
    if (!m || typeof m.dir !== 'string' || !path.isAbsolute(m.dir)) return null;
    // Original names may be messy (backslash, trailing space): undo
    // must restore them exactly, so only the traversal guard applies.
    if (unsafeName(m.from) || unsafeName(m.to) || m.from === m.to) return null;
    // Identity, when present, must be a device:inode pair; a
    // malformed one must not silently degrade recovery to guessing
    // by name. (Logs written before identities existed omit it.)
    if (m.identity !== undefined &&
        (typeof m.identity !== 'string' || !/^\d+:\d+$/.test(m.identity))) return null;
    const dir = path.resolve(m.dir);
    if (seenFrom.has(dir + '\u0000' + m.from)) return null;
    if (seenToFold.has(dir + '\u0000' + m.to.toLowerCase())) return null;
    seenFrom.add(dir + '\u0000' + m.from);
    seenToFold.add(dir + '\u0000' + m.to.toLowerCase());
    sourcePaths.add(path.join(dir, m.from));
    const move = { dir: m.dir, from: m.from, to: m.to };
    if (m.identity) move.identity = m.identity;
    moves.push(move);
  }
  for (const m of moves) {
    let dir = path.resolve(m.dir);
    while (true) {
      if (sourcePaths.has(dir)) return null; // folder + contents
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  // An unknown status is not 'applied': guessing would let undo
  // rename by name on a log whose state was never established.
  if (!['pending', 'applied', 'rolled-back', 'undone'].includes(input.status)) return null;
  return {
    id: core.cleanText(String(input.id || ''), 80),
    createdAt: core.cleanText(String(input.createdAt || ''), 40),
    status: input.status,
    moves,
  };
}

async function listLogs(logDir) {
  let names = [];
  try { names = await fsp.readdir(logDir); } catch { return []; }
  const logs = [];
  for (const name of names.filter(n => n.endsWith('.json')).sort().reverse().slice(0, 100)) {
    try {
      const raw = await fsp.readFile(path.join(logDir, name), 'utf8');
      if (raw.length > 4 * 1024 * 1024) continue;
      const log = validateLog(JSON.parse(raw));
      // The filename is the id undo will open; an id field inside
      // the file that disagrees must not send undo to another log.
      if (log) logs.push({ id: name.replace(/\.json$/, ''), createdAt: log.createdAt, status: log.status, count: log.moves.length });
    } catch {}
  }
  return logs;
}

/* Work out how to undo a pending (interrupted or incompletely
   rolled back) batch. Each file may still have its original name,
   already have its new name, or sit under a staging name.
   With recorded identities this is exact: find each file by
   device+inode among the candidate names in its folder (original,
   new, case variants, staging names) and restore the ones that
   moved. Name existence alone cannot do this — in a swap both
   names always exist, and with one name missing it would happily
   rename whichever file happens to be there. Zero matches (file
   deleted, or moved to another volume, which changes its identity)
   and multiple matches (hard links) refuse rather than guess.
   Legacy logs without identities keep the existence check, but a
   swap/chain collision between moves refuses outright. */
async function recoverPendingMoves(logMoves) {
  const ambiguous = m => new Error('cannot safely undo this interrupted batch: "' +
    m.from + '" / "' + m.to + '" is in an ambiguous state; check the folder manually');
  if (logMoves.every(m => m.identity)) {
    if (new Set(logMoves.map(m => m.identity)).size !== logMoves.length) {
      throw new Error('cannot safely undo this interrupted batch: two files in it ' +
        'are hard links to the same file; check the folder manually');
    }
    const byDir = new Map();
    for (const m of logMoves) {
      if (!byDir.has(m.dir)) byDir.set(m.dir, { exact: new Set(), fold: new Set(), found: new Map() });
      const slot = byDir.get(m.dir);
      slot.exact.add(m.from); slot.exact.add(m.to);
      slot.fold.add(m.from.toLowerCase()); slot.fold.add(m.to.toLowerCase());
    }
    for (const [dir, slot] of byDir) {
      let names;
      try { names = await fsp.readdir(dir); }
      catch {
        throw new Error('cannot safely undo this interrupted batch: folder "' + dir +
          '" could not be read; check it manually');
      }
      for (const name of names) {
        if (!slot.exact.has(name) && !slot.fold.has(name.toLowerCase()) &&
            !STAGING_NAME.test(name)) continue;
        let identity;
        try { identity = await identityFor(path.join(dir, name)); }
        catch { continue; } // vanished during the scan
        if (!slot.found.has(identity)) slot.found.set(identity, []);
        slot.found.get(identity).push(name);
      }
    }
    const recover = [];
    for (const m of logMoves) {
      const matches = byDir.get(m.dir).found.get(m.identity) || [];
      if (matches.length !== 1) throw ambiguous(m);
      if (matches[0] !== m.from) recover.push({ dir: m.dir, from: matches[0], to: m.from });
    }
    return recover;
  }
  for (let i = 0; i < logMoves.length; i++) {
    for (let j = 0; j < logMoves.length; j++) {
      if (i === j) continue;
      const a = logMoves[i]; const b = logMoves[j];
      if (path.resolve(a.dir) !== path.resolve(b.dir)) continue;
      if (a.to === b.from || a.from === b.to ||
          a.to.toLowerCase() === b.from.toLowerCase() ||
          a.from.toLowerCase() === b.to.toLowerCase()) throw ambiguous(a);
    }
  }
  const recover = [];
  for (const m of logMoves) {
    const fromExists = await pathExists(path.join(m.dir, m.from));
    const toExists = await pathExists(path.join(m.dir, m.to));
    if (toExists && !fromExists) recover.push({ dir: m.dir, from: m.to, to: m.from });
    else if (fromExists && !toExists) continue; // never moved
    else throw ambiguous(m);
  }
  return recover;
}

async function undoLog(logDir, id, options) {
  const o = options || {};
  if (typeof id !== 'string' || !/^[A-Za-z0-9-]+$/.test(id)) throw new Error('invalid log id');
  const logFile = path.join(logDir, id + '.json');
  if (path.dirname(path.resolve(logFile)) !== path.resolve(logDir)) throw new Error('invalid log id');
  const raw = await fsp.readFile(logFile, 'utf8');
  if (raw.length > 4 * 1024 * 1024) throw new Error('log file too large');
  const parsed = JSON.parse(raw);
  const log = validateLog(parsed);
  if (!log) throw new Error('log file is not a valid ARJO Rename log');
  if (log.status === 'undone') throw new Error('this batch was already undone');
  if (log.status === 'rolled-back') throw new Error('this batch was rolled back; nothing to undo');
  let moves = log.moves.map(m => ({ dir: m.dir, from: m.to, to: m.from }));
  if (log.status === 'pending') moves = await recoverPendingMoves(log.moves);
  if (moves.length) {
    try {
      await twoPhaseRename(moves, o.renameImpl);
    } catch (e) {
      // An undo whose rollback also failed must not stay recorded
      // as cleanly 'applied': files may be under original or
      // staging names, so downgrade to pending for identity
      // recovery on the next attempt. A clean rollback keeps the
      // old status, so fixing the cause and retrying still works.
      if (e && Array.isArray(e.rollbackErrors) && e.rollbackErrors.length &&
          log.status !== 'pending') {
        parsed.status = 'pending';
        parsed.error = String(e.message || e).slice(0, 500);
        try { await writeJsonAtomic(logFile, parsed); }
        catch {
          e.message += ' (the log status also could not be updated to pending)';
        }
      }
      throw e;
    }
  }
  parsed.status = 'undone';
  parsed.undoneAt = new Date().toISOString();
  let warning = null;
  try { await writeJsonAtomic(logFile, parsed); }
  catch { warning = 'Original names were restored, but the log status could not be updated.'; }
  return { restored: moves.length, logId: id, moves: log.moves, warning };
}

module.exports = {
  MAX_DEPTH, entryFor, entriesForPaths, scanFolder, existingByDir,
  buildCheckedPlan, twoPhaseRename, applyPlan, validateLog, listLogs,
  undoLog, recoverPendingMoves, identityFor,
  writeJsonAtomic, writeTextAtomic, unsafeName,
};
