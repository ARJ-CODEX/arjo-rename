import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
const SOURCE = ['core.js', 'engine.js', 'main.js', 'preload.js', 'app.js', 'guide.js',
  'index.html', 'style.css', 'README.md', 'GUIDE.md', 'LICENSE', 'package.json'];

test('no "By A.R.J" text anywhere in shipped files', () => {
  for (const f of SOURCE) assert.ok(!/by\s+A\.R\.J/i.test(read(f)), f);
});

test('links law: three circular links in the always-open menu only, copyright without year', () => {
  // The sidebar menu is always open (a top bar at narrow widths),
  // so the links live in the menu only: no bottom footer bar and
  // no duplicated link set.
  const html = read('index.html');
  for (const url of ['https://github.com/ARJ-CODEX', 'https://arj-apps.pages.dev', 'https://arj-donate.pages.dev']) {
    assert.equal(html.split(url).length - 1, 1, url + ' appears once, in the menu');
  }
  assert.equal((html.match(/class="arj-links"/g) || []).length, 1);
  assert.equal((html.match(/© A\.R\.J/g) || []).length, 1);
  assert.ok(!/©\s*\d{4}/.test(html), 'no year in copyright');
  assert.ok(!html.includes('app-footer'), 'no footer bar with an always-open menu');
  const css = read('style.css');
  assert.ok(!css.includes('.app-footer'), 'no footer bar styling');
  assert.ok(/border-radius: 50%/.test(css), 'circular link icons');
});

test('CSP strict, no inline script or style attributes', () => {
  const html = read('index.html');
  assert.ok(html.includes("default-src 'self'"));
  assert.ok(html.includes("script-src 'self'"));
  assert.ok(!/<script(?![^>]*src=)/.test(html), 'no inline script');
  assert.ok(!/\sstyle=/.test(html), 'no inline style attributes');
  assert.ok(!/onclick=/.test(html), 'no inline handlers');
});

test('overflow law basics in CSS', () => {
  const css = read('style.css');
  assert.ok(css.includes('box-sizing: border-box'));
  assert.ok(css.includes('minmax(0, 1fr)'));
  assert.ok(css.includes('overflow-x: hidden'));
  assert.ok(css.includes('overflow-wrap: anywhere'));
  assert.ok(css.includes('@media (max-width: 760px)'));
});

test('proprietary license, English docs, guide in repo and app', () => {
  assert.ok(read('LICENSE').includes('Proprietary'));
  assert.ok(!/\bMIT\b/.test(read('LICENSE')));
  assert.ok(read('README.md').includes('GUIDE.md'));
  assert.ok(read('guide.js').includes('ArjoRenameGuide'));
  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.author, 'A.R.J');
  assert.ok(pkg.build.files.includes('GUIDE.md'));
  assert.ok(pkg.build.files.includes('LICENSE'));
});

test('deb dependencies install on Ubuntu 24.04 (t64 renames) and older releases', () => {
  // Ubuntu 24.04 renamed libasound2/libgtk-3-0/libatspi2.0-0 to
  // their t64 forms and dropped the old names entirely (verified
  // with apt-cache on 24.04: old names have no candidate), so a
  // deb depending on the old names alone cannot install there.
  // Each renamed library must offer the t64 name first with the
  // old name as the alternative for older releases.
  const pkg = JSON.parse(read('package.json'));
  const depends = pkg.build.deb.depends;
  for (const pair of ['libasound2t64 | libasound2',
    'libgtk-3-0t64 | libgtk-3-0', 'libatspi2.0-0t64 | libatspi2.0-0']) {
    assert.ok(depends.includes(pair), pair);
  }
  for (const bare of ['libasound2', 'libgtk-3-0', 'libatspi2.0-0']) {
    assert.ok(!depends.includes(bare), bare + ' alone breaks Ubuntu 24.04');
  }
  const targets = pkg.build.linux.target.map(t => t.target);
  assert.deepEqual(targets.sort(), ['AppImage', 'deb']);
});

test('main process hardening: sandbox, allow-list, no shell', () => {
  const main = read('main.js');
  assert.ok(main.includes('contextIsolation: true'));
  assert.ok(main.includes('nodeIntegration: false'));
  assert.ok(main.includes('sandbox: true'));
  assert.ok(!main.includes('child_process'));
  assert.ok(!/shell\.openExternal\((?!url\))/.test(main.replace('shell.openExternal(url)', '')));
  assert.ok(main.includes('ALLOWED_LINKS'));
  const preload = read('preload.js');
  assert.ok(preload.includes('contextBridge'));
  assert.ok(!preload.includes('ipcRenderer.send'));
});

test('icons exist at required sizes', () => {
  for (const [file, size] of [['icon-192.png', 192], ['icon-512.png', 512],
    ['icon-1024.png', 1024], ['icon-maskable-512.png', 512]]) {
    const buf = fs.readFileSync(path.join(root, file));
    assert.equal(buf.readUInt32BE(16), size, file + ' width');
    assert.equal(buf.readUInt32BE(20), size, file + ' height');
  }
});
