/**
 * Every synthesizing pass is known to link either two programs or one (#3320).
 * `codegraph affected` stops at the first kind, so a new pass has to be sorted.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';
import type { QueryBuilder } from '../src/db/queries';
import type { Edge } from '../src/types';
import { CROSS_PROCESS_LINKS, PARTLY_CROSS_PROCESS_LINKS } from '../src/resolution/cross-process-links';

/** Both sides run in one program: a native module in its own app, an event a process sends itself. */
const WITHIN_ONE_PROGRAM = [
  'angular-binding', 'angular-event', 'angular-router-link', 'angular-template', 'arkui-emitter', 'arkui-route', 'arkui-state', 'callback', 'closure-collection', 'const-alias', 'cpp-override', 'cpp-template-argument', 'drupal-hook',
  'erlang-behaviour', 'erlang-gen-server', 'event-emitter', 'expo-cross-platform', 'expo-router-return',
  'fabric-native-impl', 'flutter-build', 'flutter-nav', 'fn-pointer-dispatch', 'gin-middleware-chain', 'go-func-field', 'go-grpc-stub-impl', 'go-implements', 'go-method-contains', 'goframe-route', 'interface-impl',
  'jsx-render', 'kotlin-expect-actual', 'laravel-event', 'mediatr-dispatch', 'mybatis-java-xml', 'next-link',
  'next-proxy', 'ngrx-dispatch', 'ngrx-select', 'nix-option-path', 'object-registry', 'pascal-form', 'pinia-store', 'react-render', 'react-router-link', 'redux-thunk', 'rn-cross-platform', 'rn-dynamic-module', 'rn-event-channel', 'rtk-query', 'spring-event', 'sveltekit-link', 'sveltekit-load', 'sveltekit-page',
  'tanstack-link', 'test-request', 'vue-handler', 'vue-router-link', 'vuex-dispatch',
];

/**
 * A queue's producer and consumer may run in one process: a test that enqueues
 * the job runs its consumer inline (Laravel's sync queue, Celery's eager mode,
 * Sidekiq's inline testing).
 */
const MAY_RUN_INLINE = ['queue-job', 'celery-dispatch', 'sidekiq-dispatch', 'laravel-job'];

/** Each name a pass writes as `synthesizedBy`, spelled there or in a constant. */
function namesWritten(): string[] {
  const dir = path.resolve(__dirname, '../src/resolution');
  const names = new Set<string>();
  for (const file of fs.readdirSync(dir, { recursive: true, encoding: 'utf-8' }).filter((f) => f.endsWith('.ts'))) {
    const code = fs.readFileSync(path.join(dir, file), 'utf-8').replace(/\/\*[\s\S]*?\*\//g, '');
    for (const m of code.matchAll(/\bsynthesizedBy:\s*(?:'([^']+)'|([A-Z][A-Z_]*)\b|([^,}\n]+))/g)) {
      const name = m[1] ?? (m[2] && new RegExp(`const ${m[2]} = '([^']+)'`).exec(code)?.[1]);
      expect(name, `${file}: ${m[0]} is not spelled out`).toBeTruthy();
      names.add(name!);
    }
  }
  return [...names].sort();
}

describe('links between two programs', () => {
  let root: string;
  let cg: CodeGraph;

  beforeAll(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-cross-process-')));
    fs.writeFileSync(path.join(root, 'a.ts'), 'export function a() {}\n');
    fs.writeFileSync(path.join(root, 'b.ts'), 'export function b() {}\n');
    cg = await CodeGraph.init(root, { index: true });
  });
  afterAll(() => {
    cg.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  /** Whether `skipTiers` leaves out a link a -> b; without it the link is always followed. */
  const stopsAt = (kind: Edge['kind'], metadata: Edge['metadata']): boolean => {
    const { queries } = cg as unknown as { queries: QueryBuilder };
    const [source, target] = ['a', 'b'].map((name) => cg.getNodesByName(name)[0]!.id) as [string, string];
    queries.deleteEdgesBySource(source);
    queries.insertEdges([{ source, target, kind, metadata }]);
    expect(cg.getFileDependents('b.ts')).toEqual(['a.ts']);
    return cg.getFileDependents('b.ts', { skipTiers: true }).length === 0;
  };

  it('sorts every name a pass writes', () => {
    expect([...CROSS_PROCESS_LINKS, ...PARTLY_CROSS_PROCESS_LINKS, ...WITHIN_ONE_PROGRAM, ...MAY_RUN_INLINE].sort()).toEqual(namesWritten());
  });

  it('stops at each link between two programs and at no other', () => {
    for (const by of CROSS_PROCESS_LINKS) expect(stopsAt('calls', { synthesizedBy: by }), by).toBe(true);
    for (const by of [...WITHIN_ONE_PROGRAM, ...MAY_RUN_INLINE]) expect(stopsAt('calls', { synthesizedBy: by }), by).toBe(false);
    for (const by of PARTLY_CROSS_PROCESS_LINKS) {
      expect(stopsAt('calls', { synthesizedBy: by }), by).toBe(false);
      expect(stopsAt('calls', { synthesizedBy: by, tier: 'client→server' }), by).toBe(true);
    }
    expect(stopsAt('references', { synthesizedBy: 'tauri-event' })).toBe(true);
    expect(stopsAt('references', undefined)).toBe(false);
  });
});
