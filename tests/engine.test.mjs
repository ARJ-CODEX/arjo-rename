import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const core = require('../core.js');
const engine = require('../engine.js');

let tmp;
beforeEach(async () => { tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'arjo-rename-')); });
afterEach(async () => { await fsp.rm(tmp, { recursive: true, force: true }); });

async function seed(files) {
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(tmp, rel);
    await fsp.mkdir(path.dirname(full), { recursive: true });
    await fsp.writeFile(full, body);
  }
}
const list = async (dir = tmp) => (await fsp.readdir(dir)).sort();
const entriesIn = async (dir = tmp) => (await engine.scanFolder(dir, {})).entries;

test('scan: flat, hidden excluded by default, extension filter', async () => {
  await seed({ 'a.jpg': '1', 'b.png': '2', '.hidden.jpg': '3', 'sub/c.jpg': '4' });
  assert.deepEqual((await entriesIn()).map(e => e.name), ['a.jpg', 'b.png']);
  const withHidden = await engine.scanFolder(tmp, { includeHidden: true });
  assert.ok(withHidden.entries.some(e => e.name === '.hidden.jpg'));
  const jpgOnly = await engine.scanFolder(tmp, { extensions: ['jpg'] });
  assert.deepEqual(jpgOnly.entries.map(e => e.name), ['a.jpg']);
});

test('scan: recursive with depth cap, folders optional, symlink folders not descended', async () => {
  await seed({ 'a.txt': '1', 'sub/b.txt': '2', 'sub/deep/c.txt': '3' });
  await fsp.symlink(path.join(tmp, 'sub'), path.join(tmp, 'linkdir'));
  const flat = await engine.scanFolder(tmp, { recursive: true, maxDepth: 0 });
  assert.ok(!flat.entries.some(e => e.name === 'b.txt'));
  const rec = await engine.scanFolder(tmp, { recursive: true, maxDepth: 8 });
  const names = rec.entries.map(e => e.name);
  assert.ok(names.includes('b.txt') && names.includes('c.txt'));
  assert.equal(names.filter(n => n === 'b.txt').length, 1, 'symlink folder not descended');
  const withDirs = await engine.scanFolder(tmp, { recursive: true, maxDepth: 2, includeDirs: true });
  assert.ok(withDirs.entries.some(e => e.name === 'sub' && e.isDir));
  await assert.rejects(engine.scanFolder('relative/path', {}), /invalid/);
  await assert.rejects(engine.scanFolder(path.join(tmp, 'a.txt'), {}), /not a folder/);
});

test('apply: renames on disk, writes log, undo restores', async () => {
  await seed({ 'Photo 1.JPG': 'one', 'Photo 2.JPG': 'two' });
  const plan = await engine.buildCheckedPlan(await entriesIn(), {
    caseMode: 'kebab', extension: { mode: 'lower' },
    numbering: { enabled: true, start: 1, step: 1, pad: 2, position: 'suffix', separator: '-' },
  });
  assert.equal(plan.canApply, true);
  const logDir = path.join(tmp, 'logs');
  const result = await engine.applyPlan(plan, { logDir });
  assert.equal(result.renamed, 2);
  assert.deepEqual(await list(), ['logs', 'photo-1-01.jpg', 'photo-2-02.jpg']);
  assert.equal(await fsp.readFile(path.join(tmp, 'photo-1-01.jpg'), 'utf8'), 'one');
  const logs = await engine.listLogs(logDir);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].status, 'applied');
  assert.equal(logs[0].count, 2);
  const undone = await engine.undoLog(logDir, result.logId);
  assert.equal(undone.restored, 2);
  assert.deepEqual(await list(), ['Photo 1.JPG', 'Photo 2.JPG', 'logs']);
  await assert.rejects(engine.undoLog(logDir, result.logId), /already undone/);
});

test('apply: swap and case-only rename work through staging', async () => {
  await seed({ 'a.txt': 'A', 'b.txt': 'B', 'Photo.JPG': 'P' });
  await engine.twoPhaseRename([
    { dir: tmp, from: 'a.txt', to: 'b.txt' },
    { dir: tmp, from: 'b.txt', to: 'a.txt' },
    { dir: tmp, from: 'Photo.JPG', to: 'photo.jpg' },
  ]);
  assert.equal(await fsp.readFile(path.join(tmp, 'a.txt'), 'utf8'), 'B');
  assert.equal(await fsp.readFile(path.join(tmp, 'b.txt'), 'utf8'), 'A');
  assert.deepEqual(await list(), ['a.txt', 'b.txt', 'photo.jpg']);
});

test('apply refuses conflicted plan and changes nothing', async () => {
  await seed({ 'a.txt': 'A', 'taken.txt': 'T' });
  const { entries } = await engine.entriesForPaths([path.join(tmp, 'a.txt')]);
  const plan = await engine.buildCheckedPlan(entries, { find: 'a', replace: 'taken' });
  assert.equal(plan.canApply, false);
  await assert.rejects(engine.applyPlan(plan, { logDir: path.join(tmp, 'logs') }), /conflicts/);
  assert.deepEqual(await list(), ['a.txt', 'taken.txt']);
});

test('preflight: missing source aborts before any rename', async () => {
  await seed({ 'a.txt': 'A', 'b.txt': 'B' });
  await assert.rejects(engine.twoPhaseRename([
    { dir: tmp, from: 'a.txt', to: 'a2.txt' },
    { dir: tmp, from: 'ghost.txt', to: 'g.txt' },
  ]));
  assert.deepEqual(await list(), ['a.txt', 'b.txt']);
});

test('preflight: target created after preview aborts, nothing overwritten', async () => {
  await seed({ 'a.txt': 'A' });
  const plan = await engine.buildCheckedPlan(await entriesIn(), { prefix: 'x-' });
  assert.equal(plan.canApply, true);
  await fsp.writeFile(path.join(tmp, 'x-a.txt'), 'intruder');
  await assert.rejects(engine.applyPlan(plan, { logDir: path.join(tmp, 'logs') }), /already exists/);
  assert.equal(await fsp.readFile(path.join(tmp, 'x-a.txt'), 'utf8'), 'intruder');
  assert.equal(await fsp.readFile(path.join(tmp, 'a.txt'), 'utf8'), 'A');
  const logs = await engine.listLogs(path.join(tmp, 'logs'));
  assert.equal(logs[0].status, 'rolled-back');
});

test('mid-batch failure rolls back completed renames (injected fault)', async () => {
  await seed({ 'a.txt': 'A', 'b.txt': 'B', 'c.txt': 'C' });
  let calls = 0;
  const flaky = async (from, to) => {
    calls += 1;
    if (calls === 5) throw new Error('injected failure'); // during phase 2
    return fsp.rename(from, to);
  };
  await assert.rejects(engine.twoPhaseRename([
    { dir: tmp, from: 'a.txt', to: 'x.txt' },
    { dir: tmp, from: 'b.txt', to: 'y.txt' },
    { dir: tmp, from: 'c.txt', to: 'z.txt' },
  ], flaky), /rolled back/);
  assert.deepEqual(await list(), ['a.txt', 'b.txt', 'c.txt']);
  assert.equal(await fsp.readFile(path.join(tmp, 'b.txt'), 'utf8'), 'B');
});

test('rollback of a partial swap restores both files', async () => {
  await seed({ 'a.txt': 'A', 'b.txt': 'B' });
  let calls = 0;
  const flaky = async (from, to) => {
    calls += 1;
    if (calls === 4) throw new Error('injected failure');
    return fsp.rename(from, to);
  };
  await assert.rejects(engine.twoPhaseRename([
    { dir: tmp, from: 'a.txt', to: 'b.txt' },
    { dir: tmp, from: 'b.txt', to: 'a.txt' },
  ], flaky), /rolled back/);
  assert.equal(await fsp.readFile(path.join(tmp, 'a.txt'), 'utf8'), 'A');
  assert.equal(await fsp.readFile(path.join(tmp, 'b.txt'), 'utf8'), 'B');
});

test('traversal moves are refused by the engine', async () => {
  await seed({ 'a.txt': 'A' });
  await assert.rejects(engine.twoPhaseRename([{ dir: tmp, from: 'a.txt', to: '../evil.txt' }]),
    /unsafe/);
  await assert.rejects(engine.twoPhaseRename([{ dir: 'relative', from: 'a.txt', to: 'b.txt' }]),
    /relative/);
  assert.deepEqual(await list(), ['a.txt']);
});

test('symlink is renamed itself, target untouched', async () => {
  await seed({ 'real.txt': 'R' });
  await fsp.symlink(path.join(tmp, 'real.txt'), path.join(tmp, 'link.txt'));
  const { entries } = await engine.entriesForPaths([path.join(tmp, 'link.txt')]);
  const plan = await engine.buildCheckedPlan(entries, { prefix: 'x-' });
  await engine.applyPlan(plan, {});
  assert.deepEqual(await list(), ['real.txt', 'x-link.txt']);
  assert.equal(await fsp.readlink(path.join(tmp, 'x-link.txt')), path.join(tmp, 'real.txt'));
});

test('undo refuses when an original name was retaken', async () => {
  await seed({ 'a.txt': 'A' });
  const plan = await engine.buildCheckedPlan(await entriesIn(), { prefix: 'x-' });
  const logDir = path.join(tmp, 'logs');
  const result = await engine.applyPlan(plan, { logDir });
  await fsp.writeFile(path.join(tmp, 'a.txt'), 'new occupant');
  await assert.rejects(engine.undoLog(logDir, result.logId), /already exists/);
  assert.equal(await fsp.readFile(path.join(tmp, 'a.txt'), 'utf8'), 'new occupant');
  assert.equal(await fsp.readFile(path.join(tmp, 'x-a.txt'), 'utf8'), 'A');
});

test('undo log id traversal refused; corrupt log rejected', async () => {
  const logDir = path.join(tmp, 'logs');
  await fsp.mkdir(logDir, { recursive: true });
  await assert.rejects(engine.undoLog(logDir, '../secret'), /invalid log id/);
  await fsp.writeFile(path.join(logDir, 'bad.json'), '{"kind":"nope"}');
  await assert.rejects(engine.undoLog(logDir, 'bad'), /not a valid/);
  assert.equal(engine.validateLog({ kind: 'rename-log', moves: [{ dir: '/x', from: 'a', to: '../b' }] }), null);
});

test('entriesForPaths filters invalid and missing paths with errors', async () => {
  await seed({ 'a.txt': 'A' });
  const { entries, errors } = await engine.entriesForPaths([
    path.join(tmp, 'a.txt'), path.join(tmp, 'ghost.txt'), 'relative.txt', 42,
  ]);
  assert.equal(entries.length, 1);
  assert.equal(errors.length, 3);
});

test('folder rename works and contents move with it', async () => {
  await seed({ 'Old Folder/inner.txt': 'I' });
  const { entries } = await engine.entriesForPaths([path.join(tmp, 'Old Folder')]);
  const plan = await engine.buildCheckedPlan(entries, { caseMode: 'kebab' });
  await engine.applyPlan(plan, {});
  assert.equal(await fsp.readFile(path.join(tmp, 'old-folder', 'inner.txt'), 'utf8'), 'I');
});

test('large batch: 500 files numbered, applied, undone', async () => {
  const files = {};
  for (let i = 0; i < 500; i++) files['img' + i + '.jpg'] = String(i);
  await seed(files);
  const plan = await engine.buildCheckedPlan(await entriesIn(), {
    find: '^img\\d+$', replace: 'photo', useRegex: true,
    numbering: { enabled: true, start: 1, step: 1, pad: 4, position: 'suffix', separator: '-' },
  });
  assert.equal(plan.canApply, true);
  const logDir = path.join(tmp, 'logs');
  const result = await engine.applyPlan(plan, { logDir });
  assert.equal(result.renamed, 500);
  assert.ok(fs.existsSync(path.join(tmp, 'photo-0500.jpg')));
  await engine.undoLog(logDir, result.logId);
  assert.ok(fs.existsSync(path.join(tmp, 'img499.jpg')));
});

test('regression: duplicate targets/sources and folder+contents refused, nothing overwritten', async () => {
  await seed({ 'a.txt': 'A', 'b.txt': 'B', 'sub/file.txt': 'F' });
  await assert.rejects(engine.twoPhaseRename([
    { dir: tmp, from: 'a.txt', to: 'c.txt' },
    { dir: tmp, from: 'b.txt', to: 'c.txt' },
  ]), /duplicate target/);
  await assert.rejects(engine.twoPhaseRename([
    { dir: tmp, from: 'a.txt', to: 'c.txt' },
    { dir: tmp, from: 'a.txt', to: 'd.txt' },
  ]), /duplicate source/);
  await assert.rejects(engine.twoPhaseRename([
    { dir: path.join(tmp, 'sub'), from: 'file.txt', to: 'file2.txt' },
    { dir: tmp, from: 'sub', to: 'sub2' },
  ]), /folder and its contents/);
  assert.equal(await fsp.readFile(path.join(tmp, 'a.txt'), 'utf8'), 'A');
  assert.equal(await fsp.readFile(path.join(tmp, 'b.txt'), 'utf8'), 'B');
  assert.equal(await fsp.readFile(path.join(tmp, 'sub', 'file.txt'), 'utf8'), 'F');
  assert.equal(engine.validateLog({ kind: 'rename-log', moves: [
    { dir: '/x', from: 'a', to: 'c' }, { dir: '/x', from: 'b', to: 'c' }] }), null);
});

test('regression: messy legal Linux name renames clean and undo restores it exactly', async () => {
  await seed({ 'bad\\name .txt': 'M' });
  const plan = await engine.buildCheckedPlan(await entriesIn(), { caseMode: 'kebab' });
  assert.equal(plan.canApply, true, JSON.stringify(plan.rows));
  const logDir = path.join(tmp, 'logs');
  const result = await engine.applyPlan(plan, { logDir });
  assert.ok(fs.existsSync(path.join(tmp, 'bad-name.txt')));
  const undone = await engine.undoLog(logDir, result.logId);
  assert.equal(undone.restored, 1);
  assert.equal(await fsp.readFile(path.join(tmp, 'bad\\name .txt'), 'utf8'), 'M');
});

test('regression: target created after preflight is never overwritten', async () => {
  await seed({ 'a.txt': 'A', 'b.txt': 'B' });
  let calls = 0;
  const intruder = async (from, to) => {
    calls += 1;
    if (calls === 2) await fsp.writeFile(path.join(tmp, 'x.txt'), 'intruder');
    return fsp.rename(from, to);
  };
  await assert.rejects(engine.twoPhaseRename([
    { dir: tmp, from: 'a.txt', to: 'x.txt' },
    { dir: tmp, from: 'b.txt', to: 'y.txt' },
  ], intruder), /already exists/);
  assert.equal(await fsp.readFile(path.join(tmp, 'x.txt'), 'utf8'), 'intruder');
  assert.equal(await fsp.readFile(path.join(tmp, 'a.txt'), 'utf8'), 'A');
  assert.equal(await fsp.readFile(path.join(tmp, 'b.txt'), 'utf8'), 'B');
});

test('regression: pending log undo restores moved files, skips unmoved, refuses ambiguous', async () => {
  await seed({ 'a.txt': 'A', 'x-b.txt': 'B' });
  const logDir = path.join(tmp, 'logs');
  await fsp.mkdir(logDir, { recursive: true });
  const writeLog = (id, moves) => fsp.writeFile(path.join(logDir, id + '.json'),
    JSON.stringify({ kind: 'rename-log', id: 'inside-id-differs', status: 'pending', moves }));
  await writeLog('pend1', [
    { dir: tmp, from: 'a.txt', to: 'x-a.txt' },
    { dir: tmp, from: 'b.txt', to: 'x-b.txt' },
  ]);
  const logs = await engine.listLogs(logDir);
  assert.equal(logs[0].id, 'pend1', 'filename is the undo id');
  const result = await engine.undoLog(logDir, 'pend1');
  assert.equal(result.restored, 1);
  assert.deepEqual((await list()).filter(n => n !== 'logs'), ['a.txt', 'b.txt']);
  await writeLog('pend2', [{ dir: tmp, from: 'a.txt', to: 'b.txt' }]);
  await assert.rejects(engine.undoLog(logDir, 'pend2'), /ambiguous/);
});

/* --- Qwen blockers 2026-12-29: pending-log undo collision /
   cross-volume identity, failed rollback recorded as success --- */

async function flipLogStatus(logDir, id, status) {
  const file = path.join(logDir, id + '.json');
  const log = JSON.parse(await fsp.readFile(file, 'utf8'));
  log.status = status;
  await fsp.writeFile(file, JSON.stringify(log));
  return log;
}
const handPlan = moves => ({
  canApply: true, rules: {},
  rows: moves.map(m => ({ status: 'ok', dir: m.dir, from: m.from, to: m.to })),
});

test('regression: pending swap/chain/case-only undo recovers by identity', async () => {
  await seed({ 'a.txt': 'A', 'b.txt': 'B', 'c.txt': 'C', 'Photo.JPG': 'P' });
  const logDir = path.join(tmp, 'logs');
  // Swap + chain + case-only in one batch, then pretend the app died
  // after the renames but before the log status update (pending).
  const result = await engine.applyPlan(handPlan([
    { dir: tmp, from: 'a.txt', to: 'b.txt' },
    { dir: tmp, from: 'b.txt', to: 'c.txt' },
    { dir: tmp, from: 'c.txt', to: 'a.txt' },
    { dir: tmp, from: 'Photo.JPG', to: 'photo.jpg' },
  ]), { logDir });
  const log = await flipLogStatus(logDir, result.logId, 'pending');
  assert.ok(log.moves.every(m => /^\d+:\d+$/.test(m.identity)), 'identities recorded');
  assert.equal(await fsp.readFile(path.join(tmp, 'b.txt'), 'utf8'), 'A');
  const undone = await engine.undoLog(logDir, result.logId);
  assert.equal(undone.restored, 4);
  assert.equal(await fsp.readFile(path.join(tmp, 'a.txt'), 'utf8'), 'A');
  assert.equal(await fsp.readFile(path.join(tmp, 'b.txt'), 'utf8'), 'B');
  assert.equal(await fsp.readFile(path.join(tmp, 'c.txt'), 'utf8'), 'C');
  assert.equal(await fsp.readFile(path.join(tmp, 'Photo.JPG'), 'utf8'), 'P');
});

test('regression: pending undo recovers staging leftovers, skips unmoved', async () => {
  await seed({ 'a.txt': 'A', 'b.txt': 'B' });
  const logDir = path.join(tmp, 'logs');
  const result = await engine.applyPlan(handPlan([
    { dir: tmp, from: 'a.txt', to: 'x-a.txt' },
    { dir: tmp, from: 'b.txt', to: 'x-b.txt' },
  ]), { logDir });
  // Simulate a crash mid-batch: a under a staging name, b never moved.
  await fsp.rename(path.join(tmp, 'x-a.txt'), path.join(tmp, '.arjo-rename-deadbeef-0'));
  await fsp.rename(path.join(tmp, 'x-b.txt'), path.join(tmp, 'b.txt'));
  await flipLogStatus(logDir, result.logId, 'pending');
  const undone = await engine.undoLog(logDir, result.logId);
  assert.equal(undone.restored, 1);
  assert.deepEqual((await list()).filter(n => n !== 'logs'), ['a.txt', 'b.txt']);
  assert.equal(await fsp.readFile(path.join(tmp, 'a.txt'), 'utf8'), 'A');
});

test('regression: pending undo refuses foreign file, wrong volume, hard links', async () => {
  await seed({ 'a.txt': 'A' });
  const logDir = path.join(tmp, 'logs');
  await fsp.mkdir(logDir, { recursive: true });
  const identity = await engine.identityFor(path.join(tmp, 'a.txt'));
  const writeLog = (id, moves) => fsp.writeFile(path.join(logDir, id + '.json'),
    JSON.stringify({ kind: 'rename-log', status: 'pending', moves }));
  // Original deleted, foreign file at the new name: identity mismatch.
  await fsp.rename(path.join(tmp, 'a.txt'), path.join(tmp, 'keep.txt'));
  await fsp.writeFile(path.join(tmp, 'x-a.txt'), 'foreign');
  await writeLog('foreign', [{ dir: tmp, from: 'a.txt', to: 'x-a.txt', identity }]);
  await assert.rejects(engine.undoLog(logDir, 'foreign'), /ambiguous/);
  assert.equal(await fsp.readFile(path.join(tmp, 'x-a.txt'), 'utf8'), 'foreign');
  // Same inode number, different device (another volume): no match.
  const [dev, ino] = identity.split(':');
  await writeLog('volume', [{ dir: tmp, from: 'keep.txt', to: 'x-keep.txt',
    identity: String(Number(dev) + 1) + ':' + ino }]);
  await assert.rejects(engine.undoLog(logDir, 'volume'), /ambiguous/);
  assert.equal(await fsp.readFile(path.join(tmp, 'keep.txt'), 'utf8'), 'A');
  // Two batch files that are hard links to one inode: refuse.
  await fsp.link(path.join(tmp, 'keep.txt'), path.join(tmp, 'hard.txt'));
  await writeLog('hard', [
    { dir: tmp, from: 'keep.txt', to: 'x-keep.txt', identity },
    { dir: tmp, from: 'hard.txt', to: 'x-hard.txt', identity },
  ]);
  await assert.rejects(engine.undoLog(logDir, 'hard'), /hard links/);
  // Malformed identity and unknown status invalidate the log.
  assert.equal(engine.validateLog({ kind: 'rename-log', status: 'pending',
    moves: [{ dir: '/x', from: 'a', to: 'b', identity: 'abc' }] }), null);
  assert.equal(engine.validateLog({ kind: 'rename-log', status: 'whatever',
    moves: [{ dir: '/x', from: 'a', to: 'b' }] }), null);
});

test('regression: legacy pending swap collision refuses, never renames by guess', async () => {
  await seed({ 'a.txt': 'A' }); // b.txt missing: existence logic used to rename a->b
  const logDir = path.join(tmp, 'logs');
  await fsp.mkdir(logDir, { recursive: true });
  await fsp.writeFile(path.join(logDir, 'legacy.json'), JSON.stringify({
    kind: 'rename-log', status: 'pending',
    moves: [{ dir: tmp, from: 'a.txt', to: 'b.txt' }, { dir: tmp, from: 'b.txt', to: 'a.txt' }],
  }));
  await assert.rejects(engine.undoLog(logDir, 'legacy'), /ambiguous/);
  assert.deepEqual((await list()).filter(n => n !== 'logs'), ['a.txt']);
  assert.equal((await engine.listLogs(logDir))[0].status, 'pending', 'not marked undone');
});

test('regression: failed rollback is pending and recoverable, not rolled-back', async () => {
  await seed({ 'a.txt': 'A', 'b.txt': 'B' });
  const logDir = path.join(tmp, 'logs');
  let calls = 0;
  const flaky = async (from, to) => {
    calls += 1;
    if (calls >= 3) throw new Error('injected failure'); // phase 2 + rollback
    return fsp.rename(from, to);
  };
  await assert.rejects(engine.applyPlan(handPlan([
    { dir: tmp, from: 'a.txt', to: 'x-a.txt' },
    { dir: tmp, from: 'b.txt', to: 'x-b.txt' },
  ]), { logDir, renameImpl: flaky }), /rollback was incomplete/);
  const logs = await engine.listLogs(logDir);
  assert.equal(logs[0].status, 'pending', 'failed rollback not recorded as success');
  const undone = await engine.undoLog(logDir, logs[0].id);
  assert.equal(undone.restored, 2);
  assert.deepEqual((await list()).filter(n => n !== 'logs'), ['a.txt', 'b.txt']);
  assert.equal(await fsp.readFile(path.join(tmp, 'a.txt'), 'utf8'), 'A');
  assert.equal(await fsp.readFile(path.join(tmp, 'b.txt'), 'utf8'), 'B');
});

test('regression: clean rollback still records rolled-back; undo failure downgrades', async () => {
  await seed({ 'a.txt': 'A', 'b.txt': 'B' });
  const logDir = path.join(tmp, 'logs');
  let calls = 0;
  const failOnce = async (from, to) => {
    calls += 1;
    if (calls === 3) throw new Error('injected failure'); // phase 2 only
    return fsp.rename(from, to);
  };
  await assert.rejects(engine.applyPlan(handPlan([
    { dir: tmp, from: 'a.txt', to: 'x-a.txt' },
    { dir: tmp, from: 'b.txt', to: 'x-b.txt' },
  ]), { logDir, renameImpl: failOnce }), /was rolled back/);
  assert.equal((await engine.listLogs(logDir))[0].status, 'rolled-back');
  assert.deepEqual((await list()).filter(n => n !== 'logs'), ['a.txt', 'b.txt']);
  // Now an applied batch whose undo rollback fails: applied -> pending.
  const result = await engine.applyPlan(handPlan([
    { dir: tmp, from: 'a.txt', to: 'x-a.txt' },
    { dir: tmp, from: 'b.txt', to: 'x-b.txt' },
  ]), { logDir });
  calls = 0;
  await assert.rejects(engine.undoLog(logDir, result.logId, {
    renameImpl: async (from, to) => {
      calls += 1;
      if (calls >= 3) throw new Error('injected failure');
      return fsp.rename(from, to);
    },
  }), /rollback was incomplete/);
  const after = (await engine.listLogs(logDir)).find(l => l.id === result.logId);
  assert.equal(after.status, 'pending', 'undo with failed rollback downgraded');
  const undone = await engine.undoLog(logDir, result.logId);
  assert.equal(undone.restored, 2);
  assert.deepEqual((await list()).filter(n => n !== 'logs'), ['a.txt', 'b.txt']);
});

test('regression: pending recovery refuses when original name was retaken', async () => {
  await seed({ 'a.txt': 'A' });
  const logDir = path.join(tmp, 'logs');
  const result = await engine.applyPlan(handPlan([
    { dir: tmp, from: 'a.txt', to: 'x-a.txt' },
  ]), { logDir });
  await flipLogStatus(logDir, result.logId, 'pending');
  await fsp.writeFile(path.join(tmp, 'a.txt'), 'new occupant');
  await assert.rejects(engine.undoLog(logDir, result.logId), /already exists/);
  assert.equal(await fsp.readFile(path.join(tmp, 'a.txt'), 'utf8'), 'new occupant');
  assert.equal(await fsp.readFile(path.join(tmp, 'x-a.txt'), 'utf8'), 'A');
  assert.equal((await engine.listLogs(logDir))[0].status, 'pending');
});
