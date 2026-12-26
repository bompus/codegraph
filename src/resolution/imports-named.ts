/**
 * A file's import that binds a name, found without reading all of them: each
 * reference of the file asks, and a generated file can import thousands.
 */

import type { ImportMapping } from './types';

/** Below this many imports a pass over all of them is as quick. */
const FEW_IMPORTS = 16;

/** By a file's imports, as the context hands them out: the first that binds each name. */
const FIRST = new WeakMap<readonly ImportMapping[], Map<string, ImportMapping>>();

/** `imports.find((m) => m.localName === name)`. */
export function importNamed(imports: readonly ImportMapping[], name: string | undefined | null): ImportMapping | undefined {
  if (typeof name !== 'string') return undefined;
  if (imports.length < FEW_IMPORTS) return imports.find((m) => m.localName === name);
  let first = FIRST.get(imports);
  if (!first) {
    first = new Map();
    for (const m of imports) if (!first.has(m.localName)) first.set(m.localName, m);
    FIRST.set(imports, first);
  }
  return first.get(name);
}
