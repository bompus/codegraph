/**
 * A concern's `class_methods do … end` declares class methods of the class
 * that includes it: `Instance.refresh` runs the `refresh` such a block of an
 * included module holds. So does a `def self.` or an `extend` in its
 * `included do … end`. An instance method of the module outside the blocks is
 * no class method of that class, and the blocks add nothing to the module.
 */
import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';

let root = '';
let cg: CodeGraph;

const FILES: Record<string, string> = {
  'app/models/concerns/view_record.rb': `module ViewRecord
  extend ActiveSupport::Concern

  included do
    extend Helpers

    def self.connection_name
      nil
    end
  end # included do

  class_methods do
    def refresh
      true
    end
  end # class_methods

  def reload_view
    true
  end
end
`,
  'app/models/concerns/helpers.rb': `module Helpers
  def lookup(key = nil)
    key
  end
end
`,
  'app/services/direct.rb': `class Direct
  def call
    ViewRecord.lookup
  end
end
`,
  'app/models/instance.rb': `class Instance
  include ViewRecord

  def self.setup
    lookup(:name)
  end
end
`,
  'app/models/other.rb': `class Other
  def refresh
    false
  end

  def reload_view
    false
  end

  def self.connection_name
    nil
  end
end
`,
  'app/services/purge.rb': `class Purge
  def call
    Instance.refresh
    Instance.connection_name
    Instance.lookup
    Instance.reload_view
  end
end
`,
};

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-ruby-class-methods-'));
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

describe('a concern\'s class_methods and included blocks', () => {
  function callees(caller: string): string[] {
    const from = cg.getNodesByKind('method').find((n) => n.qualifiedName === caller)!;
    return cg.getOutgoingEdges(from.id).filter((e) => e.kind === 'calls').map((e) => cg.getNode(e.target)!.qualifiedName);
  }

  it('give the including class their methods, and only those', () => {
    expect(callees('Purge::call')).toEqual(['ViewRecord::refresh', 'ViewRecord::connection_name', 'Helpers::lookup']);
    expect(callees('Instance::setup')).toEqual(['Helpers::lookup']);
  });

  it("don't extend the concern itself", () => {
    expect(callees('Direct::call')).toEqual([]);
  });
});
