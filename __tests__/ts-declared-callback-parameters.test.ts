/**
 * A TS callback's own parameter with no type written has the type that the
 * function type its function is declared with gives it (#3443), as one passed
 * to a call has its callee's (ts-callback-parameter-types): `const onChange:
 * OnChange = ({ scene }) => …` with `type OnChange = (props: { scene: Scene })
 * => void` makes `scene` a `Scene`, so `scene.mutateElement()` is `Scene`'s,
 * not another class's method of the name. Read only where that is exact: the
 * function is the whole value of a `const`/`let`/`var` written with a
 * function type, or with an alias of one the file imports or declares; the
 * parameter is a plain name, or a name an object pattern takes from an
 * object type written in the function type. Anything else is read as before.
 *
 * And a method guessed by its name alone is guessed among TypeScript and TSX
 * (and JavaScript) alike: a `.tsx` file's call no longer takes the one `.tsx`
 * class with the method past a `.ts` class that has it too.
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';

let roots: string[] = [];
let graphs: CodeGraph[] = [];

afterEach(() => {
  for (const graph of graphs) graph.close();
  graphs = [];
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
  roots = [];
});

function write(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
}

async function index(files: Record<string, string>): Promise<{ graph: CodeGraph; root: string }> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-ts-declared-callbacks-'));
  roots.push(root);
  write(root, files);
  const graph = await CodeGraph.init(root, { index: true });
  graphs.push(graph);
  return { graph, root };
}

/** The methods the function `name` calls: `Owner::method (file:line) confidence`. */
function methods(graph: CodeGraph, name: string): string[] {
  const from = graph.getNodesByKind('function').find((n) => n.name === name);
  expect(from, `${name} should be indexed`).toBeDefined();
  return graph.getOutgoingEdges(from!.id).filter((e) => e.kind === 'calls')
    .map((e) => ({ e, t: graph.getNode(e.target)! }))
    .filter(({ t }) => t.kind === 'method')
    .map(({ e, t }) => `${t.qualifiedName} (${t.filePath}:${t.startLine}) ${e.metadata?.confidence}`)
    .sort();
}

/** The issue's project. */
const SCENE = 'export class Scene {\n  mutateElement(id: number): number { return id; }\n  onlyScene(): void {}\n}\n';
const APP = 'export class App {\n  mutateElement(id: number): number { return -id; }\n}\n';
const TYPES =
  "import type { Scene } from './scene';\n" +
  'export type OnChange = (props: { scene: Scene; value: number }) => void;\n' +
  'export type OnScene = (scene: Scene) => void;\n';
const ANGLE =
  "import type { Scene } from './scene';\n" +
  "import type { OnChange, OnScene } from './types';\n\n" +
  'export const destructured: OnChange = ({ scene, value }) => {\n  scene.mutateElement(value);\n};\n\n' +
  'export const plain: OnScene = (scene) => {\n  scene.mutateElement(1);\n};\n\n' +
  'export const annotated = ({ scene, value }: { scene: Scene; value: number }) => {\n  scene.mutateElement(value);\n};\n';

describe('a parameter typed by the function type its function is declared with (#3443)', () => {
  it('calls the method of that type, whichever file kinds the classes are in', async () => {
    const tsxApp = await index({ 'src/scene.ts': SCENE, 'src/app.tsx': APP, 'src/types.ts': TYPES, 'src/angle.tsx': ANGLE });
    for (const fn of ['destructured', 'plain', 'annotated']) {
      expect(methods(tsxApp.graph, fn), fn).toEqual(['Scene::mutateElement (src/scene.ts:2) 0.9']);
    }
    const tsApp = await index({ 'src/scene.ts': SCENE, 'src/app.ts': APP, 'src/types.ts': TYPES, 'src/angle.tsx': ANGLE });
    for (const fn of ['destructured', 'plain', 'annotated']) {
      expect(methods(tsApp.graph, fn), fn).toEqual(['Scene::mutateElement (src/scene.ts:2) 0.9']);
    }
    const tsxScene = await index({
      'src/scene.tsx': SCENE, 'src/app.ts': APP, 'src/types.ts': TYPES,
      'src/angle.ts': ANGLE,
    });
    for (const fn of ['destructured', 'plain', 'annotated']) {
      expect(methods(tsxScene.graph, fn), fn).toEqual(['Scene::mutateElement (src/scene.tsx:2) 0.9']);
    }
  });

  it('reads it whatever the parameter is called, through the shapes a function type is written in', async () => {
    const { graph } = await index({
      'src/scene.ts': SCENE,
      'src/app.ts': APP,
      'src/types.ts':
        "import type { Scene } from './scene';\n" +
        'export type OnChange = (props: { scene: Scene; value: number }) => void;\n' +
        'export type OnScene = (scene: Scene) => void;\n' +
        'export type Second = (value: number, target?: Scene) => void;\n' +
        'export type Drag<P> = (props: {\n  property: P\n  scene: Scene\n  count?: number\n}) => void;\n' +
        'export type Maybe = ((scene: Scene) => void) | undefined;\n',
      'src/use.ts':
        "import type { Scene } from './scene';\n" +
        "import type { OnChange, OnScene, Second, Drag, Maybe } from './types';\n" +
        'type Local = (thing: Scene) => void;\n' +
        'export const renamed: OnChange = ({ scene: thing, value }) => {\n  thing.mutateElement(value);\n};\n' +
        'export const defaulted: OnChange = ({ value, scene: thing = null as any }) => {\n  thing.mutateElement(value);\n};\n' +
        'export const positional: OnScene = (x) => {\n  x.mutateElement(1);\n};\n' +
        'export const lone: OnScene = x => {\n  x.mutateElement(1);\n};\n' +
        'export const expression: OnScene = function (x) {\n  x.mutateElement(1);\n};\n' +
        'export const later: OnScene = async (x) => {\n  x.mutateElement(1);\n};\n' +
        'export const second: Second = (value, x) => {\n  x!.mutateElement(value);\n};\n' +
        "export const generic: Drag<'angle'> = ({ scene: thing, count }) => {\n  thing.mutateElement(count ?? 0);\n};\n" +
        'export const optional: Maybe = (x) => {\n  x.mutateElement(1);\n};\n' +
        'export const local: Local = (x) => {\n  x.mutateElement(1);\n};\n' +
        'export const inline: (thing: Scene) => void = (x) => {\n  x.mutateElement(1);\n};\n',
    });
    for (const fn of ['renamed', 'defaulted', 'positional', 'lone', 'expression', 'later', 'second', 'generic', 'optional', 'local', 'inline']) {
      expect(methods(graph, fn), fn).toEqual(['Scene::mutateElement (src/scene.ts:2) 0.9']);
    }
  });

  it('reads nothing new where the function type does not say one type for the parameter', async () => {
    const { graph } = await index({
      'package.json': JSON.stringify({ name: 'app', dependencies: { 'some-ui': '^1.0.0' } }),
      'src/scene.ts': SCENE,
      'src/app.ts': APP,
      'src/types.ts':
        "import type { Scene } from './scene';\n" +
        "import type { App } from './app';\n" +
        'export type Either = (thing: Scene | App) => void;\n' +
        'export type Many = (things: Scene[]) => void;\n' +
        'export type Generic = <T>(thing: T) => void;\n' +
        'export type Of<T> = (thing: T, props: { item: T; nested: { scene: Scene } }) => void;\n' +
        'export type Named = (props: Props) => void;\n' +
        'export interface Props {\n  scene: Scene;\n}\n' +
        'export type Rest = (...things: Scene[]) => void;\n' +
        'export type Two = ((thing: Scene) => void) | ((thing: App) => void);\n' +
        'export interface Callable {\n  (thing: Scene): void;\n}\n' +
        'export type Short = () => void;\n',
      'src/use.ts':
        "import type { Scene } from './scene';\n" +
        "import type { Either, Many, Generic, Of, Named, Rest, Two, Callable, Short } from './types';\n" +
        "import type { Handler } from 'some-ui';\n" +
        'export const either: Either = (x) => {\n  x.mutateElement(1);\n};\n' +
        'export const many: Many = (x) => {\n  x.mutateElement(1);\n};\n' +
        'export const generic: Generic = (x) => {\n  x.mutateElement(1);\n};\n' +
        'export const parameter: Of<Scene> = (x) => {\n  x.mutateElement(1);\n};\n' +
        'export const parameterProperty: Of<Scene> = (first, { item: x }) => {\n  x.mutateElement(1);\n};\n' +
        'export const nested: Of<Scene> = (first, { nested: { scene: x } }) => {\n  x.mutateElement(1);\n};\n' +
        'export const named: Named = ({ scene: x }) => {\n  x.mutateElement(1);\n};\n' +
        'export const rest: Rest = (...x) => {\n  x[0].mutateElement(1);\n};\n' +
        'export const afterRest: Rest = (first, x) => {\n  x.mutateElement(1);\n};\n' +
        'export const two: Two = (x) => {\n  x.mutateElement(1);\n};\n' +
        'export const callable: Callable = (x) => {\n  x.mutateElement(1);\n};\n' +
        'export const beyond: Short = (x?: any) => {\n  x.mutateElement(1);\n};\n' +
        'export const outside: Handler = (x) => {\n  x.mutateElement(1);\n};\n' +
        'export const untyped = (x) => {\n  x.mutateElement(1);\n};\n' +
        'export const reassigned: Named = ({ scene: x }) => {\n  x = null as any;\n  x.mutateElement(1);\n};\n',
    });
    // Two classes declare `mutateElement`, and `x` names neither.
    for (const fn of ['either', 'many', 'generic', 'parameter', 'parameterProperty', 'nested', 'named', 'rest', 'afterRest', 'two',
      'callable', 'beyond', 'outside', 'untyped', 'reassigned']) {
      expect(methods(graph, fn), fn).toEqual([]);
    }
  });

  it('finds the function type by its import, never as a type of the calling file with that name', async () => {
    const { graph } = await index({
      'package.json': JSON.stringify({ name: 'app', dependencies: { 'some-ui': '^1.0.0' } }),
      'src/scene.ts': SCENE,
      'src/app.ts': APP,
      'src/types.ts': TYPES + "import type { App } from './app';\nexport type Handler = (x: App) => void;\n",
      'src/outside.ts':
        "import type * as UI from 'some-ui';\nimport type { App } from './app';\ntype Handler = (x: App) => void;\n" +
        'export const outside: UI.Handler = (x) => {\n  x.mutateElement(1);\n};\n',
      'src/renamed.ts':
        "import type { OnScene as Handler } from './types';\nimport type * as Types from './types';\n" +
        'export const renamed: Handler = (x) => {\n  x.mutateElement(1);\n};\n' +
        'export const namespaced: Types.OnScene = (x) => {\n  x.mutateElement(1);\n};\n',
    });
    expect(methods(graph, 'outside')).toEqual([]);
    expect(methods(graph, 'renamed')).toEqual(['Scene::mutateElement (src/scene.ts:2) 0.9']);
    expect(methods(graph, 'namespaced')).toEqual(['Scene::mutateElement (src/scene.ts:2) 0.9']);
  });

  it('leaves a taken parameter that has a type of its own to that type, past a wider guard', async () => {
    const { graph } = await index({
      'src/editors.ts':
        'export interface Editor {\n  select(): void;\n}\nexport interface Active extends Editor {\n  select(): void;\n}\n' +
        'export function isEditor(x: unknown): x is Editor {\n  return !!x;\n}\n',
      'src/use.ts':
        "import { type Active, type Editor, isEditor } from './editors';\n" +
        'export const taken = ({ editor }: { editor: Active }) => {\n  if (isEditor(editor)) {\n    editor.select();\n  }\n};\n',
    });
    expect(methods(graph, 'taken')).toEqual(['Active::select (src/editors.ts:5) 0.9']);
  });

  it('a sync re-reads the call when the file declaring the function type changes it', async () => {
    const files = {
      'src/scene.ts': SCENE,
      'src/app.ts': APP,
      'src/types.ts': TYPES,
      'src/use.ts': "import type { OnScene } from './types';\nexport const run: OnScene = (x) => {\n  x.mutateElement(1);\n};\n",
    };
    const { graph, root } = await index(files);
    expect(methods(graph, 'run')).toEqual(['Scene::mutateElement (src/scene.ts:2) 0.9']);
    const edited = "import type { App } from './app';\nexport type OnScene = (scene: App) => void;\n";
    write(root, { 'src/types.ts': edited });
    await graph.sync();
    const synced = methods(graph, 'run');
    expect(synced).toEqual(['App::mutateElement (src/app.ts:2) 0.9']);
    const fresh = await index({ ...files, 'src/types.ts': edited });
    expect(methods(fresh.graph, 'run')).toEqual(synced);
  }, 90_000);
});

// Upstream writes these receivers `: any`. The fork gives a receiver written `any` no
// guess at all, so here they have no type.
describe('a method guessed by its name, across .ts and .tsx (#3443)', () => {
  it('is not the one .tsx class with the method when a .ts class has it too', async () => {
    const { graph } = await index({
      'src/scene.ts': SCENE,
      'src/app.tsx': APP,
      'src/use.tsx':
        'export function named(scene) {\n  scene.mutateElement(1);\n}\n' +
        'export function unnamed(x) {\n  x.mutateElement(1);\n}\n' +
        'export function both(appScene) {\n  appScene.mutateElement(1);\n}\n' +
        'export function word(sceneItem) {\n  sceneItem.mutateElement(1);\n}\n',
    });
    // The receiver's name picks between the two; with no such evidence there is no guess.
    expect(methods(graph, 'named')).toEqual(['Scene::mutateElement (src/scene.ts:2) 0.65']);
    expect(methods(graph, 'unnamed')).toEqual([]);
    // The last word names the class, whichever kind of file it is in; one word of its name doesn't.
    expect(methods(graph, 'both')).toEqual(['Scene::mutateElement (src/scene.ts:2) 0.65']);
    expect(methods(graph, 'word')).toEqual([]);
  });

  it('still scores every method of the name where the caller\'s kind of file has none', async () => {
    // rnmapbox's `locationManager.setRequestsAlwaysUse()` in a `.tsx` component: the one
    // TypeScript method is in a `.ts` file, and another language declares the name too.
    const { graph } = await index({
      'src/manager.ts': 'export class LocationManager {\n  setAlways(on: boolean): void {}\n}\n',
      'native/module.py': 'class LocationModule:\n    def setAlways(self, on):\n        pass\n',
      'src/use.tsx': 'export function run(locationManager) {\n  locationManager.setAlways(true);\n}\n',
    });
    expect(methods(graph, 'run')).toEqual(['LocationManager::setAlways (src/manager.ts:2) 0.65']);
  });

  it('still takes the one method of the name there is', async () => {
    const { graph } = await index({
      'src/app.tsx': APP,
      'src/use.tsx': 'export function unnamed(x) {\n  x.mutateElement(1);\n}\n',
    });
    expect(methods(graph, 'unnamed')).toEqual(['App::mutateElement (src/app.tsx:2) 0.7']);
  });
});
