# ARJO Rename

Safe batch file renaming for Linux, with a live preview that shows every
conflict before a single file is touched.

![ARJO Rename icon](icon-192.png)

## Features

- Pick individual files or a whole folder (optional subfolders up to
  8 levels, folders themselves, hidden files, extension filter).
  Up to 5,000 entries per batch.
- Rules, applied in a documented order: find/replace (plain text or
  regular expression), strip accents, case change (lower, UPPER, Title,
  Sentence, camelCase, PascalCase, kebab-case, snake_case), spacing
  cleanup, prefix and suffix, date stamp (file modified time or now),
  metadata stamp (`{parent}`, `{ext}`, `{sizeKB}`, `{sizeMB}`, `{index}`,
  `{year}`, `{month}`, `{day}`), numbering (start, step, zero padding,
  position, separator), and extension change (keep, lower, UPPER, set,
  remove).
- Live preview with per-file status: ready, unchanged, conflict
  (duplicate target, name already exists, case-only clash), or invalid
  (empty, over 255 bytes, path separator). Apply stays disabled until
  every problem is fixed. Swaps and case-only renames work.
- Safe apply: every file is re-checked on disk, a rollback log is
  written before the first rename, files are staged through temporary
  names in the same folder (never between folders or volumes), and a
  mid-batch failure rolls completed renames back automatically. A
  rollback that cannot finish is never recorded as successful: the
  batch stays pending in History for recovery.
- Undo any past batch from History; undo refuses rather than overwrite
  a name that has been taken since. Interrupted batches are recovered
  by exact file identity, including swaps, chains and staging-name
  leftovers. Messy but legal Linux names
  (backslash, trailing space) can be renamed clean and restored
  exactly. A folder and its contents are renamed in separate batches.
- Presets: built-in presets plus your own, stored locally.
- Export the full plan as CSV or JSON without renaming anything.
- Fully offline. Files are never moved between folders, symlinked
  folders are never descended into, and a symlink is renamed itself
  rather than its target.

## Install

Download the AppImage or `.deb` from the releases page, or run from
source:

```sh
npm install
npm start
```

Build Linux packages:

```sh
npm run dist:linux
```

## Guide

See [GUIDE.md](GUIDE.md) for the full walkthrough. The same guide is
built into the app.

## Links

- GitHub: https://github.com/ARJ-CODEX
- Apps: https://arj-apps.pages.dev
- Support: https://arj-donate.pages.dev

## License

Proprietary. See [LICENSE](LICENSE).

© A.R.J
