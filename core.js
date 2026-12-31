'use strict';
/* ARJO Rename core rename engine. Pure and dependency-free: the same
   file runs in the sandboxed renderer (preview) and in the main
   process (authoritative plan rebuild before any file is touched).
   A plan never contains a path separator in a target name, so a
   rename can never move a file out of its own folder. */
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.ArjoRenameCore = api;
})(typeof window !== 'undefined' ? window : null, function () {

  const MAX_ENTRIES = 5000;
  const MAX_NAME_BYTES = 255;          // ext4 / most Linux filesystems
  const MAX_TEXT = 200;                // prefix, suffix, find, replace...
  const MAX_REGEX = 500;
  const REGEX_BATCH_BUDGET_MS = 1200;
  const MAX_PRESETS = 100;
  const CASE_MODES = ['none', 'lower', 'upper', 'title', 'sentence', 'camel', 'pascal', 'kebab', 'snake'];
  const EXT_MODES = ['keep', 'lower', 'upper', 'set', 'remove'];
  const POSITIONS = ['prefix', 'suffix'];
  const DATE_FORMATS = ['YYYY-MM-DD', 'YYYYMMDD', 'DD-MM-YYYY', 'YYYY-MM-DD_HHmm', 'YYYY'];
  const META_TOKENS = ['sizeKB', 'sizeMB', 'ext', 'parent', 'index', 'year', 'month', 'day'];

  function cleanText(v, max) {
    if (typeof v !== 'string') return '';
    // Strip control characters (incl. NUL) but keep normal unicode.
    // Slice by code point so a cap never splits a surrogate pair.
    return [...v.replace(/[\u0000-\u001f\u007f]/g, '')].slice(0, max || MAX_TEXT).join('');
  }
  function byteLen(s) {
    // UTF-8 byte length without Buffer/TextEncoder assumptions.
    let n = 0;
    for (const ch of String(s)) {
      const c = ch.codePointAt(0);
      n += c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4;
    }
    return n;
  }
  function clampInt(v, lo, hi, dflt) {
    const n = Number(v);
    if (!Number.isFinite(n)) return dflt;
    return Math.min(hi, Math.max(lo, Math.trunc(n)));
  }
  function bool(v, dflt) { return typeof v === 'boolean' ? v : !!dflt; }
  function oneOf(v, list, dflt) { return list.includes(v) ? v : dflt; }

  /* Split "archive.tar.gz" -> stem "archive.tar", ext ".gz".
     Dotfiles (".gitignore") have no extension. "name." -> ext ".". */
  function splitName(name) {
    const n = String(name == null ? '' : name);
    const i = n.lastIndexOf('.');
    if (i <= 0) return { stem: n, ext: '' };
    return { stem: n.slice(0, i), ext: n.slice(i) };
  }

  function defaultRules() {
    return {
      prefix: '', suffix: '',
      find: '', replace: '', useRegex: false, regexIgnoreCase: false,
      caseMode: 'none',
      trim: true, collapseSpaces: false, spacesTo: '', stripDiacritics: false,
      numbering: { enabled: false, start: 1, step: 1, pad: 3, position: 'suffix', separator: '-' },
      date: { enabled: false, format: 'YYYY-MM-DD', source: 'mtime', position: 'prefix', separator: '_' },
      metadata: { enabled: false, template: '{parent}', position: 'prefix', separator: '_' },
      extension: { mode: 'keep', value: '' },
    };
  }

  function validateRules(input) {
    const d = defaultRules();
    const r = (input && typeof input === 'object' && !Array.isArray(input)) ? input : {};
    const num = (r.numbering && typeof r.numbering === 'object') ? r.numbering : {};
    const dat = (r.date && typeof r.date === 'object') ? r.date : {};
    const met = (r.metadata && typeof r.metadata === 'object') ? r.metadata : {};
    const ext = (r.extension && typeof r.extension === 'object') ? r.extension : {};
    return {
      prefix: cleanText(r.prefix), suffix: cleanText(r.suffix),
      find: cleanText(r.find, MAX_REGEX), replace: cleanText(r.replace),
      useRegex: bool(r.useRegex), regexIgnoreCase: bool(r.regexIgnoreCase),
      caseMode: oneOf(r.caseMode, CASE_MODES, d.caseMode),
      trim: bool(r.trim, true), collapseSpaces: bool(r.collapseSpaces),
      spacesTo: oneOf(r.spacesTo, ['', '_', '-', '.'], ''),
      stripDiacritics: bool(r.stripDiacritics),
      numbering: {
        enabled: bool(num.enabled),
        start: clampInt(num.start, 0, 999999999, 1),
        step: clampInt(num.step, -1000000, 1000000, 1) || 1,
        pad: clampInt(num.pad, 1, 10, 3),
        position: oneOf(num.position, POSITIONS, 'suffix'),
        separator: cleanText(num.separator, 8),
      },
      date: {
        enabled: bool(dat.enabled),
        format: oneOf(dat.format, DATE_FORMATS, 'YYYY-MM-DD'),
        source: oneOf(dat.source, ['mtime', 'now'], 'mtime'),
        position: oneOf(dat.position, POSITIONS, 'prefix'),
        separator: cleanText(dat.separator, 8),
      },
      metadata: {
        enabled: bool(met.enabled),
        template: cleanText(met.template, 120),
        position: oneOf(met.position, POSITIONS, 'prefix'),
        separator: cleanText(met.separator, 8),
      },
      extension: {
        mode: oneOf(ext.mode, EXT_MODES, 'keep'),
        // Extension value: letters/digits only, max 16, no dot needed.
        value: cleanText(ext.value, 17).replace(/^\./, '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 16),
      },
    };
  }

  /* Refuse regular expressions that can freeze the live preview.
     Two backtracking shapes are rejected, conservatively:
     1. A repeatedly-quantified group whose contents contain a
        quantifier, an alternation, or a nested group: (a+)+,
        (a|aa)+, ((a)+)+ (exponential: ^((a)+)+$ froze >5s on a
        35-character name).
     2. A chain of overlapping variable-length pieces whose
        ambiguity multiplies: a*a*a*b, .*.*.*b, [a-z]*[a-z]*[a-z]*b,
        (a|aa)(a|aa)(a|aa)b, or a long run of optional pieces such
        as a?a?a?...b (polynomial/exponential in the number of
        pieces: a*a*a*b took 266ms and a*a*a*a*b >8s on one
        255-byte name). Each strong piece (unbounded or multi-way
        variable length) weighs 1, each merely-optional piece 0.25;
        a chain scoring over 2.75 is refused, so two overlapping
        pieces (a*a*b, ^(.*)-(.*)$) still work. Pieces separated by
        a required character they cannot consume break the chain
        (a*-a*-a*, \d+-\d+-\d+ and \w+\s+\w+ are fine), while a
        separator a piece can swallow does not (.*-.*-.* is refused;
        use [^-]* instead). Quantified backreferences are refused.
     The pattern is parsed with character-set intervals (escapes,
     classes, groups, lookarounds, inline flags), honouring the
     ignore-case flag, because a flat text scan misses nesting and
     overlap. Some safe patterns are refused with a clear message
     rather than risking a frozen preview; buildPlan additionally
     enforces a wall-clock budget across a whole batch. */
  function regexProblem(pattern, ignoreCase) {
    if (!pattern) return 'empty pattern';
    if (pattern.length > MAX_REGEX) return 'pattern too long';
    try { new RegExp(pattern, ignoreCase ? 'i' : ''); }
    catch (e) { return 'invalid regular expression: ' + e.message; }

    const MAX_CP = 0x10ffff;
    const ALL = [[0, MAX_CP]];
    const intersect = (a, b) => a.some(x => b.some(y => x[0] <= y[1] && y[0] <= x[1]));
    const complement = set => {
      const sorted = set.slice().sort((x, y) => x[0] - y[0]);
      const out = [];
      let next = 0;
      for (const [lo, hi] of sorted) {
        if (lo > next) out.push([next, lo - 1]);
        next = Math.max(next, hi + 1);
      }
      if (next <= MAX_CP) out.push([next, MAX_CP]);
      return out;
    };
    // Add opposite-case letters so A* and a* overlap under /i.
    const foldCase = set => {
      const out = set.slice();
      for (const [lo, hi] of set) {
        if (lo <= 0x7a && hi >= 0x61) out.push([0x41, 0x5a]);
        if (lo <= 0x5a && hi >= 0x41) out.push([0x61, 0x7a]);
        for (let cp = Math.max(lo, 0x80); hi - lo < 0x3000 && cp <= Math.min(hi, 0x2fff); cp++) {
          const ch = String.fromCodePoint(cp);
          const other = ch.toLowerCase() === ch ? ch.toUpperCase() : ch.toLowerCase();
          if (other.length === 1 && other !== ch) {
            const o = other.codePointAt(0);
            out.push([o, o]);
          }
        }
      }
      return out;
    };
    const DIGIT = [[0x30, 0x39]];
    const WORD = [[0x30, 0x39], [0x41, 0x5a], [0x5f, 0x5f], [0x61, 0x7a]];
    const SPACE = [[0x09, 0x0d], [0x20, 0x20], [0xa0, 0xa0], [0x1680, 0x1680],
      [0x2000, 0x200a], [0x2028, 0x2029], [0x202f, 0x202f], [0x205f, 0x205f],
      [0x3000, 0x3000], [0xfeff, 0xfeff]];
    const DOT = complement([[0x0a, 0x0a], [0x0d, 0x0d], [0x2028, 0x2029]]);

    let i = 0;
    let problem = null;
    const fail = msg => { if (!problem) problem = msg; };

    // Escape at pattern[i] === '\\'. Returns {set} for a character
    // class escape, {cp} for a single character, or a kind marker.
    function parseEscape(inClass) {
      i += 1;
      const c = pattern[i];
      i += 1;
      switch (c) {
        case 'd': return { set: DIGIT };
        case 'D': return { set: complement(DIGIT) };
        case 'w': return { set: WORD };
        case 'W': return { set: complement(WORD) };
        case 's': return { set: SPACE };
        case 'S': return { set: complement(SPACE) };
        case 'b': return inClass ? { cp: 0x08 } : { kind: 'anchor' };
        case 'B': return inClass ? { cp: 0x42 } : { kind: 'anchor' };
        case 'n': return { cp: 0x0a };
        case 'r': return { cp: 0x0d };
        case 't': return { cp: 0x09 };
        case 'v': return { cp: 0x0b };
        case 'f': return { cp: 0x0c };
        case '0': return { cp: 0 };
        case 'x': {
          const hex = pattern.slice(i, i + 2);
          if (/^[0-9a-fA-F]{2}$/.test(hex)) { i += 2; return { cp: parseInt(hex, 16) }; }
          return { cp: 0x78 };
        }
        case 'u': {
          if (pattern[i] === '{') {
            const end = pattern.indexOf('}', i);
            if (end > i) {
              const cp = parseInt(pattern.slice(i + 1, end), 16);
              i = end + 1;
              return { cp: Number.isFinite(cp) ? Math.min(cp, MAX_CP) : 0x75 };
            }
          }
          const hex = pattern.slice(i, i + 4);
          if (/^[0-9a-fA-F]{4}$/.test(hex)) { i += 4; return { cp: parseInt(hex, 16) }; }
          return { cp: 0x75 };
        }
        case 'c': {
          const letter = pattern[i];
          if (letter && /[a-zA-Z]/.test(letter)) { i += 1; return { cp: letter.charCodeAt(0) % 32 }; }
          return { cp: 0x63 };
        }
        case 'p': case 'P': {
          // \p{...} needs the u flag (never set here), so the real
          // regex reads it literally; treating it as "any character"
          // only ever makes this guard stricter.
          if (pattern[i] === '{') {
            const end = pattern.indexOf('}', i);
            if (end > i) i = end + 1;
          }
          return { set: ALL };
        }
        case 'k': {
          if (!inClass && pattern[i] === '<') {
            const end = pattern.indexOf('>', i);
            if (end > i) { i = end + 1; return { kind: 'backref' }; }
          }
          return { cp: 0x6b };
        }
        default:
          if (!inClass && c >= '1' && c <= '9') return { kind: 'backref' };
          return { cp: c ? c.codePointAt(0) : 0 };
      }
    }

    function parseClass(ic) {
      // pattern[i] === '['
      i += 1;
      let negated = false;
      if (pattern[i] === '^') { negated = true; i += 1; }
      let set = [];
      let first = true;
      while (i < pattern.length && (pattern[i] !== ']' || first)) {
        first = false;
        let lo;
        if (pattern[i] === '\\') {
          const esc = parseEscape(true);
          if (esc.set) { set = set.concat(esc.set); continue; }
          lo = esc.cp;
        } else {
          lo = pattern.codePointAt(i);
          i += lo > 0xffff ? 2 : 1;
        }
        if (pattern[i] === '-' && pattern[i + 1] !== undefined && pattern[i + 1] !== ']') {
          i += 1;
          let hi;
          if (pattern[i] === '\\') {
            const esc = parseEscape(true);
            hi = esc.set ? MAX_CP : esc.cp;
          } else {
            hi = pattern.codePointAt(i);
            i += hi > 0xffff ? 2 : 1;
          }
          set.push([Math.min(lo, hi), Math.max(lo, hi)]);
        } else {
          set.push([lo, lo]);
        }
      }
      i += 1; // ']'
      if (ic) set = foldCase(set);
      return negated ? complement(set) : set;
    }

    // Ambiguity-chain check for one sequence of tokens (see header).
    function checkChain(tokens) {
      let chain = [];
      let score = 0;
      let gapNullable = true;
      for (const token of tokens) {
        if (token.zeroWidth && !token.weight) continue;
        if (token.weight > 0) {
          const prev = chain[chain.length - 1];
          const trades = prev && (intersect(prev.charset, token.charset) ||
            chain.some(t => intersect(t.charset, token.charset)) ||
            (gapNullable && (token.nullable || prev.nullable)));
          if (!trades) { chain = []; score = 0; }
          chain.push(token);
          score += token.weight;
          if (score > 2.75) {
            fail('overlapping repeated pieces (such as a*a*a* or .*.*.*) can freeze on long names; simplify the pattern');
            return;
          }
          gapNullable = true;
        } else if (token.min >= 1) {
          // A required piece the chain cannot swallow anchors it.
          if (chain.length && !chain.some(t => intersect(t.charset, token.charset))) {
            chain = []; score = 0;
          }
          gapNullable = false;
        } else {
          gapNullable = true;
        }
      }
    }

    function parseAlternation(ic) {
      const branches = [parseSequence(ic)];
      while (pattern[i] === '|') {
        i += 1;
        branches.push(parseSequence(ic));
      }
      return branches;
    }

    function parseSequence(ic) {
      const tokens = [];
      let currentIc = ic;
      while (i < pattern.length && pattern[i] !== '|' && pattern[i] !== ')') {
        const token = parsePiece(currentIc);
        if (token.setIc !== undefined) { currentIc = token.setIc; continue; }
        tokens.push(token);
        if (problem) break;
      }
      checkChain(tokens);
      return tokens;
    }

    // One atom plus its quantifier, as a token for checkChain.
    function parsePiece(ic) {
      let base;
      const c = pattern[i];
      if (c === '(') {
        base = parseGroup(ic);
        if (base.setIc !== undefined) return base;
      } else if (c === '[') {
        base = { charset: parseClass(ic), lenMin: 1, lenMax: 1 };
      } else if (c === '\\') {
        const esc = parseEscape(false);
        if (esc.kind === 'anchor') base = { charset: [], lenMin: 0, lenMax: 0, zeroWidth: true };
        else if (esc.kind === 'backref') {
          base = { charset: ALL, lenMin: 0, lenMax: Infinity, backref: true, variable: true };
        } else if (esc.set) base = { charset: ic ? foldCase(esc.set) : esc.set, lenMin: 1, lenMax: 1 };
        else base = { charset: ic ? foldCase([[esc.cp, esc.cp]]) : [[esc.cp, esc.cp]], lenMin: 1, lenMax: 1 };
      } else if (c === '.') {
        i += 1;
        base = { charset: DOT, lenMin: 1, lenMax: 1 };
      } else if (c === '^' || c === '$') {
        i += 1;
        base = { charset: [], lenMin: 0, lenMax: 0, zeroWidth: true };
      } else {
        const cp = pattern.codePointAt(i);
        i += cp > 0xffff ? 2 : 1;
        base = { charset: ic ? foldCase([[cp, cp]]) : [[cp, cp]], lenMin: 1, lenMax: 1 };
      }

      let min = 1;
      let max = 1;
      let quantified = false;
      const q = pattern[i];
      if (q === '*') { min = 0; max = Infinity; quantified = true; i += 1; }
      else if (q === '+') { min = 1; max = Infinity; quantified = true; i += 1; }
      else if (q === '?') { min = 0; max = 1; quantified = true; i += 1; }
      else if (q === '{') {
        const m = /^\{(\d+)(,(\d*))?\}/.exec(pattern.slice(i));
        if (m) {
          min = Number(m[1]);
          max = m[2] === undefined ? min : (m[3] === '' ? Infinity : Number(m[3]));
          quantified = true;
          i += m[0].length;
        }
      }
      if (quantified && pattern[i] === '?') i += 1; // lazy marker

      if (quantified && base.backref) {
        fail('quantified backreference can freeze on long names; simplify the pattern');
      }
      if (max > 1 && base.risky) {
        fail('nested quantifier or alternation in a repeated group (catastrophic backtracking risk)');
      }

      const variable = max > min || !!base.variable;
      // Strong pieces can trade many characters with a neighbour;
      // a merely-optional fixed piece can only be in or out.
      const strong = max > 1 || !!base.variable || !!base.lookaroundStrong;
      return {
        charset: base.charset,
        min,
        nullable: min === 0 || !!base.nullable,
        zeroWidth: !!base.zeroWidth,
        weight: base.zeroWidth && !base.lookaroundStrong ? 0
          : strong ? 1 : variable ? 0.25 : 0,
        lenMin: base.lenMin * min,
        lenMax: base.lenMax === 0 ? 0 : base.lenMax * max,
        variable,
        risky: !!base.isGroup || quantified,
      };
    }

    function parseGroup(ic) {
      // pattern[i] === '('
      i += 1;
      let lookaround = false;
      let groupIc = ic;
      if (pattern[i] === '?') {
        const rest = pattern.slice(i);
        let m;
        if ((m = /^\?(?::)/.exec(rest))) i += m[0].length;
        else if ((m = /^\?(?:=|!|<=|<!)/.exec(rest))) { lookaround = true; i += m[0].length; }
        else if ((m = /^\?<[A-Za-z_$][\w$]*>/.exec(rest))) i += m[0].length;
        else if ((m = /^\?([a-z]*)(?:-([a-z]*))?:/.exec(rest))) {
          if (m[1].includes('i')) groupIc = true;
          if (m[2] && m[2].includes('i')) groupIc = false;
          i += m[0].length;
        } else if ((m = /^\?([a-z]*)(?:-([a-z]*))?\)/.exec(rest))) {
          // Standalone flag group (?i): applies to the rest of the
          // enclosing sequence, consumes no characters itself.
          i += m[0].length;
          let next = ic;
          if (m[1].includes('i')) next = true;
          if (m[2] && m[2].includes('i')) next = false;
          return { setIc: next };
        } else {
          i += 1; // unknown syntax: RegExp above already judged it
        }
      }
      const branches = parseAlternation(groupIc);
      if (pattern[i] === ')') i += 1;

      let charset = [];
      let risky = branches.length > 1;
      let anyVariable = false;
      let anyStrong = false;
      let nullable = false;
      const branchRanges = [];
      const branchFirst = [];
      for (const branch of branches) {
        let lenMin = 0;
        let lenMax = 0;
        let branchNullable = true;
        const first = [];
        for (const token of branch) {
          charset = charset.concat(token.charset);
          if (token.risky) risky = true;
          if (token.variable) anyVariable = true;
          if (token.weight >= 1) anyStrong = true;
          lenMin += token.lenMin;
          lenMax += token.lenMax;
          if (branchNullable && !token.zeroWidth) {
            first.push(...token.charset);
            if (!token.nullable) branchNullable = false;
          }
        }
        if (branchNullable) nullable = true;
        branchRanges.push([lenMin, lenMax]);
        branchFirst.push(first);
      }
      let ambiguous = false;
      if (branches.length > 1) {
        if (nullable) ambiguous = true;
        for (let a = 0; a < branchFirst.length && !ambiguous; a++) {
          for (let b = a + 1; b < branchFirst.length; b++) {
            if (intersect(branchFirst[a], branchFirst[b])) { ambiguous = true; break; }
          }
        }
      }
      const rangesDiffer = branchRanges.some(r =>
        r[0] !== branchRanges[0][0] || r[1] !== branchRanges[0][1]);
      const variable = anyVariable || ambiguous || rangesDiffer;
      if (lookaround) {
        // Zero-width, but a lookaround containing a strong piece
        // rescans the name at every position it is tried, so it
        // counts as one strong piece in the surrounding chain.
        return {
          charset: ALL, lenMin: 0, lenMax: 0, zeroWidth: true,
          lookaroundStrong: anyStrong, variable: false,
          nullable: true, risky, isGroup: true,
        };
      }
      return {
        charset, lenMin: Math.min(...branchRanges.map(r => r[0])),
        lenMax: Math.max(...branchRanges.map(r => r[1])),
        variable, nullable, risky, isGroup: true,
      };
    }

    parseAlternation(!!ignoreCase);
    return problem;
  }

  function applyCase(stem, mode) {
    switch (mode) {
      case 'lower': return stem.toLowerCase();
      case 'upper': return stem.toUpperCase();
      case 'title': return stem.toLowerCase().replace(/(^|[\s\-_./])(\p{L})/gu, (m, a, b) => a + b.toUpperCase());
      case 'sentence': {
        const s = stem.toLowerCase();
        return s.replace(/^\s*(\p{L})/u, (m, a) => m.slice(0, m.length - 1) + a.toUpperCase());
      }
      case 'camel': case 'pascal': {
        // Unicode letters/digits are word characters: café stays café,
        // it must not be mangled to caf by an ASCII-only split.
        const words = stem.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
        if (!words.length) return stem;
        return words.map((w, i) => {
          const low = w.toLowerCase();
          if (mode === 'camel' && i === 0) return low;
          const chars = [...low];
          return chars[0].toUpperCase() + chars.slice(1).join('');
        }).join('');
      }
      case 'kebab': return stem.trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '');
      case 'snake': return stem.trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '_').replace(/^_+|_+$/g, '');
      default: return stem;
    }
  }

  function pad2(n) { return String(n).padStart(2, '0'); }
  function formatDate(ms, format) {
    const d = new Date(Number(ms));
    if (!Number.isFinite(d.getTime())) return '';
    const map = {
      YYYY: String(d.getFullYear()).padStart(4, '0'),
      MM: pad2(d.getMonth() + 1), DD: pad2(d.getDate()),
      HH: pad2(d.getHours()), mm: pad2(d.getMinutes()), ss: pad2(d.getSeconds()),
    };
    return String(format).replace(/YYYY|MM|DD|HH|mm|ss/g, t => map[t]);
  }

  function parentName(dir) {
    const parts = String(dir || '').split('/').filter(Boolean);
    return parts.length ? parts[parts.length - 1] : '';
  }

  function metadataValue(template, entry, index, extNoDot) {
    const size = Number(entry.size) || 0;
    const d = new Date(Number(entry.mtimeMs) || 0);
    const values = {
      sizeKB: String(Math.max(0, Math.round(size / 1024))) + 'KB',
      sizeMB: (Math.max(0, size) / 1048576).toFixed(2).replace('.', '-') + 'MB',
      ext: extNoDot || 'noext',
      parent: parentName(entry.dir),
      index: String(index + 1),
      year: Number.isFinite(d.getTime()) ? String(d.getFullYear()) : '',
      month: Number.isFinite(d.getTime()) ? pad2(d.getMonth() + 1) : '',
      day: Number.isFinite(d.getTime()) ? pad2(d.getDate()) : '',
    };
    return String(template || '').replace(/\{([A-Za-z]+)\}/g, (m, k) =>
      META_TOKENS.includes(k) ? values[k] : '');
  }

  function joinPart(stem, part, separator, position) {
    if (!part) return stem;
    if (!stem) return part;
    return position === 'prefix' ? part + separator + stem : stem + separator + part;
  }

  /* Check and compile the find pattern once per plan. */
  function prepareRegex(rules) {
    const problem = regexProblem(rules.find, rules.regexIgnoreCase);
    if (problem) return { problem };
    return { re: new RegExp(rules.find, 'g' + (rules.regexIgnoreCase ? 'i' : '')) };
  }

  /* Compute the new name for one entry. Returns {name} or {error}. */
  function computeName(entry, rules, index, nowMs, preparedRegex) {
    const r = rules;
    const { stem: origStem, ext: origExt } = splitName(entry.name);
    let stem = origStem;

    if (r.find) {
      if (r.useRegex) {
        // buildPlan prepares (checks + compiles) the pattern once
        // for the whole batch instead of once per file.
        const prepared = preparedRegex || prepareRegex(r);
        if (prepared.problem) return { error: prepared.problem };
        stem = stem.replace(prepared.re, r.replace);
      } else if (r.regexIgnoreCase) {
        const esc = r.find.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        stem = stem.replace(new RegExp(esc, 'gi'), () => r.replace);
      } else {
        stem = stem.split(r.find).join(r.replace);
      }
    }
    if (r.stripDiacritics) stem = stem.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    stem = applyCase(stem, r.caseMode);
    if (r.collapseSpaces) stem = stem.replace(/\s+/g, ' ');
    if (r.trim) stem = stem.trim();
    if (r.spacesTo) stem = stem.replace(/ /g, r.spacesTo);

    stem = r.prefix + stem + r.suffix;

    if (r.date.enabled) {
      const ms = r.date.source === 'now' ? (nowMs || Date.now()) : entry.mtimeMs;
      stem = joinPart(stem, formatDate(ms, r.date.format), r.date.separator, r.date.position);
    }
    let ext = origExt;
    if (r.extension.mode === 'lower') ext = ext.toLowerCase();
    else if (r.extension.mode === 'upper') ext = ext.toUpperCase();
    else if (r.extension.mode === 'remove') ext = '';
    else if (r.extension.mode === 'set') ext = r.extension.value ? '.' + r.extension.value : ext;

    if (r.metadata.enabled) {
      const part = metadataValue(r.metadata.template, entry, index, ext.replace(/^\./, ''));
      stem = joinPart(stem, part, r.metadata.separator, r.metadata.position);
    }
    if (r.numbering.enabled) {
      const n = r.numbering.start + index * r.numbering.step;
      const text = (n < 0 ? '-' : '') + String(Math.abs(n)).padStart(r.numbering.pad, '0');
      stem = joinPart(stem, text, r.numbering.separator, r.numbering.position);
    }
    if (!stem.trim()) return { error: 'empty name before the extension' };
    return { name: stem + ext, stem, ext };
  }

  /* Why a candidate name is not acceptable, or null when it is fine.
     This is the traversal guard: any separator, NUL, "." or ".."
     makes the name invalid, so targets always stay in their folder. */
  function nameProblem(name) {
    if (typeof name !== 'string' || name.length === 0) return 'empty name';
    if (name === '.' || name === '..') return 'reserved name "' + name + '"';
    if (name.includes('/') || name.includes('\\')) return 'contains a path separator';
    if (/[\u0000-\u001f\u007f]/.test(name)) return 'contains control characters';
    const { stem } = splitName(name);
    if (!stem || !stem.trim()) return 'empty name before the extension';
    if (byteLen(name) > MAX_NAME_BYTES) return 'longer than ' + MAX_NAME_BYTES + ' bytes';
    if (/[. ]$/.test(name)) return 'ends with a dot or space';
    return null;
  }

  function validateEntry(input) {
    if (!input || typeof input !== 'object') return null;
    const dir = typeof input.dir === 'string' ? input.dir : '';
    const name = typeof input.name === 'string' ? input.name : '';
    if (!dir.startsWith('/') || dir.includes('\u0000') || dir.length > 4096) return null;
    if (!name || name.includes('/') || name.includes('\u0000') || name === '.' || name === '..') return null;
    if (byteLen(name) > MAX_NAME_BYTES) return null;
    return {
      id: cleanText(String(input.id == null ? '' : input.id), 64) || (dir + '/' + name),
      dir: dir.length > 1 ? dir.replace(/\/+$/, '') : dir,
      name,
      size: Math.max(0, Number(input.size) || 0),
      mtimeMs: Number(input.mtimeMs) || 0,
      isDir: !!input.isDir,
    };
  }

  function naturalCompare(a, b) {
    return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' });
  }
  function sortEntries(entries, mode) {
    const list = entries.slice();
    if (mode === 'name-desc') list.sort((x, y) => naturalCompare(y.name, x.name));
    else if (mode === 'mtime') list.sort((x, y) => (x.mtimeMs - y.mtimeMs) || naturalCompare(x.name, y.name));
    else if (mode === 'mtime-desc') list.sort((x, y) => (y.mtimeMs - x.mtimeMs) || naturalCompare(x.name, y.name));
    else if (mode === 'size') list.sort((x, y) => (x.size - y.size) || naturalCompare(x.name, y.name));
    else if (mode === 'size-desc') list.sort((x, y) => (y.size - x.size) || naturalCompare(x.name, y.name));
    else list.sort((x, y) => naturalCompare(x.dir + '/' + x.name, y.dir + '/' + y.name));
    return list;
  }

  /* Build a full preview plan.
     entries: validated entries. existingByDir: optional Map/object of
     dir -> array of names currently on disk (from the main process);
     without it only in-plan conflicts are reported.
     Row status: ok | unchanged | conflict | invalid. */
  function buildPlan(rawEntries, rawRules, existingByDir, nowMs) {
    const rules = validateRules(rawRules);
    const entries = [];
    const seenSource = new Set();
    for (const raw of (Array.isArray(rawEntries) ? rawEntries : []).slice(0, MAX_ENTRIES)) {
      const e = validateEntry(raw);
      if (!e) continue;
      const key = e.dir + '\u0000' + e.name;
      if (seenSource.has(key)) continue;
      seenSource.add(key);
      entries.push(e);
    }
    const truncated = Array.isArray(rawEntries) && rawEntries.length > MAX_ENTRIES;

    const preparedRegex = rules.find && rules.useRegex ? prepareRegex(rules) : null;
    // Wall-clock budget for the regex across the whole batch: the
    // static guard bounds one name, but an allowed quadratic
    // pattern (a*a*b, ~4ms on a 255-byte name) over 5,000 long
    // names would still freeze the preview for ~20s. Past the
    // budget the remaining rows are invalid with a clear reason
    // and Apply stays disabled; the preview always returns.
    const regexDeadline = preparedRegex && !preparedRegex.problem
      ? Date.now() + REGEX_BATCH_BUDGET_MS : 0;
    let regexTooSlow = false;
    const rows = entries.map((entry, index) => {
      if (regexDeadline && index > 0 && index % 16 === 0 && Date.now() > regexDeadline) {
        regexTooSlow = true;
      }
      const computed = regexTooSlow
        ? { error: 'regular expression too slow on this batch; simplify it or rename fewer files at a time' }
        : computeName(entry, rules, index, nowMs, preparedRegex);
      const row = {
        id: entry.id, dir: entry.dir, from: entry.name,
        to: computed.name || entry.name, isDir: entry.isDir,
        size: entry.size, mtimeMs: entry.mtimeMs,
        status: 'ok', reasons: [],
      };
      if (computed.error) { row.status = 'invalid'; row.reasons.push(computed.error); return row; }
      const problem = nameProblem(row.to);
      if (problem) { row.status = 'invalid'; row.reasons.push(problem); return row; }
      if (row.to === row.from) { row.status = 'unchanged'; row.reasons.push('name does not change'); }
      return row;
    });

    // In-plan duplicate targets (exact and case-insensitive).
    // Unchanged rows keep their names, so they occupy them: a changed
    // row landing on an unchanged row's name is a conflict even
    // before the on-disk check runs.
    const targetExact = new Map();
    const targetFold = new Map();
    for (const row of rows) {
      if (row.status !== 'unchanged') continue;
      targetExact.set(row.dir + '\u0000' + row.to, row);
      if (!targetFold.has(row.dir + '\u0000' + row.to.toLowerCase())) {
        targetFold.set(row.dir + '\u0000' + row.to.toLowerCase(), row);
      }
    }
    for (const row of rows) {
      if (row.status === 'invalid' || row.status === 'unchanged') continue;
      const exact = row.dir + '\u0000' + row.to;
      const fold = row.dir + '\u0000' + row.to.toLowerCase();
      if (targetExact.has(exact)) {
        row.status = 'conflict';
        row.reasons.push('another file also becomes "' + row.to + '"');
        const other = targetExact.get(exact);
        if (other.status === 'ok') { other.status = 'conflict'; other.reasons.push('another file also becomes "' + other.to + '"'); }
      } else if (targetFold.has(fold)) {
        row.status = 'conflict';
        row.reasons.push('clashes with "' + targetFold.get(fold).to + '" on case-insensitive filesystems');
        const other = targetFold.get(fold);
        if (other.status === 'ok') { other.status = 'conflict'; other.reasons.push('clashes with "' + row.to + '" on case-insensitive filesystems'); }
      }
      if (!targetExact.has(exact)) targetExact.set(exact, row);
      if (!targetFold.has(fold)) targetFold.set(fold, row);
    }

    // A folder and anything inside it cannot both be renamed in one
    // batch: staging the folder moves the child's path, so the child
    // rename (and its rollback) would aim at a folder that is no
    // longer there. Block it in preview; rename in separate batches.
    const changedByPath = new Map();
    for (const row of rows) {
      if (row.status !== 'ok') continue;
      changedByPath.set((row.dir === '/' ? '' : row.dir) + '/' + row.from, row);
    }
    for (const row of rows) {
      if (row.status !== 'ok') continue;
      const parts = row.dir.split('/').filter(Boolean);
      for (let depth = 1; depth <= parts.length; depth++) {
        const ancestor = changedByPath.get('/' + parts.slice(0, depth).join('/'));
        if (ancestor && ancestor !== row) {
          row.status = 'conflict';
          row.reasons.push('its folder "' + ancestor.from + '" is also being renamed; rename folder and contents in separate batches');
          if (ancestor.status === 'ok') {
            ancestor.status = 'conflict';
            ancestor.reasons.push('contents inside it are also being renamed; rename folder and contents in separate batches');
          }
          break;
        }
      }
    }

    // Targets that already exist on disk. A target that is the source
    // of another changed row is fine: apply stages through temporary
    // names, so swaps and chains work.
    if (existingByDir) {
      const vacating = new Set(rows.filter(r => r.status === 'ok')
        .map(r => r.dir + '\u0000' + r.from));
      const foldByDir = new Map();
      for (const row of rows) {
        if (row.status !== 'ok') continue;
        const names = existingByDir instanceof Map
          ? existingByDir.get(row.dir) : existingByDir[row.dir];
        if (!names) continue;
        const set = names instanceof Set ? names : new Set(names);
        if (set.has(row.to) && !vacating.has(row.dir + '\u0000' + row.to)) {
          row.status = 'conflict';
          row.reasons.push('"' + row.to + '" already exists in this folder');
          continue;
        }
        // Case-only clash with a name already on disk (not in the
        // batch): fatal on case-insensitive filesystems, and the
        // preview already promises to flag case-only clashes. A
        // vacating source (own case-only rename, swap) is exempt.
        if (!foldByDir.has(row.dir)) {
          const fold = new Map();
          for (const n of set) if (!fold.has(n.toLowerCase())) fold.set(n.toLowerCase(), n);
          foldByDir.set(row.dir, fold);
        }
        const clash = foldByDir.get(row.dir).get(row.to.toLowerCase());
        if (clash && clash !== row.to && !vacating.has(row.dir + '\u0000' + clash)) {
          row.status = 'conflict';
          row.reasons.push('clashes with "' + clash + '" already in this folder on case-insensitive filesystems');
        }
      }
    }

    const summary = { total: rows.length, ok: 0, unchanged: 0, conflict: 0, invalid: 0, truncated };
    for (const row of rows) summary[row.status] += 1;
    return { rules, rows, summary, canApply: summary.ok > 0 && summary.conflict === 0 && summary.invalid === 0 };
  }

  function validatePreset(input) {
    if (!input || typeof input !== 'object') return null;
    const name = cleanText(input.name, 60).trim();
    if (!name) return null;
    return { name, rules: validateRules(input.rules) };
  }
  function builtinPresets() {
    const mk = (name, patch) => {
      const rules = defaultRules();
      Object.assign(rules, patch);
      if (patch.numbering) rules.numbering = Object.assign(defaultRules().numbering, patch.numbering);
      if (patch.date) rules.date = Object.assign(defaultRules().date, patch.date);
      if (patch.metadata) rules.metadata = Object.assign(defaultRules().metadata, patch.metadata);
      if (patch.extension) rules.extension = Object.assign(defaultRules().extension, patch.extension);
      return { name, rules: validateRules(rules), builtin: true };
    };
    return [
      mk('Numbered sequence', { numbering: { enabled: true, start: 1, step: 1, pad: 3, position: 'suffix', separator: '-' } }),
      mk('Date prefix (modified)', { date: { enabled: true, format: 'YYYY-MM-DD', source: 'mtime', position: 'prefix', separator: '_' } }),
      mk('Clean web names', { caseMode: 'kebab', stripDiacritics: true, collapseSpaces: true, extension: { mode: 'lower' } }),
      mk('Lowercase everything', { caseMode: 'lower', extension: { mode: 'lower' } }),
      mk('Title Case', { caseMode: 'title' }),
      mk('Parent folder prefix', { metadata: { enabled: true, template: '{parent}', position: 'prefix', separator: '_' } }),
    ];
  }

  function csvCell(v) {
    let s = String(v == null ? '' : v);
    // Neutralise spreadsheet formula injection, including a formula
    // hiding behind leading spaces a spreadsheet may trim.
    if (/^[ \t]*[=+\-@|%]/.test(s) || /^[\t\r]/.test(s)) s = "'" + s;
    return '"' + s.replace(/"/g, '""') + '"';
  }
  function planToCsv(plan) {
    const lines = ['folder,current name,new name,status,notes'];
    for (const r of plan.rows) {
      lines.push([r.dir, r.from, r.to, r.status, r.reasons.join('; ')].map(csvCell).join(','));
    }
    return lines.join('\r\n') + '\r\n';
  }
  function planToJson(plan) {
    return JSON.stringify({
      app: 'ARJO Rename', kind: 'rename-plan', version: 1,
      rules: plan.rules, summary: plan.summary,
      rows: plan.rows.map(r => ({ folder: r.dir, from: r.from, to: r.to, status: r.status, reasons: r.reasons })),
    }, null, 2) + '\n';
  }

  return {
    MAX_ENTRIES, MAX_NAME_BYTES, MAX_PRESETS, CASE_MODES, EXT_MODES, DATE_FORMATS, META_TOKENS,
    cleanText, byteLen, splitName, defaultRules, validateRules, regexProblem,
    applyCase, formatDate, metadataValue, computeName, nameProblem,
    validateEntry, sortEntries, buildPlan, validatePreset, builtinPresets,
    planToCsv, planToJson,
  };
});
