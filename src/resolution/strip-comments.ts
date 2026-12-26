/**
 * Per-language comment stripper for framework route extractors.
 *
 * Replaces comment characters and string-literal contents that hide
 * routing-shaped text with spaces (NOT removal) so that source offsets
 * are preserved. This means `match.index` from a regex run on the
 * stripped output still maps to the same line in the original source.
 *
 * Example:
 *   Input:  "x = 1  # path('/fake/', V)\n real = 2"
 *   Output: "x = 1                       \n real = 2"
 *
 * Why strip strings/docstrings as well as comments? Python module/class
 * docstrings are a common source of false positives — they often contain
 * `path('/example/', View)` examples in usage docs. We treat triple-quoted
 * strings the same as comments. Single-line strings stay intact (a `#`
 * inside a Python string is NOT a comment).
 *
 * Scope: this is a pragmatic, regex-supporting helper, not a full parser.
 * It does NOT try to detect JS regex literals, Python f-string expressions,
 * or shell-style heredocs. Those edge cases are not load-bearing for the
 * `path(...)`, `Route::get(...)`, `app.get(...)` style patterns that
 * framework extractors scan for.
 */

/**
 * Text before a `/` (up to ~32 chars) after which that `/` can open a regex
 * literal rather than divide: expression-start punctuation or a keyword.
 * A heuristic — callers that act on a guess must tolerate it being wrong.
 */
export const REGEX_START_BEFORE = /(?:^|[=(:,)!&|?;{}\[\]+*%~^<>-]|\b(?:return|throw|case|yield|await|else|do|typeof|void|delete|new|in|of|instanceof))\s*$/;

/**
 * Both callers try opening slashes in order and skip a whole regex on
 * success. So any state reached twice must have failed the first time.
 * Only keep states once failed searches have read a file's worth of text.
 */
function makeRegexCloser(src: string): (start: number) => number {
  let missed = 0;
  let seen: Uint8Array | undefined;
  return start => {
    let state = 1; // bit 1 outside a character class, bit 2 inside
    let i = start + 1;
    for (; i < src.length; i++) {
      const c = src[i];
      if (c === '\n') break;
      if (seen) {
        if (seen[i]! & state) return -1;
        seen[i] = seen[i]! | state;
      }
      // Skip the escaped character (even a newline) without marking it.
      if (c === '\\') i++;
      else if (c === '[') state = 2;
      else if (c === ']') state = 1;
      else if (c === '/' && state === 1) return i;
    }
    missed += i - start;
    if (!seen && missed > src.length) seen = new Uint8Array(src.length);
    return -1;
  };
}

/**
 * Blank string contents while preserving quotes and offsets. Template
 * interpolations are blanked too; callers checking executable expressions
 * must conservatively inspect those expressions in the original source.
 * `regexLiterals`, when given, receives the offsets of the opening and
 * closing `/` of every span read as a regex literal (left as is).
 */
export function blankStringContents(text: string, regexLiterals?: number[]): string {
  const regexClose = makeRegexCloser(text);
  // Blanked runs are spaces, and the text between them is copied by the
  // slice, as BlankedText does for the strippers.
  const parts: string[] = [];
  let copied = 0;
  const blank = (start: number, end: number): void => {
    if (end <= start) return;
    parts.push(text.slice(copied, start), ' '.repeat(end - start));
    copied = end;
  };
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i]!;
    // A quote inside a JS regex is data, not the beginning of a string.
    // Expression-start punctuation and keywords distinguish these from division.
    if (c === '/' && REGEX_START_BEFORE.test(text.slice(Math.max(0, i - 32), i))) {
      const end = regexClose(i);
      if (end >= 0) {
        regexLiterals?.push(i, end);
        i = end + 1;
        continue;
      }
    }
    if (c === '"' || c === "'" || c === '`') {
      const quote = c;
      i++;
      // An escape blanks both its characters, an escaped newline too; a
      // template's own newlines stay.
      let run = i;
      while (i < n && text[i] !== quote) {
        if (text[i] === '\\' && i + 1 < n) {
          i += 2;
          continue;
        }
        if (quote !== '`' && text[i] === '\n') break;
        if (text[i] === '\n') {
          blank(run, i);
          run = i + 1;
        }
        i++;
      }
      blank(run, i);
      if (i < n && text[i] === quote) i++;
      continue;
    }
    i++;
  }
  if (copied === 0) return text;
  parts.push(text.slice(copied));
  return parts.join('');
}

/**
 * JavaScript or TypeScript with everything but code blanked, offsets and line
 * breaks kept: comments, and the contents of strings, templates and regexes.
 * Read in one pass, so a comment's opening inside a regex (`/\/*$/`) is the
 * regex's, and a quote inside a comment opens nothing.
 */
export function blankNonCode(text: string): string {
  const regexClose = makeRegexCloser(text);
  const parts: string[] = [];
  let copied = 0;
  const blank = (start: number, end: number): void => {
    if (end <= start) return;
    parts.push(text.slice(copied, start), text.slice(start, end).replace(/[^\r\n]/g, ' '));
    copied = end;
  };
  const n = text.length;
  /** The place after the string or template whose quote is at `i`. */
  const pastQuoted = (i: number): number => {
    const quote = text[i++]!;
    while (i < n && text[i] !== quote) {
      if (text[i] === '\\') i += 2;
      else if (quote !== '`' && text[i] === '\n') return i;
      else if (quote === '`' && text[i] === '$' && text[i + 1] === '{') i = pastInterpolation(i + 2);
      else i++;
    }
    return Math.min(n, i + 1);
  };
  /** The place after the `}` that closes a template's `${`. */
  const pastInterpolation = (i: number): number => {
    for (let depth = 1; i < n; ) {
      const c = text[i];
      if (c === '"' || c === "'" || c === '`') { i = pastQuoted(i); continue; }
      if (c === '{') depth++;
      i++;
      if (c === '}' && --depth === 0) break;
    }
    return i;
  };
  // Where the code read so far ends, comments and space after it left out.
  let code = 0;
  for (let i = 0; i < n; ) {
    const c = text[i]!;
    let end = i + 1;
    if (c === '/' && (text[i + 1] === '/' || text[i + 1] === '*')) {
      const close = text[i + 1] === '/' ? text.indexOf('\n', i) : text.indexOf('*/', i + 2);
      end = close < 0 ? n : text[i + 1] === '/' ? close : close + 2;
      blank(i, end);
      i = end;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      end = pastQuoted(i);
      blank(i + 1, end - 1);
    } else if (c === '/' && REGEX_START_BEFORE.test(text.slice(Math.max(0, code - 32), code))) {
      const close = regexClose(i);
      if (close >= 0) {
        end = close + 1;
        blank(i + 1, close);
      }
    }
    if (!/\s/.test(c)) code = end;
    i = end;
  }
  parts.push(text.slice(copied));
  return parts.join('');
}

export type CommentLang =
  | 'python'
  | 'javascript'
  | 'typescript'
  | 'php'
  | 'ruby'
  | 'java'
  | 'csharp'
  | 'swift'
  | 'go'
  | 'rust'
  | 'c'
  | 'cpp'
  | 'erlang';

/**
 * A synthesis run's memo of stripped text, keyed by language and by the exact
 * content string (the run's file cache hands every pass the same string, so a
 * lookup is a pointer compare after the first hash). Roughly 30 passes each
 * strip every file of their languages; without it a 13k-file repository
 * stripped each one per pass. Bounded by `STRIP_MEMO_BYTES`.
 */
let stripMemo: Map<CommentLang, Map<string, string>> | null = null;
let stripMemoBytes = 0;
const STRIP_MEMO_BYTES = 256 * 1024 * 1024;

/** Run `work` with stripped text memoized; the memo is dropped when it settles. */
export async function withStripMemo<T>(work: () => Promise<T>): Promise<T> {
  const prev = stripMemo;
  const prevBytes = stripMemoBytes;
  stripMemo = new Map();
  stripMemoBytes = 0;
  try {
    return await work();
  } finally {
    stripMemo = prev;
    stripMemoBytes = prevBytes;
  }
}

/** Languages that share one stripper share one memo entry (JS and TS strip identically). */
function stripperKey(lang: CommentLang): CommentLang {
  switch (lang) {
    case 'typescript':
      return 'javascript';
    case 'csharp':
    case 'swift':
    case 'c':
    case 'cpp':
      return 'java';
    default:
      return lang;
  }
}

export function stripCommentsForRegex(content: string, lang: CommentLang): string {
  if (!stripMemo) return stripUncached(content, lang);
  const key = stripperKey(lang);
  let byLang = stripMemo.get(key);
  const hit = byLang?.get(content);
  if (hit !== undefined) return hit;
  const out = stripUncached(content, lang);
  if (stripMemoBytes + out.length <= STRIP_MEMO_BYTES) {
    if (!byLang) stripMemo.set(key, (byLang = new Map()));
    byLang.set(content, out);
    stripMemoBytes += out.length;
  }
  return out;
}

function stripUncached(content: string, lang: CommentLang): string {
  switch (lang) {
    case 'python':
      return stripPython(content);
    case 'ruby':
      return stripRuby(content);
    case 'rust':
      return stripRust(content);
    case 'erlang':
      return stripErlang(content);
    case 'php':
      return stripPhp(content);
    case 'go':
      return stripGo(content);
    case 'javascript':
    case 'typescript':
    case 'java':
    case 'csharp':
    case 'swift':
    case 'c':
    case 'cpp':
      return stripCStyle(content, /* allowSingleQuoteStrings */ lang === 'javascript' || lang === 'typescript');
    default:
      return content;
  }
}

/**
 * A source with ranges blanked, keeping newlines so line numbers computed
 * downstream remain valid. The strippers scan forward, so ranges arrive in
 * order and the text between them is copied by the slice: a file used to be
 * split into an array of characters and joined back, which made stripping one
 * of the larger costs of resolving a big repo.
 */
class BlankedText {
  private readonly parts: string[] = [];
  /** Where the text not yet in `parts` starts. */
  private copied = 0;

  constructor(private readonly src: string) {}

  blank(start: number, end: number): void {
    if (end <= start) return;
    const { src, parts } = this;
    parts.push(src.slice(this.copied, start));
    let at = start;
    for (let nl = start; nl < end; nl++) {
      if (src[nl] !== '\n') continue;
      parts.push(' '.repeat(nl - at), '\n');
      at = nl + 1;
    }
    parts.push(' '.repeat(end - at));
    this.copied = end;
  }

  text(): string {
    this.parts.push(this.src.slice(this.copied));
    return this.parts.join('');
  }
}

// ---------- Python ----------

function stripPython(src: string): string {
  const out = new BlankedText(src);
  let i = 0;
  const n = src.length;

  while (i < n) {
    const c = src[i]!;
    const c2 = src[i + 1] ?? '';
    const c3 = src[i + 2] ?? '';

    // Triple-quoted string: """...""" or '''...'''
    if ((c === '"' || c === "'") && c2 === c && c3 === c) {
      const quote = c;
      const start = i;
      i += 3;
      while (i < n) {
        if (src[i] === '\\' && i + 1 < n) {
          i += 2;
          continue;
        }
        if (src[i] === quote && src[i + 1] === quote && src[i + 2] === quote) {
          i += 3;
          break;
        }
        i++;
      }
      out.blank(start, i);
      continue;
    }

    // Single-line string: '...' or "..."
    if (c === '"' || c === "'") {
      const quote = c;
      i++;
      while (i < n && src[i] !== quote) {
        if (src[i] === '\\' && i + 1 < n) {
          i += 2;
          continue;
        }
        if (src[i] === '\n') break; // unterminated
        i++;
      }
      if (i < n && src[i] === quote) i++;
      continue;
    }

    // Line comment
    if (c === '#') {
      const start = i;
      while (i < n && src[i] !== '\n') i++;
      out.blank(start, i);
      continue;
    }

    i++;
  }

  return out.text();
}

// ---------- Ruby ----------

function stripRuby(src: string): string {
  const out = new BlankedText(src);
  let i = 0;
  const n = src.length;
  let atLineStart = true;

  while (i < n) {
    const c = src[i]!;

    // =begin / =end block comments must be at start of line (after optional whitespace)
    if (atLineStart && c === '=' && src.startsWith('=begin', i)) {
      const start = i;
      // consume to matching =end at line start
      i += '=begin'.length;
      while (i < n) {
        if (src[i] === '\n') {
          // check next line for =end
          let j = i + 1;
          while (j < n && (src[j] === ' ' || src[j] === '\t')) j++;
          if (src.startsWith('=end', j)) {
            i = j + '=end'.length;
            // consume rest of that line
            while (i < n && src[i] !== '\n') i++;
            break;
          }
        }
        i++;
      }
      out.blank(start, i);
      atLineStart = i > 0 && src[i - 1] === '\n';
      continue;
    }

    // String literals
    if (c === '"' || c === "'") {
      const quote = c;
      i++;
      while (i < n && src[i] !== quote) {
        if (src[i] === '\\' && i + 1 < n) {
          i += 2;
          continue;
        }
        if (src[i] === '\n') break;
        i++;
      }
      if (i < n && src[i] === quote) i++;
      atLineStart = false;
      continue;
    }

    // Line comment
    if (c === '#') {
      const start = i;
      while (i < n && src[i] !== '\n') i++;
      out.blank(start, i);
      atLineStart = false;
      continue;
    }

    if (c === '\n') {
      atLineStart = true;
      i++;
      continue;
    }
    if (c === ' ' || c === '\t') {
      // whitespace doesn't change atLineStart
      i++;
      continue;
    }
    atLineStart = false;
    i++;
  }

  return out.text();
}

// ---------- C-style (JS/TS/Java/C#/Swift) ----------

function stripCStyle(src: string, allowSingleQuoteStrings: boolean): string {
  // Unchanged text is copied in slices and only comments are rewritten: on a
  // whole project this runs over every JS/TS file, where a char array cost
  // more than the regex passes that read the result.
  const parts: string[] = [];
  let copied = 0;
  let i = 0;
  const n = src.length;

  while (i < n) {
    const c = src.charCodeAt(i);

    if (c === SLASH) {
      const c2 = src.charCodeAt(i + 1);
      // Block comment
      if (c2 === STAR) {
        const close = src.indexOf('*/', i + 2);
        const end = close === -1 ? n : close + 2;
        parts.push(src.slice(copied, i), blankSlice(src, i, end));
        i = copied = end;
        continue;
      }
      // Line comment
      if (c2 === SLASH) {
        const newline = src.indexOf('\n', i + 2);
        const end = newline === -1 ? n : newline;
        parts.push(src.slice(copied, i), blankSlice(src, i, end));
        i = copied = end;
        continue;
      }
    }

    // String literals
    if (c === DQUOTE || (allowSingleQuoteStrings && c === SQUOTE) || c === BACKTICK) {
      i++;
      while (i < n) {
        const d = src.charCodeAt(i);
        if (d === c) break;
        if (d === BACKSLASH && i + 1 < n) {
          i += 2;
          continue;
        }
        // Template literal can span lines; regular strings break on newline (treat as unterminated)
        if (c !== BACKTICK && d === NEWLINE) break;
        i++;
      }
      if (i < n && src.charCodeAt(i) === c) i++;
      continue;
    }

    i++;
  }

  if (copied === 0) return src;
  parts.push(src.slice(copied));
  const out = parts.join('');
  // Slices of a two-byte string stay two-byte even once the comments that
  // held its only non-Latin-1 characters are blanked, and the regex passes
  // run about a third slower over two-byte text. Re-encode such a result.
  return NON_LATIN1.test(out) ? out : Buffer.from(out, 'latin1').toString('latin1');
}

const NON_LATIN1 = /[^\x00-\xff]/;

const SLASH = 0x2f;
const STAR = 0x2a;
const DQUOTE = 0x22;
const SQUOTE = 0x27;
const BACKTICK = 0x60;
const BACKSLASH = 0x5c;
const NEWLINE = 0x0a;

/** `blankRange` for a slice: every UTF-16 unit but `\n` becomes a space. */
function blankSlice(src: string, start: number, end: number): string {
  return src.slice(start, end).replace(/[^\n]/g, ' ');
}

// ---------- PHP ----------

function stripPhp(src: string): string {
  const out = new BlankedText(src);
  let i = 0;
  const n = src.length;

  while (i < n) {
    const c = src[i]!;
    const c2 = src[i + 1] ?? '';

    // Block comment
    if (c === '/' && c2 === '*') {
      const start = i;
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) i++;
      if (i < n) i += 2;
      out.blank(start, i);
      continue;
    }

    // // line comment
    if (c === '/' && c2 === '/') {
      const start = i;
      while (i < n && src[i] !== '\n') i++;
      out.blank(start, i);
      continue;
    }

    // # line comment (PHP supports both)
    if (c === '#') {
      const start = i;
      while (i < n && src[i] !== '\n') i++;
      out.blank(start, i);
      continue;
    }

    // String literals: ', ", ` (PHP doesn't really use backticks for strings,
    // but it does have shell-exec backticks; treating as a string is fine here)
    if (c === '"' || c === "'" || c === '`') {
      const quote = c;
      i++;
      while (i < n && src[i] !== quote) {
        if (src[i] === '\\' && i + 1 < n) {
          i += 2;
          continue;
        }
        if (src[i] === '\n') break;
        i++;
      }
      if (i < n && src[i] === quote) i++;
      continue;
    }

    i++;
  }

  return out.text();
}

// ---------- Go ----------

function stripGo(src: string): string {
  const out = new BlankedText(src);
  let i = 0;
  const n = src.length;

  while (i < n) {
    const c = src[i]!;
    const c2 = src[i + 1] ?? '';

    // Block comment
    if (c === '/' && c2 === '*') {
      const start = i;
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) i++;
      if (i < n) i += 2;
      out.blank(start, i);
      continue;
    }

    // Line comment
    if (c === '/' && c2 === '/') {
      const start = i;
      while (i < n && src[i] !== '\n') i++;
      out.blank(start, i);
      continue;
    }

    // Raw string with backticks (no escapes, can span lines)
    if (c === '`') {
      i++;
      while (i < n && src[i] !== '`') i++;
      if (i < n) i++;
      continue;
    }

    // Interpreted string with double quotes
    if (c === '"') {
      i++;
      while (i < n && src[i] !== '"') {
        if (src[i] === '\\' && i + 1 < n) {
          i += 2;
          continue;
        }
        if (src[i] === '\n') break;
        i++;
      }
      if (i < n && src[i] === '"') i++;
      continue;
    }

    // Rune literal with single quotes (handle as a tiny string)
    if (c === "'") {
      i++;
      while (i < n && src[i] !== "'") {
        if (src[i] === '\\' && i + 1 < n) {
          i += 2;
          continue;
        }
        if (src[i] === '\n') break;
        i++;
      }
      if (i < n && src[i] === "'") i++;
      continue;
    }

    i++;
  }

  return out.text();
}

// ---------- Rust ----------

function stripRust(src: string): string {
  const out = new BlankedText(src);
  let i = 0;
  const n = src.length;

  while (i < n) {
    const c = src[i]!;
    const c2 = src[i + 1] ?? '';

    // Nested block comment /* ... /* ... */ ... */
    if (c === '/' && c2 === '*') {
      const start = i;
      i += 2;
      let depth = 1;
      while (i < n && depth > 0) {
        if (src[i] === '/' && src[i + 1] === '*') {
          depth++;
          i += 2;
        } else if (src[i] === '*' && src[i + 1] === '/') {
          depth--;
          i += 2;
        } else {
          i++;
        }
      }
      out.blank(start, i);
      continue;
    }

    // Line comment
    if (c === '/' && c2 === '/') {
      const start = i;
      while (i < n && src[i] !== '\n') i++;
      out.blank(start, i);
      continue;
    }

    // String literals
    if (c === '"') {
      i++;
      while (i < n && src[i] !== '"') {
        if (src[i] === '\\' && i + 1 < n) {
          i += 2;
          continue;
        }
        i++;
      }
      if (i < n && src[i] === '"') i++;
      continue;
    }

    // Char literal — keep simple: skip 'x' or '\x'
    if (c === "'") {
      // Could be a lifetime, e.g. 'a, but those don't contain routing text
      i++;
      while (i < n && src[i] !== "'") {
        if (src[i] === '\\' && i + 1 < n) {
          i += 2;
          continue;
        }
        if (src[i] === '\n') break;
        i++;
      }
      if (i < n && src[i] === "'") i++;
      continue;
    }

    i++;
  }

  return out.text();
}

// ---------- Erlang ----------

/**
 * Erlang: `%` starts a line comment unless it sits inside a `"string"`, a
 * `'quoted atom'`, or is the character literal `$%`. Strings and quoted atoms
 * are left intact (a behaviour callback name can be a quoted atom); only the
 * comment text is blanked.
 */
function stripErlang(src: string): string {
  const out = new BlankedText(src);
  let i = 0;
  const n = src.length;

  while (i < n) {
    const c = src[i];

    if (c === '"' || c === "'") {
      const quote = c;
      i++;
      while (i < n && src[i] !== quote) {
        if (src[i] === '\\' && i + 1 < n) {
          i += 2;
          continue;
        }
        i++;
      }
      if (i < n) i++;
      continue;
    }

    // Character literal: `$x`, `$\n`, `$%` — the next char (or escape) is data.
    if (c === '$') {
      i++;
      if (i < n && src[i] === '\\') i++;
      i++;
      continue;
    }

    if (c === '%') {
      let end = i;
      while (end < n && src[end] !== '\n') end++;
      out.blank(i, end);
      i = end;
      continue;
    }

    i++;
  }

  return out.text();
}
