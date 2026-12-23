/**
 * A PHP include built from the including file's own directory, `require_once
 * __DIR__ . '/inc/a.php'`, names one file as surely as a plain literal does,
 * so it gets the same file-to-file `imports` edge (#3298). Anything else built at run
 * time (`$_SERVER['DOCUMENT_ROOT'] . '/x.php'`, `$base . '/x.php'`) stays
 * unlinked, as does a path that is no file of the project.
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';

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
  it('links __DIR__ paths like a plain literal (the #3298 repro)', async () => {
    const graph = await index({
      'app/index.php': [
        '<?php',
        "require_once 'lib.php';",
        "require_once __DIR__ . '/inc/a.php';",
        "include(__DIR__ . '/inc/c.php');",
        "include_once __DIR__.'/inc/d.php';",
        '',
      ].join('\n'),
      'app/lib.php': fn('lib_fn'),
      'app/inc/a.php': fn('a_fn'),
      'app/inc/c.php': fn('c_fn'),
      'app/inc/d.php': fn('d_fn'),
    });
    expect(importsOf(graph, 'app/index.php')).toEqual(['app/inc/a.php', 'app/inc/c.php', 'app/inc/d.php', 'app/lib.php']);
  });

  it('climbs a directory for a .. in the literal', async () => {
    const graph = await index({
      'app/web/index.php': [
        '<?php',
        "require __DIR__ . '/../config/c.php';",
        '',
      ].join('\n'),
      'app/config/c.php': fn('c_fn'),
    });
    expect(importsOf(graph, 'app/web/index.php')).toEqual(['app/config/c.php']);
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
        "require_once __DIR__ . '/../outside.php';",
        '',
      ].join('\n'),
      'inc/a.php': fn('a_fn'),
      'inc/b/a.php': fn('nested_fn'),
    });
    expect(importsOf(graph, 'index.php')).toEqual([]);
  });

  it('folds DIRECTORY_SEPARATOR and further literals', async () => {
    const graph = await index({
      'app/web/index.php': [
        '<?php',
        "require __DIR__ . DIRECTORY_SEPARATOR . 'c.php';",
        "require __DIR__ . '/inc/' . 'e.php';",
        '',
      ].join('\n'),
      'app/web/c.php': fn('c_fn'),
      'app/web/inc/e.php': fn('e_fn'),
    });
    expect(importsOf(graph, 'app/web/index.php')).toEqual(['app/web/c.php', 'app/web/inc/e.php']);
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
