/**
 * An object literal's data members, and the resolver (upstream #3408).
 *
 * A documented `ParseError` in `const ErrorCodes = { ParseError: -32700, … }`
 * is a `field` node, the only thing of that kind the JavaScript family has, so
 * that a search finds it. Code reaches it through its owner, never bare, so the
 * resolver is never shown it: it made every `new ParseError()` a choice between
 * two. The kernel's node table (resolve/node_table.rs) leaves out the same rows.
 */
import type { Node } from '../types';

/** The languages whose code the JavaScript walker reads, component scripts among them. */
const OBJECT_MEMBER_LANGUAGES: ReadonlySet<string> = new Set(['typescript', 'tsx', 'javascript', 'jsx', 'arkts', 'vue', 'svelte', 'astro']);

/** {@link isObjectDataMember} as a SQL condition on a row of `nodes`. */
export const OBJECT_DATA_MEMBER_SQL = `(kind = 'field' AND language IN (${[...OBJECT_MEMBER_LANGUAGES].map((l) => `'${l}'`).join(', ')}))`;

export function isObjectDataMember(node: Node): boolean {
  return node.kind === 'field' && OBJECT_MEMBER_LANGUAGES.has(node.language);
}

/** `nodes` without object data members; the same array when it holds none, as caches are keyed by it. */
export function withoutObjectDataMembers(nodes: Node[]): Node[] {
  return nodes.some(isObjectDataMember) ? nodes.filter((n) => !isObjectDataMember(n)) : nodes;
}

/** The same over a stream, which keeps a whole kind out of memory (#1212). */
export function* iterateWithoutObjectDataMembers(nodes: Iterable<Node>): IterableIterator<Node> {
  for (const node of nodes) if (!isObjectDataMember(node)) yield node;
}
