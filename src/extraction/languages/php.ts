import type { TreeNode as SyntaxNode } from '../parse-tree';
import { getNodeText, getChildByField } from '../tree-sitter-helpers';
import type { LanguageExtractor } from '../tree-sitter-types';

// include / require (+ _once) expression node types. These carry the
// file→file dependency in procedural PHP, where `include`/`require` — not
// namespace `use` — is how a file pulls in another (issue #660).
const PHP_INCLUDE_TYPES = new Set([
  'include_expression',
  'include_once_expression',
  'require_expression',
  'require_once_expression',
]);

/**
 * How an include built from the web server's root is written, followed by the
 * path appended to it: `$_SERVER['DOCUMENT_ROOT'] . '/inc/c.php'` is
 * `$_SERVER['DOCUMENT_ROOT']/inc/c.php` (#3298). The resolver places it under
 * the project's web root. No string literal's text starts with it: a
 * single-quoted string can't hold a bare `'`, and `$_SERVER` in a
 * double-quoted one is interpolation.
 */
export const PHP_DOCUMENT_ROOT = "$_SERVER['DOCUMENT_ROOT']";

/**
 * Extract the path a PHP include/require names without running code: a string
 * literal, or literals appended to the including file's own directory or to the
 * web server's root (#3298). Null for `include $var`, an interpolated string or
 * `$base . '/x'`. Mirrored in the kernel's php/imports.rs.
 */
function phpStaticIncludePath(node: SyntaxNode, source: string): string | null {
  // The path argument is the expression's first named child; the call-style
  // form `require("x")` wraps it in a parenthesized_expression.
  let arg: SyntaxNode | null = node.namedChild(0);
  if (arg?.type === 'parenthesized_expression') arg = arg.namedChild(0);
  if (!arg) return null;
  return arg.type === 'binary_expression' ? phpDirectoryIncludePath(arg, source) : phpLiteralText(arg, source);
}

/** A string's text, or null when it holds an interpolation or an escape. */
function phpLiteralText(arg: SyntaxNode, source: string): string | null {
  if (arg.type !== 'string' && arg.type !== 'encapsed_string') return null;
  const parts = arg.namedChildren;
  if (parts.some((c) => c.type !== 'string_content')) return null;
  return parts[0] ? getNodeText(parts[0], source) : '';
}

/**
 * `__DIR__ . '/inc/' . 'a.php'` or `dirname(__FILE__, 2) . '/a.php'`, with
 * `DIRECTORY_SEPARATOR` read as `/`, written relative to the including file: `./inc/a.php`. The appended text must
 * start with `/`, or the two run together, and name a file.
 * `$_SERVER['DOCUMENT_ROOT'] . '/inc/c.php'` is written behind PHP_DOCUMENT_ROOT.
 */
function phpDirectoryIncludePath(expr: SyntaxNode, source: string): string | null {
  // `a . b . c` nests to the left.
  const parts: SyntaxNode[] = [];
  let head: SyntaxNode | null = expr;
  while (head?.type === 'binary_expression') {
    const operator = getChildByField(head, 'operator');
    const right = getChildByField(head, 'right');
    if (!operator || getNodeText(operator, source) !== '.' || !right) return null;
    parts.unshift(right);
    head = getChildByField(head, 'left');
  }
  const served = !!head && phpIsDocumentRoot(head, source);
  const up = served ? 0 : head ? phpOwnDirectory(head, source) : null;
  if (up === null) return null;
  let appended = '';
  for (const part of parts) {
    const literal = phpLiteralText(part, source);
    if (literal !== null) appended += literal;
    else if (getNodeText(part, source).replace(/^\\+/, '') === 'DIRECTORY_SEPARATOR') appended += '/';
    else return null;
  }
  if (!appended.startsWith('/') || appended.endsWith('/')) return null;
  // PHP reads `//` as `/`.
  return (served ? `${PHP_DOCUMENT_ROOT}/` : up === 0 ? './' : '../'.repeat(up)) + appended.split('/').filter(Boolean).join('/');
}

/**
 * `$_SERVER['DOCUMENT_ROOT']`, in either quote and with any spacing inside the
 * brackets: the folder the web server serves.
 */
function phpIsDocumentRoot(node: SyntaxNode, source: string): boolean {
  if (node.type !== 'subscript_expression' || node.namedChildCount !== 2) return false;
  const [variable, key] = [node.namedChild(0), node.namedChild(1)];
  return variable?.type === 'variable_name' && !!key &&
    getNodeText(variable, source) === '$_SERVER' && phpLiteralText(key, source) === 'DOCUMENT_ROOT';
}

/**
 * The including file's directory, or one above it: `__DIR__`, `dirname(__FILE__)`,
 * `\dirname(__DIR__)`, `dirname(__FILE__, 2)`. The levels are a plain decimal of
 * at least 1 (`010` is octal in PHP), and a trailing comma is allowed.
 */
const PHP_OWN_DIRECTORY = /^(?:__DIR__|(\\?)dirname\((__FILE__|__DIR__)(?:,([1-9]\d*))?,?\))$/i;

/** How many directories above the including file's own `head` names, or null. */
function phpOwnDirectory(head: SyntaxNode, source: string): number | null {
  const dir = PHP_OWN_DIRECTORY.exec(getNodeText(head, source).replace(/\s+/g, ''));
  if (!dir) return null;
  if (dir[2] === undefined) return 0;
  if (dir[1] === '' && phpShadowsDirname(head, source)) return null;
  const up = Number(dir[3] ?? 1) - 1 + (dir[2].toUpperCase() === '__DIR__' ? 1 : 0);
  return up < 16 ? up : null;
}

const PHP_DIRNAME_SHADOWED = new WeakMap<SyntaxNode, boolean>();

/**
 * Whether an unqualified `dirname(…)` in the file reaches a function other than
 * PHP's: one a `use function` imports, or one declared in a namespace (in none,
 * that would redeclare the built-in, which PHP refuses). Read once per file.
 */
function phpShadowsDirname(node: SyntaxNode, source: string): boolean {
  let root = node;
  while (root.parent) root = root.parent;
  let shadowed = PHP_DIRNAME_SHADOWED.get(root);
  if (shadowed === undefined) {
    shadowed = root.descendantsOfType('namespace_use_declaration').some((use) => phpUseShadowsDirname(getNodeText(use, source))) ||
      (root.descendantsOfType('namespace_definition').length > 0 &&
        root.descendantsOfType('function_definition').some((fn) => {
          const name = getChildByField(fn, 'name');
          return !!name && getNodeText(name, source).toLowerCase() === 'dirname';
        }));
    PHP_DIRNAME_SHADOWED.set(root, shadowed);
  }
  return shadowed;
}

/**
 * Whether a `use` declaration binds the name `dirname` to a function other than
 * the global one: `use function A\b, Foo\dirname;`, `use Foo\{B, function
 * dirname};`, `use function Foo\x as dirname;`.
 */
function phpUseShadowsDirname(text: string): boolean {
  const parts = /^use\s+(function\s)?(.*?);?$/is.exec(text.trim());
  if (!parts) return false;
  const names = parts[2]!.trim();
  const group = /^([\w\\\s]*)\{(.*)\}$/s.exec(names);
  return (group ? group[2]! : names).split(',').some((raw) => {
    // In a mixed group, `function` marks each function on its own.
    const marked = /^function\s+(.*)$/is.exec(raw.trim());
    if (!parts[1] && !marked) return false;
    const [name = '', alias] = (marked ? marked[1]! : raw.trim()).split(/\s+as\s+/i);
    const path = `${group ? group[1]! : ''}${name}`.replace(/\s+/g, '').replace(/^\\+/, '');
    const local = alias ?? path.split('\\').pop()!;
    return local.trim().toLowerCase() === 'dirname' && path.toLowerCase() !== 'dirname';
  });
}

/** PHP built-in return types that can't be a method receiver (so no class to chain on). */
const PHP_NON_CLASS_RETURN = new Set([
  'array', 'string', 'int', 'integer', 'float', 'double', 'bool', 'boolean',
  'void', 'mixed', 'never', 'null', 'false', 'true', 'object', 'callable',
  'iterable', 'resource',
]);

/**
 * A method/function's declared return type, normalized to the class a chained
 * `->method()` could be called on (issue #608). `self` / `static` / `$this` are
 * kept as the marker `self` and resolved to the declaring class at resolution
 * time; a concrete type returns its short name; primitives / unions / nullable
 * non-class types return undefined.
 */
function extractPhpReturnType(node: SyntaxNode, source: string): string | undefined {
  let rt = getChildByField(node, 'return_type');
  if (!rt) return undefined;
  // Unwrap `?Type`. Union / intersection types are ambiguous — skip them.
  if (rt.type === 'optional_type') rt = rt.namedChild(0) ?? rt;
  if (!rt || rt.type === 'primitive_type') return undefined;

  const nameNode = rt.type === 'named_type' ? (rt.namedChild(0) ?? rt) : rt;
  const text = getNodeText(nameNode, source).trim().replace(/^\\/, '');
  if (!text) return undefined;
  const last = text.split('\\').pop() ?? text;
  const lc = last.toLowerCase();
  if (lc === 'self' || lc === 'static' || lc === 'this' || lc === '$this') return 'self';
  if (PHP_NON_CLASS_RETURN.has(lc)) return undefined;
  if (!/^[A-Za-z_]\w*$/.test(last)) return undefined; // union/intersection/complex
  return last;
}

/**
 * A PHP source's code, with inline HTML, comments, string contents and heredoc
 * bodies turned to spaces (newlines kept), offsets unchanged: what is left
 * outside `<?php … ?>`, quotes and comments is code.
 */
function phpCodeOnly(source: string): string {
  const out = source.split('');
  const blank = (from: number, to: number): void => {
    for (let k = from; k < to && k < out.length; k++) if (out[k] !== '\n' && out[k] !== '\r') out[k] = ' ';
  };
  const n = source.length;
  let i = 0;
  let inPhp = false;
  while (i < n) {
    if (!inPhp) {
      const open = source.indexOf('<?', i);
      const end = open < 0 ? n : open;
      blank(i, end);
      if (open < 0) break;
      inPhp = true;
      i = open + 2;
      continue;
    }
    const c = source[i]!;
    if (c === '?' && source[i + 1] === '>') {
      inPhp = false;
      i += 2;
    } else if ((c === '/' && source[i + 1] === '/') || (c === '#' && source[i + 1] !== '[')) {
      let j = i;
      while (j < n && source[j] !== '\n' && !(source[j] === '?' && source[j + 1] === '>')) j++;
      blank(i, j);
      i = j;
    } else if (c === '/' && source[i + 1] === '*') {
      const close = source.indexOf('*/', i + 2);
      const j = close < 0 ? n : close + 2;
      blank(i, j);
      i = j;
    } else if (c === '\'' || c === '"' || c === '`') {
      let j = i + 1;
      while (j < n && source[j] !== c) j += source[j] === '\\' ? 2 : 1;
      blank(i + 1, Math.min(j, n));
      i = j + 1;
    } else if (c === '<' && source.startsWith('<<<', i)) {
      const head = /^<<<[ \t]*(["']?)([A-Za-z_]\w*)\1\r?\n/.exec(source.slice(i, i + 200));
      if (!head) { i += 3; continue; }
      const closing = new RegExp(`^[ \\t]*${head[2]}\\b`, 'm');
      const bodyStart = i + head[0].length;
      const m = closing.exec(source.slice(bodyStart));
      const j = m ? bodyStart + m.index + m[0].length : n;
      blank(i, j);
      i = j;
    } else {
      i++;
    }
  }
  return out.join('');
}

/**
 * What a PHP 8.4 property's hook block holds, `$name{ get => …; }`: optional
 * attributes, `final` and `&`, then `get`, or `set` with or without a
 * parameter. A call in an offset, `$s{set($v)}`, has no `=>` or `{` after it.
 */
const PHP_HOOK_BLOCK = /^\s*(?:#\[[^\]]*\]\s*)*(?:final\b\s*)?&?\s*(?:get|set)\s*(?:=>|[{;]|\([^)]*\)\s*(?:=>|\{))/i;

/**
 * PHP before 8.0 also wrote a string offset with braces, `$code{0}` or
 * `$this->name{0}`. The grammar knows only brackets, and its recovery could
 * drop the whole function around such an offset (#3299). Outside strings,
 * comments and heredocs, braces right after a variable or a property name
 * can be nothing else, so they become brackets here, offsets kept. `${x}`,
 * `{$x}` and `$obj->{$name}` don't match.
 */
function phpBraceOffsetsAsBrackets(source: string): string {
  if (!/(?:\$|->)[A-Za-z_]\w*\{/.test(source)) return source;
  const code = phpCodeOnly(source);
  const offset = /(?:\$|->)[A-Za-z_]\w*\{/g;
  let out: string[] | null = null;
  for (let m = offset.exec(code); m; m = offset.exec(code)) {
    const open = m.index + m[0].length - 1;
    let depth = 0;
    let close = -1;
    for (let k = open; k < code.length; k++) {
      if (code[k] === '{') depth++;
      else if (code[k] === '}' && --depth === 0) { close = k; break; }
    }
    if (close < 0 || PHP_HOOK_BLOCK.test(code.slice(open + 1, close))) continue;
    out ??= source.split('');
    out[open] = '[';
    out[close] = ']';
  }
  return out ? out.join('') : source;
}

export const phpExtractor: LanguageExtractor = {
  preParse: phpBraceOffsetsAsBrackets,
  functionTypes: ['function_definition'],
  classTypes: ['class_declaration', 'trait_declaration'],
  methodTypes: ['method_declaration'],
  interfaceTypes: ['interface_declaration'],
  structTypes: [],
  enumTypes: ['enum_declaration'],
  enumMemberTypes: ['enum_case'],
  typeAliasTypes: [],
  importTypes: ['namespace_use_declaration', ...PHP_INCLUDE_TYPES],
  callTypes: ['function_call_expression', 'member_call_expression', 'scoped_call_expression'],
  variableTypes: ['const_declaration'],
  fieldTypes: ['property_declaration'],
  nameField: 'name',
  bodyField: 'body',
  paramsField: 'parameters',
  returnField: 'return_type',
  getReturnType: extractPhpReturnType,
  classifyClassNode: (node) => {
    return node.type === 'trait_declaration' ? 'trait' : 'class';
  },
  getVisibility: (node) => {
    for (let i = 0; i < node.childCount; i++) {
      const child = node.child(i);
      if (child?.type === 'visibility_modifier') {
        const text = child.text;
        if (text === 'public') return 'public';
        if (text === 'private') return 'private';
        if (text === 'protected') return 'protected';
      }
    }
    return 'public'; // PHP defaults to public
  },
  isStatic: (node) => {
    for (let i = 0; i < node.childCount; i++) {
      const child = node.child(i);
      if (child?.type === 'static_modifier') return true;
    }
    return false;
  },
  visitNode: (node, ctx) => {
    // Handle class constants: const_declaration inside classes
    // These are skipped by the main visitor because variableTypes check excludes class-like contexts
    if (node.type === 'const_declaration') {
      const constElements = node.namedChildren.filter((c: SyntaxNode) => c.type === 'const_element');
      for (const elem of constElements) {
        const nameNode = elem.namedChildren.find((c: SyntaxNode) => c.type === 'name');
        if (!nameNode) continue;
        const name = getNodeText(nameNode, ctx.source);
        ctx.createNode('constant', name, elem, {});
      }
      return true; // handled
    }

    // Handle trait usage: use TraitName, OtherTrait; inside classes
    // Creates unresolved references that will be resolved to 'implements' edges
    if (node.type === 'use_declaration') {
      const names = node.namedChildren.filter((c: SyntaxNode) => c.type === 'name' || c.type === 'qualified_name');
      const parentId = ctx.nodeStack.length > 0 ? ctx.nodeStack[ctx.nodeStack.length - 1] : undefined;
      if (parentId) {
        for (const nameNode of names) {
          const traitName = getNodeText(nameNode, ctx.source);
          ctx.addUnresolvedReference({
            fromNodeId: parentId,
            referenceName: traitName,
            referenceKind: 'implements',
            filePath: ctx.filePath,
            line: node.startPosition.row + 1,
            column: node.startPosition.column,
          });
        }
      }
      return true; // handled
    }

    return false;
  },
  // PHP `namespace Foo\Bar;` is file-level (like a Java/Kotlin package). Capturing
  // it scopes every class under an `Foo\Bar::` qualified name, which is what makes
  // `use` imports and same-named types (Laravel has 7+ `Factory` interfaces across
  // namespaces) resolvable to the RIGHT definition instead of an arbitrary match.
  packageTypes: ['namespace_definition'],
  extractPackage: (node, source) => {
    const nsName = node.namedChildren.find((c: SyntaxNode) => c.type === 'namespace_name');
    // Skip braced `namespace Foo { … }` (has a body) — file-level only.
    const hasBody = node.namedChildren.some((c: SyntaxNode) => c.type === 'compound_statement' || c.type === 'declaration_list');
    if (!nsName || hasBody) return null;
    return getNodeText(nsName, source);
  },
  extractImport: (node, source) => {
    const importText = source.substring(node.startIndex, node.endIndex).trim();

    // include / require (+ _once): emit a file→file dependency. The path is a
    // static string literal in the common case; dynamic forms resolve to null
    // and are skipped (no import node, no edge).
    if (PHP_INCLUDE_TYPES.has(node.type)) {
      const includePath = phpStaticIncludePath(node, source);
      return includePath ? { moduleName: includePath, signature: importText } : null;
    }

    // Check for grouped imports: use X\{A, B} - return null for core fallback
    const namespacePrefix = node.namedChildren.find((c: SyntaxNode) => c.type === 'namespace_name');
    const useGroup = node.namedChildren.find((c: SyntaxNode) => c.type === 'namespace_use_group');
    if (namespacePrefix && useGroup) {
      return null; // Grouped imports create multiple nodes - let core handle
    }

    // Single import - find namespace_use_clause
    const useClause = node.namedChildren.find((c: SyntaxNode) => c.type === 'namespace_use_clause');
    if (useClause) {
      const qualifiedName = useClause.namedChildren.find((c: SyntaxNode) => c.type === 'qualified_name');
      if (qualifiedName) {
        return { moduleName: getNodeText(qualifiedName, source), signature: importText };
      }
      const name = useClause.namedChildren.find((c: SyntaxNode) => c.type === 'name');
      if (name) {
        return { moduleName: getNodeText(name, source), signature: importText };
      }
    }
    return null;
  },
};
