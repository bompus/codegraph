/**
 * A relative require of a directory loads the file its `package.json` names
 * as `main`, as Node does before trying `index.js` (#2964): every fastify test
 * starts with `const Fastify = require('..')` for the root's
 * `"main": "fastify.js"`, and the call linked to the test file's own `Fastify`
 * constant instead of the `fastify()` the package exports.
 */
import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';

let root = '';
let cg: CodeGraph;

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-require-dir-main-'));
  const files: Record<string, string> = {
    'package.json': JSON.stringify({ name: 'srv', main: 'srv.js' }),
    'srv.js': `'use strict'
function srv (opts) { return build(opts) }
function build (o) { return o }
module.exports = srv
`,
    'lib/index.js': `function helper () { return 1 }
module.exports = helper
`,
    'lib/inner/package.json': JSON.stringify({ main: 'entry.js' }),
    'lib/inner/entry.js': `function inner () { return 2 }
module.exports = inner
`,
    'lib/bare/package.json': JSON.stringify({ main: './main' }),
    'lib/bare/main.js': `function bare () { return 3 }
module.exports = bare
`,
    'test/a.test.js': `'use strict'
const Srv = require('..')
const Srv2 = require('../')
const Srv3 = require('../srv')
function t () { Srv(); Srv2(); Srv3() }
`,
    // A package.json a Windows editor saved with a byte-order mark.
    'lib/bom/package.json': '\uFEFF' + JSON.stringify({ main: 'entry.js' }),
    'lib/bom/entry.js': `function bom () { return 4 }
module.exports = bom
`,
    'c.js': `const bom = require('./lib/bom')
function v () { bom() }
`,
    // Nix imports a folder's default.nix, whatever else the folder holds.
    'default.nix': `{ pkgs ? import <nixpkgs> {} }:
let web = import ./web { inherit pkgs; };
in web
`,
    'web/default.nix': `{ pkgs }: pkgs.hello
`,
    'web/package.json': JSON.stringify({ main: 'index.js' }),
    'web/index.js': `function web () { return 5 }
module.exports = web
`,
    // A file of the folder's name comes first; a main with no such file, or one
    // outside the project, leaves the index file; a main can name a folder.
    'x/same.js': 'function same () { return 6 }\nmodule.exports = same\n',
    'x/same/package.json': JSON.stringify({ main: 'other.js' }),
    'x/same/other.js': 'function other () { return 7 }\nmodule.exports = other\n',
    'x/gone/package.json': JSON.stringify({ main: 'dist/gone.js' }),
    'x/gone/index.js': 'function gone () { return 8 }\nmodule.exports = gone\n',
    'x/away/package.json': JSON.stringify({ main: '../../../elsewhere.js' }),
    'x/away/index.js': 'function out () { return 9 }\nmodule.exports = out\n',
    'x/deep/package.json': JSON.stringify({ main: './lib' }),
    'x/deep/lib/index.ts': 'export default function deep () { return 10 }\n',
    'd.ts': `import same from './x/same'
import gone from './x/gone'
import out from './x/away'
import deep from './x/deep'
export function w () { same(); gone(); out(); deep() }
`,
    'b.js': `const helper = require('./lib')
const inner = require('./lib/inner')
const bare = require('./lib/bare')
function u () { helper(); inner(); bare() }
`,
  };
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  cg = await CodeGraph.init(root, { index: true });
});

afterAll(() => {
  cg?.close();
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

/** `name file` of what a function calls. */
const callsOf = (file: string, name: string) => {
  const fn = cg.getNodesInFile(file).find((n) => n.name === name)!;
  return cg.getOutgoingEdges(fn.id).filter((e) => e.kind === 'calls').map((e) => cg.getNode(e.target)!)
    .map((t) => `${t.name} ${t.filePath}`).sort();
};

describe('a relative require of a directory', () => {
  it("reaches the package root's main through '..' and '../'", () => {
    expect(callsOf('test/a.test.js', 't')).toEqual(['srv srv.js', 'srv srv.js', 'srv srv.js']);
  });

  it('reads a package.json that starts with a byte-order mark, as Node does', () => {
    expect(callsOf('c.js', 'v')).toEqual(['bom lib/bom/entry.js']);
  });

  it("leaves other languages' folder imports alone: Nix still imports the folder's default.nix", () => {
    const file = cg.getNodesInFile('default.nix').find((n) => n.kind === 'file')!;
    const imports = cg.getOutgoingEdges(file.id).filter((e) => e.kind === 'imports').map((e) => cg.getNode(e.target)!.filePath);
    expect(imports).toEqual(['web/default.nix']);
  });

  it("reaches a subdirectory's main, with or without its extension, and still an index.js", () => {
    expect(callsOf('b.js', 'u')).toEqual(['bare lib/bare/main.js', 'helper lib/index.js', 'inner lib/inner/entry.js']);
  });

  it('takes a file of its name first, and its index file when the main is not in the project', () => {
    expect(callsOf('d.ts', 'w')).toEqual([
      'deep x/deep/lib/index.ts', 'gone x/gone/index.js', 'out x/away/index.js', 'same x/same.js',
    ]);
  });
});
