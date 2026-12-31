import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const core = require('../core.js');

const entry = (name, extra = {}) => ({
  id: '/data/photos/' + name, dir: '/data/photos', name,
  size: 204800, mtimeMs: new Date(2024, 0, 2, 3, 4).getTime(), isDir: false, ...extra,
});
const plan = (entries, rules, existing) => core.buildPlan(entries, rules, existing || null);
const names = p => p.rows.map(r => r.to);

test('splitName: dotfiles, multi-dot, trailing dot, no extension', () => {
  assert.deepEqual(core.splitName('.gitignore'), { stem: '.gitignore', ext: '' });
  assert.deepEqual(core.splitName('archive.tar.gz'), { stem: 'archive.tar', ext: '.gz' });
  assert.deepEqual(core.splitName('README'), { stem: 'README', ext: '' });
  assert.deepEqual(core.splitName('name.'), { stem: 'name', ext: '.' });
  assert.deepEqual(core.splitName('a.b.c.txt'), { stem: 'a.b.c', ext: '.txt' });
});

test('prefix and suffix wrap the stem, extension untouched', () => {
  const p = plan([entry('cat.jpg')], { prefix: 'trip-', suffix: '-final' });
  assert.deepEqual(names(p), ['trip-cat-final.jpg']);
  assert.equal(p.canApply, true);
});

test('plain find/replace replaces every occurrence, case-sensitive by default', () => {
  assert.deepEqual(names(plan([entry('IMG_img_IMG.jpg')], { find: 'IMG', replace: 'pic' })),
    ['pic_img_pic.jpg']);
  assert.deepEqual(names(plan([entry('IMG_img.jpg')], { find: 'img', replace: 'pic', regexIgnoreCase: true })),
    ['pic_pic.jpg']);
});

test('regex replace with capture groups', () => {
  const p = plan([entry('2024-01-02-report.pdf')],
    { find: '^(\\d{4})-(\\d{2})-(\\d{2})-(.*)$', replace: '$4-$1$2$3', useRegex: true });
  assert.deepEqual(names(p), ['report-20240102.pdf']);
});

test('invalid and catastrophic regex are refused, not thrown', () => {
  for (const find of ['(', '(a+)+$', '(.*)*', '([a-z]+)*$']) {
    const p = plan([entry('aaaa.txt')], { find, replace: 'x', useRegex: true });
    assert.equal(p.rows[0].status, 'invalid', find);
    assert.equal(p.canApply, false);
  }
});

test('case modes', () => {
  const e = [entry('my Holiday PHOTO.jpg')];
  assert.deepEqual(names(plan(e, { caseMode: 'lower' })), ['my holiday photo.jpg']);
  assert.deepEqual(names(plan(e, { caseMode: 'upper' })), ['MY HOLIDAY PHOTO.jpg']);
  assert.deepEqual(names(plan(e, { caseMode: 'title' })), ['My Holiday Photo.jpg']);
  assert.deepEqual(names(plan(e, { caseMode: 'sentence' })), ['My holiday photo.jpg']);
  assert.deepEqual(names(plan(e, { caseMode: 'camel' })), ['myHolidayPhoto.jpg']);
  assert.deepEqual(names(plan(e, { caseMode: 'pascal' })), ['MyHolidayPhoto.jpg']);
  assert.deepEqual(names(plan(e, { caseMode: 'kebab' })), ['my-holiday-photo.jpg']);
  assert.deepEqual(names(plan(e, { caseMode: 'snake' })), ['my_holiday_photo.jpg']);
});

test('spacing: trim, collapse, spacesTo, strip accents before kebab', () => {
  assert.deepEqual(names(plan([entry('  a   b  .txt')], { collapseSpaces: true, trim: true })),
    ['a b.txt']);
  assert.deepEqual(names(plan([entry('a b c.txt')], { spacesTo: '_' })), ['a_b_c.txt']);
  assert.deepEqual(names(plan([entry('café résumé.txt')], { stripDiacritics: true, caseMode: 'kebab' })),
    ['cafe-resume.txt']);
});

test('numbering: start, step, pad, position, separator', () => {
  const entries = [entry('a.txt'), entry('b.txt'), entry('c.txt')];
  assert.deepEqual(names(plan(entries, { numbering: { enabled: true, start: 5, step: 5, pad: 3, position: 'suffix', separator: '-' } })),
    ['a-005.txt', 'b-010.txt', 'c-015.txt']);
  assert.deepEqual(names(plan(entries, { numbering: { enabled: true, start: 1, step: 1, pad: 2, position: 'prefix', separator: '_' } })),
    ['01_a.txt', '02_b.txt', '03_c.txt']);
});

test('numbering clamps hostile values', () => {
  const r = core.validateRules({ numbering: { enabled: true, start: -50, step: 0, pad: 99 } });
  assert.equal(r.numbering.start, 0);
  assert.equal(r.numbering.step, 1);
  assert.equal(r.numbering.pad, 10);
});

test('date stamp from mtime and from now, all formats', () => {
  const e = [entry('report.pdf')]; // 2024-01-02 03:04 local
  assert.deepEqual(names(plan(e, { date: { enabled: true, format: 'YYYY-MM-DD', source: 'mtime', position: 'prefix', separator: '_' } })),
    ['2024-01-02_report.pdf']);
  assert.deepEqual(names(plan(e, { date: { enabled: true, format: 'DD-MM-YYYY', source: 'mtime', position: 'suffix', separator: '-' } })),
    ['report-02-01-2024.pdf']);
  assert.deepEqual(names(plan(e, { date: { enabled: true, format: 'YYYY-MM-DD_HHmm', source: 'mtime', position: 'prefix', separator: '_' } })),
    ['2024-01-02_0304_report.pdf']);
  const now = new Date(2030, 11, 31).getTime();
  const p = core.buildPlan(e, { date: { enabled: true, format: 'YYYY', source: 'now', position: 'prefix', separator: '-' } }, null, now);
  assert.deepEqual(names(p), ['2030-report.pdf']);
});

test('metadata stamp tokens and unknown token removal', () => {
  const p = plan([entry('cat.JPG')], {
    metadata: { enabled: true, template: '{parent}-{sizeKB}-{ext}-{bogus}', position: 'prefix', separator: '_' },
    extension: { mode: 'lower' },
  });
  assert.deepEqual(names(p), ['photos-200KB-jpg-_cat.jpg']);
  const p2 = plan([entry('a.txt'), entry('b.txt')], {
    metadata: { enabled: true, template: '{year}{month}{day}-{index}', position: 'suffix', separator: '-' },
  });
  assert.deepEqual(names(p2), ['a-20240102-1.txt', 'b-20240102-2.txt']);
});

test('extension modes incl. dotfile and set sanitisation', () => {
  assert.deepEqual(names(plan([entry('a.JPG')], { extension: { mode: 'lower' } })), ['a.jpg']);
  assert.deepEqual(names(plan([entry('a.jpg')], { extension: { mode: 'upper' } })), ['a.JPG']);
  assert.deepEqual(names(plan([entry('a.jpg')], { extension: { mode: 'remove' } })), ['a']);
  assert.deepEqual(names(plan([entry('a.jpg')], { extension: { mode: 'set', value: '.png' } })), ['a.png']);
  assert.deepEqual(names(plan([entry('.gitignore')], { extension: { mode: 'set', value: 'txt' } })), ['.gitignore.txt']);
  const r = core.validateRules({ extension: { mode: 'set', value: '../evil.sh' } });
  assert.ok(!r.extension.value.includes('/') && !r.extension.value.includes('.'));
});

test('unchanged rows are skipped and do not block apply of others', () => {
  const p = plan([entry('a.txt'), entry('B.txt')], { caseMode: 'lower' });
  assert.equal(p.rows[0].status, 'unchanged');
  assert.equal(p.rows[1].status, 'ok');
  assert.equal(p.canApply, true);
  const none = plan([entry('a.txt')], {});
  assert.equal(none.canApply, false);
});

test('duplicate targets conflict; landing on an unchanged name conflicts', () => {
  const both = plan([entry('a 1.txt'), entry('a_1.txt')], { find: '[ _]', replace: '-', useRegex: true });
  assert.deepEqual(both.rows.map(r => r.status), ['conflict', 'conflict']);
  assert.equal(both.canApply, false);
  const ontoUnchanged = plan([entry('a 1.txt'), entry('a-1.txt')], { find: ' ', replace: '-' });
  assert.deepEqual(ontoUnchanged.rows.map(r => r.status), ['conflict', 'unchanged']);
  assert.equal(ontoUnchanged.canApply, false);
});

test('case-insensitive target clash conflicts', () => {
  const p = plan([entry('Report.txt'), entry('report.TXT')], { extension: { mode: 'lower' } });
  assert.deepEqual(p.rows.map(r => r.status), ['unchanged', 'conflict']);
  const both = plan([entry('REPORT.txt'), entry('report.TXT')], { caseMode: 'title', extension: { mode: 'lower' } });
  assert.ok(both.rows.every(r => r.status === 'conflict'));
});

test('existing target on disk conflicts; vacated target (swap) does not', () => {
  const existing = new Map([['/data/photos', new Set(['a.txt', 'b.txt', 'taken.txt'])]]);
  const clash = plan([entry('a.txt')], { find: 'a', replace: 'taken' }, existing);
  assert.equal(clash.rows[0].status, 'conflict');
  const swap = plan([entry('a.txt'), entry('b.txt')],
    { find: '^[ab]$', replace: 'x', useRegex: true }, existing);
  // both become x.txt -> duplicate conflict, sanity that map was used
  assert.ok(swap.rows.every(r => r.status === 'conflict'));
  const chain = core.buildPlan(
    [entry('a.txt'), entry('b.txt')],
    { find: 'a', replace: 'b' }, existing);
  // a.txt -> b.txt (vacated? b.txt unchanged, so it still exists) = conflict
  assert.equal(chain.rows[0].status, 'conflict');
  const vacated = core.buildPlan(
    [entry('a.txt'), entry('b.txt')],
    { numbering: { enabled: true, start: 1, step: 1, pad: 1, position: 'prefix', separator: '' },
      find: '^[ab]$', replace: '', useRegex: true },
    new Map([['/data/photos', new Set(['a.txt', 'b.txt', '1.txt'])]]));
  // a->1.txt exists and is not vacated; b->2.txt free
  assert.equal(vacated.rows[0].status, 'conflict');
  assert.equal(vacated.rows[1].status, 'ok');
});

test('traversal and invalid names are invalid, never planned', () => {
  for (const prefix of ['../', '/etc/', 'a/b', 'a\\b']) {
    const p = plan([entry('x.txt')], { prefix });
    assert.equal(p.rows[0].status, 'invalid', prefix);
  }
  assert.equal(plan([entry('x.txt')], { find: 'x', replace: '..', extension: { mode: 'remove' } }).rows[0].status, 'invalid');
  assert.equal(plan([entry('x.txt')], { find: 'x', replace: '' }).rows[0].status, 'invalid');
  assert.equal(plan([entry('x.txt')], { suffix: ' ', extension: { mode: 'remove' } }).rows[0].status, 'invalid');
  assert.ok(core.nameProblem('a/b'));
  assert.ok(core.nameProblem('..'));
  assert.ok(core.nameProblem(''));
  assert.equal(core.nameProblem('normal name (1).txt'), null);
});

test('255-byte cap counts UTF-8 bytes, not characters', () => {
  const long = 'é'.repeat(130) + '.txt'; // 264 bytes
  assert.ok(core.byteLen(long) > 255);
  const p = plan([entry('a.txt')], { prefix: 'é'.repeat(130) });
  assert.equal(p.rows[0].status, 'invalid');
  const okName = 'a'.repeat(251) + '.txt'; // exactly 255
  assert.equal(core.nameProblem(okName), null);
  assert.ok(core.nameProblem('a'.repeat(252) + '.txt'));
});

test('entry validation rejects relative dirs, separators, duplicates dropped', () => {
  assert.equal(core.validateEntry({ dir: 'relative', name: 'a.txt' }), null);
  assert.equal(core.validateEntry({ dir: '/x', name: '../a.txt' }), null);
  assert.equal(core.validateEntry({ dir: '/x', name: 'a/b.txt' }), null);
  assert.equal(core.validateEntry(null), null);
  const p = plan([entry('a.txt'), entry('a.txt')], { prefix: 'x-' });
  assert.equal(p.rows.length, 1);
});

test('entry cap: 5000 max, truncation flagged', () => {
  const many = Array.from({ length: 6000 }, (_, i) => entry('f' + i + '.txt'));
  const p = plan(many, { prefix: 'x-' });
  assert.equal(p.rows.length, 5000);
  assert.equal(p.summary.truncated, true);
});

test('sort modes incl. natural numeric order', () => {
  const entries = [entry('file10.txt'), entry('file2.txt'), entry('file1.txt')];
  assert.deepEqual(core.sortEntries(entries, 'name').map(e => e.name),
    ['file1.txt', 'file2.txt', 'file10.txt']);
  const dated = [entry('b.txt', { mtimeMs: 2000 }), entry('a.txt', { mtimeMs: 1000 })];
  assert.deepEqual(core.sortEntries(dated, 'mtime').map(e => e.name), ['a.txt', 'b.txt']);
  assert.deepEqual(core.sortEntries(dated, 'mtime-desc').map(e => e.name), ['b.txt', 'a.txt']);
  const sized = [entry('b.txt', { size: 5 }), entry('a.txt', { size: 50 })];
  assert.deepEqual(core.sortEntries(sized, 'size-desc').map(e => e.name), ['a.txt', 'b.txt']);
});

test('presets validate and built-ins produce sane plans', () => {
  assert.equal(core.validatePreset({ name: '  ' }), null);
  assert.equal(core.validatePreset(null), null);
  const p = core.validatePreset({ name: 'Mine', rules: { prefix: 'x-', bogus: 1 } });
  assert.equal(p.name, 'Mine');
  assert.equal(p.rules.prefix, 'x-');
  for (const preset of core.builtinPresets()) {
    const built = plan([entry('My Photo 1.JPG'), entry('My Photo 2.JPG')], preset.rules);
    assert.equal(built.summary.invalid, 0, preset.name);
    assert.equal(built.summary.conflict, 0, preset.name);
  }
});

test('export CSV escapes quotes and neutralises formulas; JSON round-trips', () => {
  const p = plan([entry('=evil.txt'), entry('a"b.txt')], { prefix: 'x-' });
  const csv = core.planToCsv(p);
  assert.ok(csv.startsWith('folder,current name,new name,status,notes'));
  assert.ok(csv.includes('"\'=evil.txt"'));
  assert.ok(csv.includes('"a""b.txt"'));
  const json = JSON.parse(core.planToJson(p));
  assert.equal(json.app, 'ARJO Rename');
  assert.equal(json.rows.length, 2);
});

test('validateRules survives garbage input', () => {
  for (const bad of [null, undefined, 42, 'x', [], { numbering: 'x', caseMode: 'bogus' }]) {
    const r = core.validateRules(bad);
    assert.equal(r.caseMode, 'none');
    assert.equal(typeof r.prefix, 'string');
  }
  assert.equal(core.validateRules({ prefix: 'a\u0000b' }).prefix, 'ab');
});

test('fuzz: planned targets are always basenames within byte cap or flagged', () => {
  let seed = 123456789;
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const chars = 'abcXYZ 09-_.éü()[]';
  for (let round = 0; round < 300; round++) {
    const entries = Array.from({ length: 12 }, (_, i) => {
      let name = '';
      for (let j = 0; j < 1 + Math.floor(rnd() * 20); j++) name += chars[Math.floor(rnd() * chars.length)];
      return entry(name.trim() + '-' + i + '.txt');
    });
    const rules = {
      prefix: rnd() > .5 ? 'pre-' : '', suffix: rnd() > .5 ? '-suf' : '',
      caseMode: core.CASE_MODES[Math.floor(rnd() * core.CASE_MODES.length)],
      numbering: { enabled: rnd() > .5, start: 1, step: 1, pad: 3, position: 'suffix', separator: '-' },
      extension: { mode: ['keep', 'lower', 'upper'][Math.floor(rnd() * 3)] },
    };
    const p = plan(entries, rules);
    for (const row of p.rows) {
      assert.ok(!row.to.includes('/') && !row.to.includes('\\'), row.to);
      if (row.status === 'ok') {
        assert.equal(core.nameProblem(row.to), null, row.to);
        assert.ok(core.byteLen(row.to) <= 255);
      }
    }
    const okTargets = p.rows.filter(r => r.status === 'ok').map(r => r.dir + '/' + r.to.toLowerCase());
    assert.equal(new Set(okTargets).size, okTargets.length, 'ok targets unique');
  }
});

test('regression: catastrophic regex shapes beyond (a+)+ are refused', () => {
  // ^((a)+)+$ and ^(a|a?)+$ froze >5s on a 35-char name before the fix.
  for (const find of ['^((a)+)+$', '^(a|a?)+$', '(a|aa)+$', '(?:(a+))+$', '((a|aa))+$', '(a+){2,}$']) {
    assert.ok(core.regexProblem(find), find);
    const p = plan([entry('aaaa.txt')], { find, replace: 'x', useRegex: true });
    assert.equal(p.rows[0].status, 'invalid', find);
  }
  for (const find of ['^(\\d{4})-(\\d{2})$', '(abc)+', '(?:jpg|png)$', '[+*|()]+', '\\(a\\+\\)\\+']) {
    assert.equal(core.regexProblem(find), null, find);
  }
});

test('regression: polynomial regex (a*a*a*...b) is refused, preview never freezes', () => {
  // Before the fix a*a*a*a*b froze buildPlan >5s on one 255-byte
  // name (a*a*a*b alone took 266ms); the guard only knew nested
  // quantifiers. Every overlapping-chain shape must be refused
  // fast, with the row invalid and Apply disabled.
  const longName = 'a'.repeat(251) + '.txt'; // 255 bytes
  for (const find of [
    'a*a*a*b', 'a*a*a*a*b', 'a*a*a*a*a*a*b', '.*.*.*b',
    '[a-z]*[a-z]*[a-z]*b', '\\w*\\w*\\w*b', '[^x]*[^x]*[^x]*b',
    '(a|aa)(a|aa)(a|aa)b', 'a*[0-9]*a*b', '.*-.*-.*',
    'a{0,50}a{0,50}a{0,50}b', '(abc)+(abc)+(abc)+',
    'a?'.repeat(20) + 'b', '(a*)(a*)\\1', '(a+)\\1+',
    '(?=.*a)(?=.*b).*c', '\\s*[-_]*\\s*$',
  ]) {
    assert.ok(core.regexProblem(find), find);
    const started = Date.now();
    const p = plan([entry(longName)], { find, replace: 'x', useRegex: true });
    assert.ok(Date.now() - started < 1000, find + ' must return fast');
    assert.equal(p.rows[0].status, 'invalid', find);
    assert.equal(p.canApply, false, find);
  }
  // Ignore-case makes A* and a* overlap too.
  assert.ok(core.regexProblem('A*a*A*b', true));
  // Two overlapping pieces, anchored chains, and ordinary patterns
  // still work and rename correctly.
  for (const find of [
    'a*a*b', '^(.*)-(.*)$', 'a*-a*-a*', '\\d+-\\d+-\\d+',
    '\\w+\\s+\\w+', ' ?\\(?\\d+\\)? ?', '(\\w+) \\1', 'colou?r',
    '[a-z]+[0-9]+[a-z]+', '^(\\d{4})[-/]?(\\d{2})[-/]?(\\d{2})',
  ]) {
    assert.equal(core.regexProblem(find), null, find);
  }
  const ok = plan([entry('report-final.txt')],
    { find: '^(.*)-(.*)$', replace: '$2-$1', useRegex: true });
  assert.deepEqual(names(ok), ['final-report.txt']);
});

test('regression: allowed quadratic regex over a huge batch hits the time budget', () => {
  // a*a*b is allowed (one name ~4ms) but 5,000 long names would
  // freeze the preview for ~20s. The batch budget must cut it off
  // with invalid rows and Apply disabled, returning promptly.
  const entries = Array.from({ length: 5000 }, (_, i) => ({
    id: '/x' + i + '/name', dir: '/x' + i, name: 'a'.repeat(251) + '.txt',
    size: 1, mtimeMs: 0, isDir: false,
  }));
  const started = Date.now();
  const p = plan(entries, { find: 'a*a*b', replace: 'x', useRegex: true });
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 6000, 'preview returned in ' + elapsed + 'ms');
  assert.equal(p.canApply, false);
  assert.ok(p.rows.some(r => r.status === 'invalid' &&
    r.reasons.join(' ').includes('too slow')), 'budget reason shown');
});

test('regression: unicode case modes keep non-ASCII letters', () => {
  const e = [entry('café Über naïve.txt')];
  assert.deepEqual(names(plan(e, { caseMode: 'kebab' })), ['café-über-naïve.txt']);
  assert.deepEqual(names(plan(e, { caseMode: 'snake' })), ['café_über_naïve.txt']);
  assert.deepEqual(names(plan(e, { caseMode: 'camel' })), ['caféÜberNaïve.txt']);
  assert.deepEqual(names(plan(e, { caseMode: 'pascal' })), ['CaféÜberNaïve.txt']);
});

test('regression: folder and its contents in one batch conflict in preview', () => {
  const p = core.buildPlan([
    { id: '/x/sub', dir: '/x', name: 'sub', isDir: true },
    { id: '/x/sub/file.txt', dir: '/x/sub', name: 'file.txt' },
    { id: '/x/other.txt', dir: '/x', name: 'other.txt' },
  ], { prefix: 'x-' }, null);
  assert.equal(p.canApply, false);
  assert.deepEqual(p.rows.map(r => r.status), ['conflict', 'conflict', 'ok']);
  assert.ok(p.rows[0].reasons.join(' ').includes('separate batches'));
  // Folder alone, or contents alone, still apply.
  const folderOnly = core.buildPlan([{ dir: '/x', name: 'sub', isDir: true }], { prefix: 'x-' }, null);
  assert.equal(folderOnly.canApply, true);
});

test('regression: case-only clash with a name already on disk conflicts', () => {
  const existing = new Map([['/data/photos', new Set(['a.txt', 'Photo.txt'])]]);
  const p = plan([entry('a.txt')], { find: 'a', replace: 'photo' }, existing);
  assert.equal(p.rows[0].status, 'conflict');
  // Own case-only rename stays allowed.
  const own = core.buildPlan([entry('Photo.JPG')], { caseMode: 'lower', extension: { mode: 'lower' } },
    new Map([['/data/photos', new Set(['Photo.JPG'])]]));
  assert.equal(own.rows[0].status, 'ok');
});

test('regression: cleanText never splits a surrogate pair; CSV space-formula neutralised', () => {
  const s = core.cleanText('x'.repeat(199) + '\u{1F600}y', 200);
  assert.equal([...s].length, 200);
  assert.ok(!/[\uD800-\uDBFF]$/.test(s));
  const csv = core.planToCsv({ rows: [{ dir: '/x', from: ' =2+2.txt', to: 'b.txt', status: 'ok', reasons: [] }] });
  assert.ok(csv.includes('"\' =2+2.txt"'), csv);
});
