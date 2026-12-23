/**
 * A concern's `class_methods do … end` declares class methods of the class
 * that includes it: `Instance.refresh` runs the `refresh` such a block of an
 * included module holds. So does a `def self.` in its `included do … end`. An instance method of the module outside the block is
 * no class method of that class.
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
    def self.connection_name
      nil
    end
  end

  class_methods do
    def refresh
      true
    end
  end

  def reload_view
    true
  end
end
`,
  'app/models/instance.rb': `class Instance
  include ViewRecord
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
  it('give the including class their methods, and only those', () => {
    const call = cg.getNodesByKind('method').find((n) => n.qualifiedName === 'Purge::call')!;
    const reached = cg.getOutgoingEdges(call.id).filter((e) => e.kind === 'calls').map((e) => cg.getNode(e.target)!.qualifiedName);
    expect(reached).toEqual(['ViewRecord::refresh', 'ViewRecord::connection_name']);
  });
});
