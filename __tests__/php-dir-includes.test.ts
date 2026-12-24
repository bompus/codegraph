/**
 * A PHP include built from the including file's own directory, `require_once
 * __DIR__ . '/inc/a.php'` or `dirname(__FILE__) . '/inc/b.php'` (the only
 * spelling before PHP 5.3), names one file as surely as a plain literal does,
 * so it gets the same file-to-file `imports` edge (#3298). `dirname(__DIR__)`
 * and `dirname(__FILE__, 2)` climb one directory. Anything else built at run
 * time (`$base . '/x.php'`) stays unlinked, as does a path that is no file of
 * the project, and `$_SERVER['DOCUMENT_ROOT'] . '/x.php'` links only under a
 * `codegraph.json` `webRoot` (php-web-root-includes.test.ts).
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';
import { tryKernelExtract } from '../src/extraction/kernel';
import { TreeSitterExtractor } from '../src/extraction/tree-sitter';

let root = '';
let cg: CodeGraph | undefined;

afterEach(() => {
  cg?.close();
  cg = undefined;
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

async function index(files: Record<string, string>): Promise<CodeGraph> {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-php-dir-include-'));
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  cg = await CodeGraph.init(root, { index: true });
  return cg;
}

/** The files anything in `file` imports (the file, or its namespace), sorted. */
function importsOf(graph: CodeGraph, file: string): string[] {
  const out = new Set<string>();
  for (const node of graph.getNodesInFile(file)) {
    for (const e of graph.getOutgoingEdges(node.id)) {
      const t = graph.getNode(e.target);
      if (e.kind === 'imports' && t?.kind === 'file') out.add(t.filePath);
    }
  }
  return [...out].sort();
}

const fn = (name: string) => `<?php\nfunction ${name}() {}\n`;

describe('PHP includes built from the including file\'s directory', () => {
  it('links __DIR__ and dirname(__FILE__) paths like a plain literal (the #3298 repro)', async () => {
    const graph = await index({
      'app/index.php': [
        '<?php',
        "require_once 'lib.php';",
        "require_once __DIR__ . '/inc/a.php';",
        'require_once dirname(__FILE__) . "/inc/b.php";',
        "include(__DIR__ . '/inc/c.php');",
        "include_once __DIR__.'/inc/d.php';",
        '',
      ].join('\n'),
      'app/lib.php': fn('lib_fn'),
      'app/inc/a.php': fn('a_fn'),
      'app/inc/b.php': fn('b_fn'),
      'app/inc/c.php': fn('c_fn'),
      'app/inc/d.php': fn('d_fn'),
    });
    expect(importsOf(graph, 'app/index.php')).toEqual(['app/inc/a.php', 'app/inc/b.php', 'app/inc/c.php', 'app/inc/d.php', 'app/lib.php']);
  });

  it('climbs a directory for dirname(__DIR__), dirname(__FILE__, 2) and a .. in the literal', async () => {
    const graph = await index({
      'app/web/index.php': [
        '<?php',
        "require dirname(__DIR__) . '/config/a.php';",
        "require dirname(__FILE__, 2) . '/config/b.php';",
        "require __DIR__ . '/../config/c.php';",
        "require dirname(__DIR__, 2) . '/shared/d.php';",
        '',
      ].join('\n'),
      'app/config/a.php': fn('a_fn'),
      'app/config/b.php': fn('b_fn'),
      'app/config/c.php': fn('c_fn'),
      'shared/d.php': fn('d_fn'),
    });
    expect(importsOf(graph, 'app/web/index.php')).toEqual(['app/config/a.php', 'app/config/b.php', 'app/config/c.php', 'shared/d.php']);
  });

  it('links nothing for a path built at run time, a missing file, or one leaving the project', async () => {
    const graph = await index({
      'index.php': [
        '<?php',
        "require_once $_SERVER['DOCUMENT_ROOT'] . '/inc/a.php';",
        "require_once $base . '/inc/a.php';",
        'require_once __DIR__ . "/inc/{$name}.php";',
        "require_once __DIR__ . 'inc/a.php';",
        "require_once __DIR__ . '/inc/missing.php';",
        "require_once dirname(__DIR__) . '/outside.php';",
        "require_once dirname(__FILE__, $n) . '/inc/a.php';",
        '',
      ].join('\n'),
      'inc/a.php': fn('a_fn'),
      'inc/b/a.php': fn('nested_fn'),
    });
    expect(importsOf(graph, 'index.php')).toEqual([]);
  });

  it('folds DIRECTORY_SEPARATOR and further literals, and the fully qualified \\dirname', async () => {
    const graph = await index({
      'app/web/index.php': [
        '<?php',
        "require __DIR__ . DIRECTORY_SEPARATOR . 'c.php';",
        "require __DIR__ . '/inc/' . 'e.php';",
        "require \\dirname(__DIR__) . '/b.php';",
        '',
      ].join('\n'),
      'app/web/c.php': fn('c_fn'),
      'app/web/inc/e.php': fn('e_fn'),
      'app/b.php': fn('b_fn'),
    });
    expect(importsOf(graph, 'app/web/index.php')).toEqual(['app/b.php', 'app/web/c.php', 'app/web/inc/e.php']);
  });

  it('reads doubled separators and an empty piece as PHP does', async () => {
    const files = { 'inc/a.php': fn('a_fn') };
    for (const appended of ["'/inc//a.php'", "'/inc/' . DIRECTORY_SEPARATOR . 'a.php'", "DIRECTORY_SEPARATOR . '/inc/a.php'", "'' . '/inc/a.php'"]) {
      const graph = await index({ ...files, 'index.php': `<?php\nrequire __DIR__ . ${appended};\n` });
      expect(importsOf(graph, 'index.php'), appended).toEqual(['inc/a.php']);
      graph.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
    // A directory is no file to load.
    expect(importsOf(await index({ ...files, 'index.php': "<?php\nrequire __DIR__ . '/inc/a.php/';\n" }), 'index.php')).toEqual([]);
  });

  it('links exactly the path written, never one with .php guessed onto it', async () => {
    const graph = await index({
      'app/index.php': [
        '<?php',
        "require __DIR__ . '/config';",
        "require __DIR__ . '/settings.local';",
        "require __DIR__ . '/inc/k.inc';",
        '',
      ].join('\n'),
      'app/config.php': fn('config_fn'),
      'lib/config.php': '<?php\nclass config {}\n',
      'app/settings.local.php': fn('settings_fn'),
      'app/inc/k.inc.php': fn('k_fn'),
    });
    expect(importsOf(graph, 'app/index.php')).toEqual([]);
  });

  it('reads a levels argument as PHP does: decimal, at least 1, a trailing comma allowed', async () => {
    const graph = await index({
      'app/web/index.php': [
        '<?php',
        "require dirname(__FILE__, 01) . '/zero.php';",
        "require dirname(__DIR__, 0) . '/zero.php';",
        "require dirname(__FILE__, 2,) . '/two.php';",
        "require dirname(__FILE__,) . '/here.php';",
        '',
      ].join('\n'),
      'app/web/zero.php': fn('zero_fn'),
      'app/zero.php': fn('zero_up_fn'),
      'app/two.php': fn('two_fn'),
      'app/web/here.php': fn('here_fn'),
    });
    expect(importsOf(graph, 'app/web/index.php')).toEqual(['app/two.php', 'app/web/here.php']);
  });

  it('leaves an unqualified dirname alone where the file declares or imports one of its own', async () => {
    const graph = await index({
      'app/declared.php': "<?php\nnamespace App;\nfunction dirname($p) { return '/srv/shared'; }\nrequire dirname(__FILE__) . '/d.php';\nrequire \\dirname(__FILE__) . '/e.php';\n",
      'app/imported.php': "<?php\nnamespace App;\nuse function Foo\\{dirname};\nrequire dirname(__FILE__) . '/d.php';\n",
      'app/listed.php': "<?php\nnamespace App;\nuse function Foo\\bar, Foo\\dirname;\nrequire dirname(__FILE__) . '/d.php';\n",
      'app/mixed.php': "<?php\nnamespace App;\nuse Foo\\ { Bar, function dirname };\nrequire dirname(__FILE__) . '/d.php';\n",
      'app/d.php': fn('d_fn'),
      'app/e.php': fn('e_fn'),
    });
    expect(importsOf(graph, 'app/declared.php')).toEqual(['app/e.php']);
    expect(importsOf(graph, 'app/imported.php')).toEqual([]);
    expect(importsOf(graph, 'app/listed.php')).toEqual([]);
    expect(importsOf(graph, 'app/mixed.php')).toEqual([]);
  });

  it('still takes the built-in dirname past a method, a comment, an alias or a global import of that name', async () => {
    const graph = await index({
      'app/method.php': "<?php\nrequire dirname(__FILE__) . '/d.php';\nclass Fs { public function dirname($p) {} }\n",
      'app/comment.php': "<?php\n// function dirname() polyfill lived here\nrequire dirname(__FILE__) . '/d.php';\n",
      'app/alias.php': "<?php\nnamespace App;\nuse function Foo\\dirname as dn;\nrequire dirname(__FILE__) . '/d.php';\n",
      'app/global.php': "<?php\nnamespace App;\nuse function dirname;\nrequire dirname(__DIR__) . '/up.php';\n",
      'app/d.php': fn('d_fn'),
      'up.php': fn('up_fn'),
    });
    for (const f of ['method', 'comment', 'alias']) expect(importsOf(graph, `app/${f}.php`), f).toEqual(['app/d.php']);
    expect(importsOf(graph, 'app/global.php')).toEqual(['up.php']);
  });

  it('loads a plain ./ or ../ literal exactly as written too, as PHP does', async () => {
    // main guessed `.php` onto these; PHP loads a file literally named `config`.
    const graph = await index({
      'app/index.php': "<?php\nrequire './config';\ninclude '../lib/helpers';\ninclude 'inc/setup';\n",
      'app/config.php': fn('config_fn'),
      'lib/helpers.php': fn('helpers_fn'),
      'app/inc/setup.php': fn('setup_fn'),
    });
    expect(importsOf(graph, 'app/index.php')).toEqual(['app/inc/setup.php']);
  });

  it('does not take a same-named file elsewhere for one the path does not reach', async () => {
    const graph = await index({
      'app/index.php': "<?php\nrequire_once __DIR__ . '/inc/a.php';\n",
      'other/inc/a.php': fn('a_fn'),
    });
    expect(importsOf(graph, 'app/index.php')).toEqual([]);
  });
});

describe('the include paths the kernel and the generic extractor read (#3298)', () => {
  const up15 = '../'.repeat(15);
  const DIR_INCLUDE_CASES: Array<{ name: string; src: string; paths: string[] }> = [
    {
      name: 'forms',
      src: String.raw`<?php
require_once __DIR__ . '/inc/a.php';
require_once dirname(__FILE__) . "/inc/b.php";
include(__DIR__ . DIRECTORY_SEPARATOR . 'inc' . '/c.php');
include_once \dirname(__DIR__, 2) . '/shared/d.php';
require DIRNAME( __FILE__ , 2 , ) . '/../e.php';
require __dir__.'/f.php';
require dirname(__FILE__,) . \DIRECTORY_SEPARATOR . 'g.php';
require (dirname(__FILE__)) . '/paren-head.php';
require __DIR__ . 'no_slash.php';
require __DIR__ . '/dir/';
require __DIR__ . '/inc//double.php';
require dirname(__FILE__, 0) . '/zero.php';
require dirname(__FILE__, 010) . '/octal.php';
require dirname(__FILE__, 17) . '/deep.php';
require dirname(__DIR__, 16) . '/deeper.php';
require dirname(__FILE__, 16) . '/sixteen.php';
require dirname(__FILE__, $n) . '/var.php';
require $_SERVER['DOCUMENT_ROOT'] . '/docroot.php';
require __DIR__ . "/inc/{$name}.php";
require __DIR__ . "/inc/esc\x41.php";
require __DIR__ . '/a.php' . $suffix;
require __DIR__ . ('/paren' . '/tail.php');
require dirname(levels: 2, path: __FILE__) . '/named.php';
require __DIR__ . '/x.php' ?? 'y';
require 'plain.php';
require './dot.php';
function load() {
    require __DIR__ . '/in_function.php';
}
`,
      paths: [
        './inc/a.php', './inc/b.php', './inc/c.php', '../../shared/d.php', '../../e.php', './f.php',
        './g.php', './inc/double.php', `${up15}sixteen.php`, "$_SERVER['DOCUMENT_ROOT']/docroot.php", 'plain.php', './dot.php',
        './in_function.php',
      ],
    },
    {
      // The web server's root: written behind PHP_DOCUMENT_ROOT for the
      // resolver to place under `codegraph.json`'s `webRoot`.
      name: 'document-root',
      src: String.raw`<?php
require $_SERVER['DOCUMENT_ROOT'] . '/inc/a.php';
require_once($_SERVER["DOCUMENT_ROOT"] . "/inc/b.php");
include $_SERVER[ 'DOCUMENT_ROOT' ] . DIRECTORY_SEPARATOR . 'inc' . \DIRECTORY_SEPARATOR . 'c.php';
include_once $_SERVER['DOCUMENT_ROOT'] . '/../lib/d.php';
require $_SERVER['DOCUMENT_ROOT'] . 'no_slash.php';
require $_SERVER['DOCUMENT_ROOT'] . '/dir/';
require $_SERVER['DOCUMENT_ROOT'] . '/inc//double.php';
require $_SERVER['DOCUMENT_ROOT'];
require $_SERVER['document_root'] . '/lower-key.php';
require $_SERVER['DOCUMENT_ROOT '] . '/spaced-key.php';
require $_SERVER["DOCUMENT_\x52OOT"] . '/escaped-key.php';
require $_server['DOCUMENT_ROOT'] . '/lower-var.php';
require $_ENV['DOCUMENT_ROOT'] . '/env.php';
require $GLOBALS['_SERVER']['DOCUMENT_ROOT'] . '/globals.php';
require $_SERVER['DOCUMENT_ROOT'] . "/inc/{$name}.php";
require $_SERVER['DOCUMENT_ROOT'] . '/a.php' . $suffix;
require "{$_SERVER['DOCUMENT_ROOT']}/interpolated.php";
require '$_SERVER[DOCUMENT_ROOT]/literal.php';
function load() {
    require $_SERVER['DOCUMENT_ROOT'] . '/in_function.php';
}
`,
      paths: [
        "$_SERVER['DOCUMENT_ROOT']/inc/a.php", "$_SERVER['DOCUMENT_ROOT']/inc/b.php",
        "$_SERVER['DOCUMENT_ROOT']/inc/c.php", "$_SERVER['DOCUMENT_ROOT']/../lib/d.php",
        // A doubled `/` is one, as it is behind `__DIR__` above and as PHP opens it.
        "$_SERVER['DOCUMENT_ROOT']/inc/double.php",
        '$_SERVER[DOCUMENT_ROOT]/literal.php', "$_SERVER['DOCUMENT_ROOT']/in_function.php",
      ],
    },
    {
      name: 'declared',
      src: String.raw`<?php
namespace App;
function dirname($p) { return "/srv"; }
require dirname(__FILE__) . "/d.php";
require \dirname(__FILE__) . "/e.php";
require __DIR__ . "/f.php";
`,
      paths: ['./e.php', './f.php'],
    },
    { name: 'imported', src: 'use function Foo\\{dirname};', paths: [] },
    { name: 'listed', src: 'use function Foo\\bar, Foo\\dirname;', paths: [] },
    { name: 'mixed', src: 'use Foo\\ { Bar, function dirname };', paths: [] },
    { name: 'mixed-tight', src: 'use Foo\\{Bar, function dirname};', paths: [] },
    { name: 'nested-group', src: 'use function Foo\\{bar, Sub\\dirname};', paths: [] },
    { name: 'upper', src: 'use FUNCTION Foo\\DIRNAME;', paths: [] },
    { name: 'alias-to', src: 'use function Bar\\x as DirName;', paths: [] },
    { name: 'alias-away', src: 'use function Foo\\dirname as dn;', paths: ['./d.php'] },
    { name: 'global', src: 'use function dirname;', paths: ['./d.php'] },
    { name: 'global-qualified', src: 'use function \\dirname;', paths: ['./d.php'] },
    { name: 'use-const', src: 'use const Foo\\dirname;', paths: ['./d.php'] },
    {
      name: 'method',
      src: '<?php\nrequire dirname(__FILE__) . "/d.php";\nclass Fs { public function dirname($p) {} }\n',
      paths: ['./d.php'],
    },
    {
      name: 'comment',
      src: '<?php\n// function dirname() polyfill lived here\nrequire dirname(__FILE__) . "/d.php";\n',
      paths: ['./d.php'],
    },
    {
      name: 'no-namespace',
      src: '<?php\nif (!function_exists("dirname")) { function dirname($p) {} }\nrequire dirname(__FILE__) . "/d.php";\n',
      paths: ['./d.php'],
    },
    {
      name: 'braced',
      src: '<?php\nnamespace A { function dirname($p) {} }\nnamespace B { require dirname(__FILE__) . "/d.php"; require __DIR__ . "/e.php"; }\n',
      paths: ['./e.php'],
    },
  ].map((c) =>
    // A bare `use` line is a namespaced file that includes `dirname(__FILE__) . "/d.php"`.
    c.src.startsWith('use ')
      ? { ...c, src: `<?php\nnamespace App;\n${c.src}\nrequire dirname(__FILE__) . "/d.php";\n` }
      : c
  );

  const includePaths = (result: { unresolvedReferences: Array<{ referenceKind: string; referenceName: string }> }) =>
    result.unresolvedReferences
      .filter((r) => r.referenceKind === 'imports' && r.referenceName.endsWith('.php'))
      .map((r) => r.referenceName)
      .sort();

  it.each(['LF', 'CRLF'])('%s', (variant) => {
    for (const { name, src, paths } of DIR_INCLUDE_CASES) {
      const source = variant === 'CRLF' ? src.replace(/\n/g, '\r\n') : src;
      const file = `src/web/${name}.php`;
      expect(includePaths(tryKernelExtract(file, source, 'php')!), name).toEqual([...paths].sort());
      expect(includePaths(new TreeSitterExtractor(file, source, 'php').extract()), `${name}, generic`).toEqual([...paths].sort());
    }
  });
});
