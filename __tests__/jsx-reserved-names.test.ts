/**
 * A reserved word as a JSX name parses (#3498): `<div class="title">` (Preact,
 * Solid, Qwik, Vue's JSX), `<label for="name">`, `<NotFound default />`,
 * `<this.props.component />`.
 *
 * The JavaScript grammar reserves the language's keywords there, so the
 * statement around the element was lost with the component it declared and the
 * calls it made. The kernel reads such a file with the TSX grammar, which
 * takes these names (langs.rs).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import { extractFromSource } from '../src/extraction';
import type { ExtractionResult, Language, Node } from '../src/types';

const WORDS = (
  'abstract accessor arguments as async await boolean break byte case catch char class const continue debugger ' +
  'default delete do double else enum eval export extends false final finally float for from function get goto ' +
  'if implements import in instanceof int interface let long meta native new null of package private protected ' +
  'public return satisfies set short static super switch synchronized target this throw throws transient true ' +
  'try typeof undefined using var void volatile while with yield'
).split(' ');

/** Files as the report and its neighbours write them. */
const HELPER = "export function helper(label) { return String(label).trim(); }\nexport function onPick(e) { return e; }\n";
// Reserved words only as attribute names inside function bodies: nothing stored holds one.
const IN_BODIES = `import { helper, onPick } from './helper';

export function Title({ label }) {
  const text = helper(label);
  return <div class="title" onClick={onPick}>{text}</div>;
}

export const Fancy = () => <label for="name">{helper('a')}</label>;

export function Other() {
  return <Title label="x" default />;
}
`;
// A reserved word in text the graph stores: a constant's value, and an element's own name.
const IN_STORED_TEXT = `import { helper } from './helper';
import * as Icons from './icons';

export const banner = <div class="banner" for="x">hi</div>;

export class Shell extends Component {
  render() {
    return <this.props.as class="shell"><Icons.default />{helper(this.props.label)}</this.props.as>;
  }
}

export function after() {
  return helper('z');
}
`;


const FILES: Array<[string, Language]> = [
  ['src/Title.jsx', 'jsx'],
  ['src/title.js', 'javascript'],
];
const symbols = (r: ExtractionResult): string[] =>
  r.nodes.filter((n) => n.kind !== 'file' && n.kind !== 'import').map((n) => `${n.kind} ${n.name}@${n.startLine}`);
const canon = (r: ExtractionResult): string[] => [
  ...r.nodes.map(({ updatedAt: _u, ...n }) => JSON.stringify(n, Object.keys(n).sort())).sort(),
  ...r.unresolvedReferences.map((ref) => JSON.stringify(ref, Object.keys(ref).sort())).sort(),
];

describe.each(FILES)('%s with reserved words as JSX names', (file, language) => {
  it('reads every word of the language as an attribute, a namespace and a link of an element name', () => {
    for (const word of WORDS) {
      // `<div extends />` alone starts a type parameter list to the TSX grammar.
      const bare = word === 'extends' ? [] : [`<div ${word} />`];
      for (const element of [`<div ${word}="x" />`, ...bare, `<div a:${word}="x" ${word}:b={y} />`, `<Mod.${word} a="1">x</Mod.${word}>`]) {
        const r = extractFromSource(file, `export const C = () => ${element};\nexport function after() { return helper(); }\n`, language);
        expect(symbols(r), element).toEqual(['function C@1', 'function after@2']);
      }
    }
  });

  it('records what the same file records with ordinary names', () => {
    // Names of the same length, so every position is the same too.
    const plain = IN_BODIES.replace('class="title"', 'klass="title"').replace('for="name"', 'fur="name"').replace('default />', 'defaulx />');
    expect(symbols(extractFromSource(file, IN_BODIES, language))).toEqual(['function Title@3', 'function Fancy@8', 'function Other@10']);
    expect(canon(extractFromSource(file, IN_BODIES, language))).toEqual(canon(extractFromSource(file, plain, language)));
  });

  it("keeps the file's own words in what it stores", () => {
    const stored = extractFromSource(file, IN_STORED_TEXT, language);
    expect(symbols(stored)).toEqual(['constant banner@4', 'class Shell@6', 'method render@7', 'function after@12']);
    expect(stored.nodes.find((n) => n.name === 'banner')!.signature).toBe('= <div class="banner" for="x">hi</div>');
    expect(stored.unresolvedReferences.map((ref) => `${ref.referenceKind} ${ref.referenceName}@${ref.line}:${ref.column}`))
      .toEqual(expect.arrayContaining(['extends Component@6:27', 'calls helper@8:58', 'calls helper@13:9']));
  });

  it('reads class fields as it does without such a name', () => {
    const source = (name: string) => `class Panel extends Base {
  static title = 'x';
  #count = 0;
  state = { open: false };
  onPick = (e) => { this.pick(e); };
  onSlide = throttle((e) => { slide(e); });
  static async load() { return get(); }
  render() { return <div ${name}="p" onClick={this.onPick}>{label()}</div>; }
}
`;
    expect(canon(extractFromSource(file, source('class'), language))).toEqual(canon(extractFromSource(file, source('klass'), language)));
  });
});

const PROJECT: Record<string, string> = {
  'package.json': JSON.stringify({ name: 'app', dependencies: { preact: '^10.0.0', vue: '^3.5.0' } }),
  'src/helper.js': HELPER,
  'src/icons.js': 'export default function Default() { return null; }\n',
  'src/Title.jsx': IN_BODIES,
  'src/Shell.jsx': IN_STORED_TEXT,
  // JSX in a `.js` file, as Preact and older React projects write it.
  'src/plain.js': `import { helper } from './helper';
export function render() {
  return <span class="x">{helper('b')}</span>;
}
export function after() { return helper('c'); }
`,
  // The report's file, as it is: a Vue component whose plain <script> renders with JSX.
  'src/components/Title.vue': `<script>
export default {
  data() {
    return { label: 'Hello' };
  },
  render() {
    return <div class="title">{this.label}</div>;
  }
};
</script>
`,
  // The same with something for the element to call.
  'src/components/Label.vue': `<script>
import { helper } from '../helper';
export default {
  data() {
    return { label: 'Hello' };
  },
  render() {
    return <div class="title">{helper(this.label)}</div>;
  }
};
</script>
`,
  // lang="jsx" is read as JavaScript too.
  'src/components/Field.vue': `<script lang="jsx">
import { helper } from '../helper';
export default {
  render() {
    return <label for="name" class="field">{helper('f')}</label>;
  }
};
</script>
`,
  // Nothing that should change: the words as JavaScript's own, and in text.
  'src/keep.js': `import { helper } from './helper';
export class Keep { for(list) { return new Keep(list); } }
export const html = '<div class="x"></div><label for="y"></label>';
export const page = (name) => \`<div class="page" for="\${helper(name)}"></div>\`;
// <div class="x" />
export const options = { class: 'a', for: 'b', default: helper('d') };
`,
};

describe('a project that writes class= and for= in JSX', () => {
  let root = '';
  let graph: CodeGraph | undefined;

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-jsx-reserved-names-'));
    for (const [file, text] of Object.entries(PROJECT)) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), text);
    }
    graph = await CodeGraph.init(root, { index: true });
  }, 60_000);

  afterAll(() => {
    graph?.close();
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  const named = (file: string, kind: string, name: string): Node => {
    const node = graph!.getNodesInFile(file).find((n) => n.kind === kind && n.name === name);
    expect(node, `${kind} ${name} in ${file}`).toBeDefined();
    return node!;
  };
  /** The names of what `node` calls. */
  const calls = (node: Node): string[] =>
    graph!.getOutgoingEdges(node.id).filter((e) => e.kind === 'calls').map((e) => graph!.getNode(e.target)!.name).sort();

  it('reports no file as one that could not be parsed', () => {
    for (const file of Object.keys(PROJECT).filter((f) => f !== 'package.json')) {
      const record = graph!.getFile(file);
      expect(record, `${file} is stored`).not.toBeNull();
      expect(record!.errors ?? [], file).toEqual([]);
    }
  });

  it("links the calls made in the report's Vue component", () => {
    // `data` and `render` were there before, from the options the component declares; the call was not.
    expect(calls(named('src/components/Label.vue', 'method', 'render'))).toEqual(['helper']);
    expect(graph!.getNodesInFile('src/components/Title.vue').filter((n) => n.kind === 'method').map((n) => n.name).sort()).toEqual(['data', 'render']);
    expect(calls(named('src/components/Field.vue', 'method', 'render'))).toEqual(['helper']);
  });

  it('keeps the components and calls of a .jsx and a .js file', () => {
    expect(calls(named('src/Title.jsx', 'function', 'Title'))).toEqual(['helper']);
    expect(calls(named('src/Title.jsx', 'function', 'Fancy'))).toEqual(['helper']);
    expect(calls(named('src/Title.jsx', 'function', 'Other'))).toEqual(['Title']);
    expect(calls(named('src/plain.js', 'function', 'render'))).toEqual(['helper']);
    expect(calls(named('src/plain.js', 'function', 'after'))).toEqual(['helper']);
    // An element named through `this` and through a module's default.
    expect(calls(named('src/Shell.jsx', 'method', 'render'))).toEqual(expect.arrayContaining(['helper']));
    expect(calls(named('src/Shell.jsx', 'function', 'after'))).toEqual(['helper']);
    expect(named('src/Shell.jsx', 'constant', 'banner').signature).toBe('= <div class="banner" for="x">hi</div>');
  });

  it("leaves the words where they are JavaScript's own, and in text", () => {
    expect(named('src/keep.js', 'class', 'Keep')).toBeDefined();
    expect(named('src/keep.js', 'method', 'for')).toBeDefined();
    expect(named('src/keep.js', 'constant', 'html').signature).toBe(`= '<div class="x"></div><label for="y"></label>'`);
    expect(calls(named('src/keep.js', 'function', 'page'))).toEqual(['helper']);
    expect(named('src/keep.js', 'constant', 'options').signature).toBe("= { class: 'a', for: 'b', default: helper('d') }");
  });
});
