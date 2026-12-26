/**
 * Files that are unusual but valid: a Liquid section whose name is malformed,
 * a CUDA or Metal annotation that runs over a line end, long lines of comments
 * and of slashes that open no regex, and Ruby classes nested in others, whose
 * mixins are read in one pass.
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import { LiquidExtractor } from '../src/extraction/liquid-extractor';
import { cppExtractor } from '../src/extraction/languages/c-cpp';
import { blankNonCode, blankStringContents, stripCommentsForRegex } from '../src/resolution/strip-comments';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

async function indexed(files: Record<string, string>): Promise<CodeGraph> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-split-'));
  dirs.push(dir);
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
  return CodeGraph.init(dir, { index: true });
}

/** What the node named `name` in `file` calls, as `file:name`. */
function callsOf(cg: CodeGraph, file: string, name: string): string[] {
  const node = cg.getNodesInFile(file).find((n) => n.name === name)!;
  return cg.getOutgoingEdges(node.id).filter((e) => e.kind === 'calls').map((e) => cg.getNode(e.target)!).map((n) => `${n.filePath}:${n.name}`);
}

describe('a Liquid section name', () => {
  it.each([
    ['Hero', 'Hero'],
    [{ fr: 'Bannière', en: 'Banner' }, 'Banner'],
    [{ fr: 'Bannière', en: { bad: 1 } }, 'schema'],
    [{ fr: ['Bannière'] }, 'schema'],
    [{ en: '' }, 'schema'],
  ] as const)('%j is read as a string or not at all', (name, expected) => {
    const { nodes } = new LiquidExtractor('sections/a.liquid', `{% schema %}${JSON.stringify({ name })}{% endschema %}`).extract();
    expect(nodes.find((n) => n.kind === 'constant')?.name).toBe(expected);
  });

  it('that is malformed leaves the rest of the project indexed', async () => {
    const cg = await indexed({ 'sections/a.liquid': '{% schema %}{"name":{"en":{"bad":1}}}{% endschema %}', 'sections/b.liquid': '{% schema %}{"name":"Next"}{% endschema %}' });
    try {
      expect(cg.getNodesInFile('sections/b.liquid').some((n) => n.name === 'Next')).toBe(true);
    } finally {
      cg.close();
    }
  });
});

describe.each([['LF', '\n'], ['CRLF', '\r\n']])('an annotation over a line end, with %s', (_, eol) => {
  const below = '#define AB 1\nint y;\n#define LONGER 2\nint z;\n';
  it.each([
    ['a.cu', `__launch_bounds__\n(256) k();\n${below}`, `${' '.repeat(17)}\n      k();\n${below}`],
    ['a.metal', `struct V { float4 p [[\nposition]];\n${below}};\n`, `struct V { float4 p   \n          ;\n${below}};\n`],
    ['b.cu', 'cudaStream_t s; void f() { k<<<g,\nb>>>(x); }\n', 'cudaStream_t s; void f() { k     \n    (x); }\n'],
  ])('keeps the lines of %s', (file, text, expected) => {
    expect(cppExtractor.preParse!(text.replaceAll('\n', eol), file)).toBe(expected.replaceAll('\n', eol));
  });
});

it('a Ruby class has its own mixins and none of the classes nested in it', async () => {
  const cg = await indexed({
    'models.rb': [
      'module Shared', '  def run; end', 'end',
      'module Hidden', '  def inner_only; end', 'end',
      'class Parent',
      '  module First', '    class Deep', '      include Hidden', '    end', '  end',
      '  class Inner', '    include Hidden', '  end',
      '  include Shared',
      '  def go', '    run', '    inner_only', '  end',
      'end', '',
    ].join('\n'),
  });
  try {
    expect(callsOf(cg, 'models.rb', 'go')).toEqual(['models.rb:run']);
  } finally {
    cg.close();
  }
});

describe('long lines', () => {
  const openers = 'x=/[;'.repeat(60_000);

  it('of short comments are blanked', () => {
    const comments = '/*x*/'.repeat(200_000);
    expect(stripCommentsForRegex(`${comments}live("/*keep*/")`, 'typescript')).toBe(`${' '.repeat(comments.length)}live("/*keep*/")`);
  });

  it('of slashes that open no regex are read once, and one that does is still found', () => {
    const regex = '/a\\/`"/';
    const text = `${openers}n / "div"; r=${regex}; \`tail\``;
    expect(blankStringContents(text)).toBe(`${openers}n / "   "; r=${regex}; \`    \``);
    expect(blankNonCode(text)).toBe(`${openers}n / "   "; r=/${' '.repeat(regex.length - 2)}/; \`    \``);
  });
});
