/**
 * A file links the same whether it is small or large.
 *
 * What a reference asks of its file (the declarations around a line, those of
 * a name, the imports that bind it, the lines that spell it) is read through an
 * index once the file is large, and by going through all of it below that.
 * Each case here is a small file of a language with the lookups that have the
 * two ways: scopes that shadow, members of nested types, aliases, values
 * reassigned. It is indexed as it is, and again with imports above it and
 * declarations below it that have nothing to do with it, enough to pass every
 * threshold (64 declarations, 16 imports, 256 bindings, 512 lines). The links
 * its own lines make must be the same.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 });

interface Case {
  file: string;
  /** Lines the language wants before anything else. */
  head?: string;
  /** An import that binds nothing the code uses. */
  import: (i: number) => string;
  code: string;
  /** A declaration nothing uses, on three lines. */
  declaration: (i: number) => string;
  others?: Record<string, string>;
  /** Some of the links it must make: caller > callee. */
  links: string[];
}

const brace = (open: string) => (i: number) => `${open.replace('#', String(i))} {\n  unused${i}()\n}`;

const CASES: Record<string, Case> = {
  python: {
    file: 'app.py',
    import: (i) => `import pad_module_${i}`,
    code: `from helpers import Store, make as build

store = Store()

def save(item):
    store.put(item)

def outer():
    def save(item):
        return item
    return save(1)

def renew():
    global store
    store = build()
    store.put(2)

class Job:
    def __init__(self):
        self.store = Store()

    def run(self):
        save(self)
        self.store.put(self)
`,
    declaration: (i) => `def pad_${i}(value):\n    self = value\n    return self`,
    others: { 'helpers.py': 'class Store:\n    def put(self, item):\n        return item\n\ndef make():\n    return Store()\n' },
    links: ['run>save', 'renew>make', 'outer>save'],
  },
  kotlin: {
    file: 'src/App.kt',
    head: 'package app',
    import: (i) => `import pad.lib.Module${i}`,
    code: `import app.data.Store

enum class Mode { FAST; fun label(): String = "x" }

class Service(private val store: Store) {
    val other = Store()
    fun load() {
        val local = Store()
        local.put()
        store.put()
        other.put()
    }
    inner class Deep {
        fun go() { store.put(); load() }
    }
}

val shared = Store()
val ready = shared.put()

fun start() {
    val shared = Service(Store())
    shared.load()
    Mode.FAST.label()
}
`,
    declaration: brace('fun pad#()'),
    others: { 'src/data/Store.kt': 'package app.data\n\nclass Store {\n    fun put() {}\n}\n' },
    links: ['load>put', 'start>load', 'go>load'],
  },
  java: {
    file: 'src/app/App.java',
    head: 'package app;',
    import: (i) => `import pad.lib.Module${i};`,
    code: `import app.data.*;

class App<T extends Store> {
    private Store store;
    enum Mode { FAST; void label() {} }
    void load(T given) {
        store.put();
        given.put();
        Mode.FAST.label();
        Runnable r = () -> store.put();
    }
    class Deep {
        void go() { store.put(); load(null); }
    }
}
`,
    declaration: (i) => `class Pad${i} {\n    int value${i};\n}`,
    others: { 'src/app/data/Store.java': 'package app.data;\n\npublic class Store {\n    public void put() {}\n}\n' },
    links: ['load>put', 'go>put', 'go>load'],
  },
  csharp: {
    file: 'App.cs',
    import: (i) => `using Pad.Lib${i};`,
    code: `using Data;
class App {
    private Store store;
    void Load() {
        store.Put();
        var other = new Store();
        other.Put();
    }
    void Go() { Load(); this.store.Put(); }
}
`,
    declaration: (i) => `class Pad${i} {\n    int value${i};\n}`,
    others: { 'Store.cs': 'namespace Data {\n    public class Store {\n        public void Put() {}\n    }\n}\n' },
    links: ['Load>Put', 'Go>Load', 'Go>Put'],
  },
  lua: {
    file: 'app.lua',
    import: (i) => `local pad_module_${i} = require('pad.lib${i}')`,
    code: `local store = require('store')
local put = store.put

local function helper(x) return x end

local function run(name)
  local value = helper(name)
  put(value)
  do
    local helper = put
    helper(value)
  end
  return helper(value)
end

local later = helper
later(1)
later = nil
run(later)
`,
    declaration: (i) => `local function pad${i}(value)\n  return value\nend`,
    others: { 'store.lua': 'local M = {}\nfunction M.put(x) return x end\nreturn M\n' },
    links: ['run>helper', 'run>put'],
  },
  dart: {
    file: 'lib/app.dart',
    import: (i) => `import 'pad_lib_${i}.dart';`,
    code: `import 'store.dart' as data;

class Marked { const Marked(); }

@Marked()
class App {
  final data.Store store = data.Store();
  void load() {
    store.put();
    final load = 1;
  }
  void go() { load(); }
}

void put() {}

void start() {
  put();
  App().load();
}
`,
    declaration: brace('void pad#()'),
    others: { 'pubspec.yaml': 'name: app\n', 'lib/store.dart': 'class Store {\n  void put() {}\n}\n' },
    links: ['go>load', 'start>put'],
  },
  rust: {
    file: 'src/main.rs',
    import: (i) => `use std::collections::pad${i} as pad_module_${i};`,
    code: `mod store;
use store::{make as build, Store};

fn helper(x: u32) -> u32 { x }

fn load() {
    let value = helper(1);
    let store = build();
    store.put(value);
    {
        let helper = |x: u32| x;
        helper(value);
    }
    helper(value);
}

fn nested() {
    fn helper(x: u32) -> u32 { x + 1 }
    helper(2);
}

struct App { store: Store }
impl App {
    fn go(&self) { self.store.put(3); load(); }
}
`,
    declaration: (i) => `fn pad${i}(value: u32) -> u32 {\n    value\n}`,
    others: { 'src/store.rs': 'pub struct Store;\nimpl Store {\n    pub fn put(&self, x: u32) {}\n}\npub fn make() -> Store { Store }\n' },
    links: ['load>helper', 'load>make', 'go>load'],
  },
  swift: {
    file: 'App.swift',
    import: (i) => `import PadModule${i}`,
    code: `class App {
  let store = Store()
  func load() {
    store.put()
    go(1)
  }
  func go(_ x: Int) { load() }
}

func start() {
  let app = App()
  app.load()
  func inner() { app.go(2) }
  inner()
}
`,
    declaration: brace('func pad#()'),
    others: { 'Store.swift': 'class Store {\n  func put() {}\n}\n' },
    links: ['load>put', 'go>load', 'start>load'],
  },
  scala: {
    file: 'App.scala',
    import: (i) => `import pad.lib.Module${i}`,
    code: `class App(store: Store) {
  def helper(x: Int): Int = x
  def load(): Unit = {
    store.put(helper(1))
    List(1).foreach { helper => println(helper) }
    val other = helper(2)
  }
  def shadow(helper: Int => Int): Int = helper(3)
}
`,
    declaration: (i) => `class Pad${i} {\n  val value${i} = ${i}\n}`,
    others: { 'Store.scala': 'class Store {\n  def put(x: Int): Unit = ()\n}\n' },
    links: ['load>helper', 'load>put'],
  },
  go: {
    file: 'main.go',
    head: 'package main',
    import: (i) => `import pad${i} "example.com/pad/lib${i}"`,
    code: `import st "example.com/app/store"

const (
	First = iota
	Second
)

func helper(x int) int { return x }

func load(v any) {
	s := st.New()
	s.Put(helper(First))
	if t, ok := v.(*st.Store); ok {
		t.Put(Second)
	}
	func(s *st.Store) { s.Put(3) }(s)
}
`,
    declaration: (i) => `func pad${i}() int {\n\treturn ${i}\n}`,
    others: { 'go.mod': 'module example.com/app\n', 'store/store.go': 'package store\n\ntype Store struct{}\n\nfunc New() *Store { return &Store{} }\n\nfunc (s *Store) Put(x int) {}\n' },
    links: ['load>helper', 'load>New', 'load>Put'],
  },
  typescript: {
    file: 'src/app.ts',
    import: (i) => `import { pad as padModule${i} } from 'pad-lib-${i}';`,
    code: `import { Store, make as build, type Shape } from './store';

function helper(x: number): number { return x; }

class App<T extends Shape> {
  private store = new Store();
  first?: T;
  load(shape: Shape): void {
    this.store.put(helper(1));
    const local = build();
    local.put(2);
    const go = (helper: (x: number) => number) => helper(3);
    go(helper);
  }
  go(): void { this.load({ size: 1 }); }
}

export function start(app: App<Shape>): void {
  app.load({ size: 2 });
  {
    const helper = 1;
    void helper;
  }
  helper(4);
}
`,
    declaration: brace('function pad#(): void'),
    others: { 'src/store.ts': 'export interface Shape { size: number }\nexport class Store {\n  put(x: number): void {}\n}\nexport function make(): Store { return new Store(); }\n' },
    links: ['load>put', 'load>helper', 'go>load', 'start>load'],
  },
  php: {
    file: 'App.php',
    head: '<?php\nnamespace App;',
    import: (i) => `use Pad\\Lib\\Module${i};`,
    code: `use Data\\Store;

class App {
    private Store $store;
    function load() {
        $this->store->put();
        $this->go();
        $other = new Store();
        $other->put();
    }
    function go() { helper(); }
}

function helper() {}
`,
    declaration: brace('function pad#()'),
    others: { 'Store.php': '<?php\nnamespace Data;\nclass Store {\n    function put() {}\n}\n' },
    links: ['load>put', 'load>go', 'go>helper'],
  },
  r: {
    file: 'app.R',
    import: (i) => `library(padlib${i})`,
    code: `helper <- function(x) x

load <- function(v) {
  y <- helper(v)
  v$helper(y)
  stats::helper(y)
}
`,
    declaration: (i) => `pad${i} <- function(x) {\n  x\n}`,
    links: ['load>helper'],
  },
  cpp: {
    file: 'app.cpp',
    import: (i) => `#include "pad/lib${i}.h"`,
    code: `#include "store.h"

static int helper(int x) { return x; }

void load(Store* given) {
  Store local;
  local.put(helper(1));
  given->put(2);
  {
    Store* given = nullptr;
    given->put(3);
  }
}
`,
    declaration: (i) => `int pad${i}(int x) {\n  return x;\n}`,
    others: { 'store.h': 'class Store {\npublic:\n  void put(int x);\n};\n', 'store.cpp': '#include "store.h"\nvoid Store::put(int x) {}\n' },
    links: ['load>helper', 'load>put'],
  },
};

const COUNT = 320;
const IMPORTS = 40;
const made: string[] = [];
afterEach(() => { for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

/** What the lines of `code` link to, each by its line within the code. */
async function linksOf(c: Case, large: boolean): Promise<string[]> {
  const above = [...(c.head ? [c.head] : []), ...(large ? Array.from({ length: IMPORTS }, (_, i) => c.import(i)) : [])];
  const below = large ? Array.from({ length: COUNT }, (_, i) => c.declaration(i)) : [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-lookups-'));
  made.push(dir);
  const files = { ...c.others, [c.file]: `${above.map((l) => `${l}\n`).join('')}${c.code}${below.map((l) => `\n${l}\n`).join('')}` };
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
  const before = above.join('\n').split('\n').length - (above.length ? 0 : 1);
  const after = before + c.code.split('\n').length - 1;
  const cg = await CodeGraph.init(dir, { index: true });
  try {
    const own = cg.getNodesInFile(c.file).filter((n) => n.kind !== 'file' && n.startLine > before && n.startLine <= after);
    return own.flatMap((n) => cg.getOutgoingEdges(n.id).filter((e) => e.kind !== 'contains').map((e) => {
      const to = cg.getNode(e.target)!;
      const line = to.filePath === c.file ? to.startLine - before : to.startLine;
      return `${n.name}>${to.name} ${e.kind} at ${e.line ? e.line - before : 'no line'} -> ${to.filePath}:${line}`;
    })).sort();
  } finally {
    cg.close();
  }
}

describe('a file links the same whether it is small or large', () => {
  it.each(Object.keys(CASES))('%s', async (language) => {
    const c = CASES[language]!;
    const small = await linksOf(c, false);
    const names = small.map((link) => link.split(' ')[0]);
    for (const link of c.links) expect(names).toContain(link);
    expect(await linksOf(c, true)).toEqual(small);
  });
});
