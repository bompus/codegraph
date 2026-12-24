/**
 * A Ruby constant several places declare is the one Ruby's lookup finds, in
 * every spelling: a bare name means the top-level class and no namesake nested
 * in a module it isn't written in, `class ::Topper` declares the top-level
 * constant, and of two included modules the one included last comes first.
 */
import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';

let root = '';
let cg: CodeGraph;

const klass = (name: string, method: string) => `class ${name}\n  def self.${method}\n    1\n  end\nend\n`;
const inModule = (module: string, body: string) => `module ${module}\n${body}end\n`;

const FILES: Record<string, string> = {
  'lib/widget.rb': klass('Widget', 'build'),
  'lib/other.rb': inModule('Other', klass('Widget', 'build')),
  'lib/deep.rb': inModule('Deep', klass('::Topper', 'build')),
  'lib/first.rb': inModule('First', klass('Tool', 'go')),
  'lib/second.rb': inModule('Second', klass('Tool', 'go')),
  'lib/host.rb': inModule('Host', `class Use
  def bare
    Widget.build
  end

  def rooted
    ::Widget.build
  end

  def pathed
    Other::Widget.build
  end

  def topper
    Topper.build
  end
end
`),
  // Another program's namesakes, nested where production code would look first.
  'lib/parent.rb': klass('Parent', 'build'),
  'lib/helper.rb': 'module Helper\n  def help\n    1\n  end\nend\n',
  'test/support/admin_doubles.rb': inModule('Admin', klass('Widget', 'build') + klass('Parent', 'build') + 'module Helper\nend\n'),
  'lib/admin.rb': inModule('Admin', `class Panel < Parent
  include Helper

  def made
    Widget.new
  end
end
`),
  // One program's class beside another suite's of the same full name, which sorts first and sits as near.
  'lib/report.rb': klass('Report', 'build'),
  'lib/printing.rb': 'module Printing\nend\n',
  'activemodel/test/models/report.rb': klass('Report', 'build') + 'module Printing\nend\n',
  'activerecord/test/cases/summary.rb': `class Summary < Report
  include Printing

  def made
    Report.new
  end
end
`,
  'lib/mixed.rb': `class Mixed
  include First
  include Second

  def run
    Tool.go
  end
end
`,
};

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-ruby-spellings-'));
  for (const [rel, content] of Object.entries(FILES)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  cg = await CodeGraph.init(root, { index: true });
});

afterAll(() => {
  cg?.close();
  fs.rmSync(root, { recursive: true, force: true });
});

function callees(caller: string): string[] {
  const from = cg.getNodesByKind('method').find((n) => n.qualifiedName === caller)!;
  return cg.getOutgoingEdges(from.id).filter((e) => e.kind === 'calls').map((e) => cg.getNode(e.target)!.filePath);
}

describe('a Ruby constant with namesakes', () => {
  it("is never a test suite's class in production code: made, inherited or mixed in", () => {
    const targets = (qualified: string, kind: string) => {
      const from = [...cg.getNodesByKind('class'), ...cg.getNodesByKind('method')].find((n) => n.qualifiedName === qualified)!;
      return cg.getOutgoingEdges(from.id).filter((e) => e.kind === kind).map((e) => cg.getNode(e.target)!.filePath);
    };
    expect(targets('Admin::Panel::made', 'instantiates')).toEqual(['lib/widget.rb']);
    expect(targets('Admin::Panel', 'extends')).toEqual(['lib/parent.rb']);
    expect(targets('Admin::Panel', 'implements')).toEqual(['lib/helper.rb']);
  });

  it("is the class the suite loads, not another suite's of the same full name", () => {
    const targets = (qualified: string, kind: string) => {
      const from = [...cg.getNodesByKind('class'), ...cg.getNodesByKind('method')].find((n) => n.qualifiedName === qualified)!;
      return cg.getOutgoingEdges(from.id).filter((e) => e.kind === kind).map((e) => cg.getNode(e.target)!.filePath);
    };
    expect({
      made: targets('Summary::made', 'instantiates'),
      inherited: targets('Summary', 'extends'),
      mixedIn: targets('Summary', 'implements'),
    }).toEqual({ made: ['lib/report.rb'], inherited: ['lib/report.rb'], mixedIn: ['lib/printing.rb'] });
  });

  it.each([
    ['Host::Use::bare', 'lib/widget.rb'],
    ['Host::Use::rooted', 'lib/widget.rb'],
    ['Host::Use::pathed', 'lib/other.rb'],
    ['Host::Use::topper', 'lib/deep.rb'],
    ['Mixed::run', 'lib/second.rb'],
  ])('%s calls the one in %s', (caller, file) => {
    expect(callees(caller)).toEqual([file]);
  });
});
