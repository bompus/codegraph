/**
 * The documented data members of a named object literal, as `field` nodes, for
 * the generic extractor (upstream #3408). The kernel's walker does the same in
 * codegraph-kernel/src/tsjs/data_members.rs, and the two must agree
 * (kernel-generic-extractor-tree.test.ts).
 */
import type { TreeNode as SyntaxNode } from './parse-tree';
import type { Node } from '../types';
import { getChildByField, getNodeText, getPrecedingDocstring, sliceUnits } from './tree-sitter-helpers';

/** A bound on the recursion; nothing a person writes nests deeper. */
const MAX_DEPTH = 32;
/** How much of a member's value its signature shows. */
const VALUE_CHARS = 60;

/** What the walk needs of the extractor. */
export interface DataMemberHost {
  source: string;
  /** Whether a member is a function, which its object owns already. */
  isFunctionMember: (member: SyntaxNode) => boolean;
  /** Makes a `field` under the scope on top, and puts it there; false when it could not. */
  enterField: (name: string, member: SyntaxNode, extra: Partial<Node>) => boolean;
  leave: () => void;
}

/** A member that holds the literal being walked; `made` once it has a node. */
interface Holder { member: SyntaxNode; name: string; made: boolean }

/** The object literal `value` is, through `as const`, `satisfies T` and parentheses. */
export function objectLiteralOf(value: SyntaxNode | null): SyntaxNode | null {
  let node = value;
  while (node && ['as_expression', 'satisfies_expression', 'parenthesized_expression'].includes(node.type)) {
    node = node.namedChildren.find((child) => child?.type !== 'comment') ?? null;
  }
  return node?.type === 'object' || node?.type === 'object_expression' ? node : null;
}

/** Walks `literal`, whose owner stands on top of the host's scopes. */
export function walkDataMembers(host: DataMemberHost, literal: SyntaxNode, holders: Holder[] = []): void {
  let underComment = false;
  for (const member of literal.namedChildren) {
    const commented = underComment;
    underComment = member?.type === 'comment';
    if (member?.type !== 'pair' || host.isFunctionMember(member)) continue;
    const key = getChildByField(member, 'key');
    if (key?.type !== 'property_identifier' && key?.type !== 'string') continue;
    const name = getNodeText(key, host.source).replace(/^['"`]|['"`]$/g, '');
    if (!/^[A-Za-z_$][\w$]*$/.test(name)) continue;
    const value = getChildByField(member, 'value');
    const nested = holders.length + 1 < MAX_DEPTH ? objectLiteralOf(value) : null;
    // The comment above the member, never the one trailing the member before it.
    const docstring = commented ? getPrecedingDocstring(member, host.source, [], true) : undefined;
    holders.push({ member, name, made: false });
    if (docstring) {
      const text = value && !nested ? getNodeText(value, host.source) : '';
      const shown = sliceUnits(text, VALUE_CHARS);
      const signature = text ? `= ${shown}${shown.length < text.length ? '...' : ''}` : undefined;
      // First those above it that have no node yet, each under the one before.
      holders.forEach((holder, i) => {
        holder.made ||= host.enterField(holder.name, holder.member, i === holders.length - 1 ? { docstring, signature } : {});
      });
    }
    if (nested) walkDataMembers(host, nested, holders);
    if (holders.pop()?.made) host.leave();
  }
}
