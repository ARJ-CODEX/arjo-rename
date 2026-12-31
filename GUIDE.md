# ARJO Rename Guide

## 1. Choose files

Use **Pick files** for individual files, or **Pick folder** to load a
whole folder. Folder options control subfolders (recursive, up to
8 levels), including folders themselves, hidden files, and an optional
extension filter such as `jpg,png`. Up to 5,000 entries per batch.
Duplicate entries are ignored, and any row can be removed from the list
before applying. A folder and the files inside it cannot be renamed in
the same batch — the preview flags that as a conflict; rename the
contents and the folder in separate batches.

## 2. Build the rule

Rules run in this order:

1. Find/replace — plain text, or a regular expression when enabled
   (`$1`, `$&` and friends work in the replacement). It applies to the
   name before the extension; the extension has its own rule below.
   Patterns that can freeze on long names are refused: repeated
   groups containing a quantifier, an alternation, or a nested
   group — such as `(a+)+`, `(a|aa)+`, or `((a)+)+` — and chains
   of three or more overlapping repeated pieces such as
   `a*a*a*b` or `.*-.*-.*` (write `[^-]*-[^-]*-[^-]*` instead).
   Two overlapping pieces, such as `^(.*)-(.*)$`, still work. A
   pattern that runs too slowly over a very large batch is stopped
   with a "too slow" note instead of freezing the preview.
2. Strip accents (optional).
3. Case change: lower, UPPER, Title, Sentence, camelCase, PascalCase,
   kebab-case, or snake_case.
4. Spacing cleanup: trim ends, collapse repeated spaces, spaces become
   `_`, `-`, or `.`.
5. Prefix and suffix.
6. Date stamp (see below).
7. Metadata stamp (see below).
8. Numbering (see below).
9. Extension change: keep, lowercase, UPPERCASE, set to a new value,
   or remove. Dotfiles such as `.gitignore` have no extension.

The preview updates as you type.

## 3. Numbering

Numbering follows the preview order. Use the sort control (name,
modified date, or size, either direction) before applying so numbers
land where you expect. Start, step, zero padding (1–10 digits),
position, and separator are all adjustable.

## 4. Date and metadata stamps

The date stamp uses each file's modified time or the current time, in
formats such as `YYYY-MM-DD`, `YYYYMMDD`, `DD-MM-YYYY`,
`YYYY-MM-DD_HHmm`, or `YYYY`.

Metadata templates support `{parent}` (containing folder name), `{ext}`,
`{sizeKB}`, `{sizeMB}`, `{index}`, `{year}`, `{month}`, and `{day}`.
Unknown tokens are removed.

## 5. Read the preview

Every row shows the current name, the new name, its folder, and a
status:

- **Ready** — will be renamed.
- **Unchanged** — the rule does not change this name; it is skipped.
- **Conflict** — another file becomes the same name, the target already
  exists in the folder, or two targets differ only by letter case.
- **Invalid** — the result is empty, longer than 255 bytes, ends with a
  dot or space, or contains a path separator or control character.

Conflicts and invalid names block **Apply** until fixed. Names that
are legal on Linux but messy — containing a backslash or ending with
a space, for example — can be renamed clean, and Undo restores the
exact original name. Swaps
(`a.txt` ↔ `b.txt`) and case-only renames (`Photo.JPG` → `photo.jpg`)
are handled safely through temporary staging names.

## 6. Apply, with a safety net

Apply re-reads every file from disk and rebuilds the plan in the main
process, writes a rollback log, then renames through temporary names in
the same folder, so files never move between folders or volumes. If
anything fails midway — a file vanished, a name was taken, a permission
error — completed renames are rolled back automatically. If even the
rollback cannot finish, the batch stays in History as pending instead
of being recorded as rolled back, and Undo recovers the files from
whatever names they are under, verified by file identity.

## 7. Undo

The **History & undo** view lists past batches. Undo restores the
original names with the same checks; if a name has been taken since,
undo refuses rather than overwriting anything. A batch can be undone
once. An interrupted batch (the app closed mid-rename) also appears in
History: Undo identifies each file exactly — including swaps, chains
and files left under temporary staging names — restores the ones that
moved, and refuses rather than guessing if a file is missing or its
identity does not match.

## 8. Presets and export

Save any rule set as a preset and reuse it later; built-in presets
cover numbering, date prefixes, clean web names, lowercase, Title Case,
and parent-folder prefixes. **Export plan** writes the full preview as
CSV or JSON without renaming anything — useful for reviewing a large
batch or keeping a record.

## Privacy and limits

ARJO Rename works fully offline and stores only your presets and
rollback logs on this computer. It never moves files between folders,
never follows symlinks when scanning, and renames a symlink itself
rather than its target. Names are limited to 255 bytes, matching Linux
filesystems; a batch is limited to 5,000 entries.

© A.R.J
