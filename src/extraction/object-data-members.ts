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

/** An owner's members by name (search/object-member-names.ts). */
export class MemberList {
  names = '';
  lines = '';
  private line = 0;

  token(token: string): void {
    this.names += (this.names ? ' ' : '') + token;
  }

  add(name: string, member: SyntaxNode): void {
    this.token(name);
    const start = member.startPosition.row + 1;
    const more = member.endPosition.row + 1 - start;
    this.lines += `${this.lines ? ' ' : ''}${start - this.line}${more > 0 ? `+${more}` : ''}`;
    this.line = start;
  }
}

/** What the walk needs of the extractor. */
export interface DataMemberHost {
  source: string;
  /** Whether a member is a function, which its object owns already. */
  isFunctionMember: (member: SyntaxNode) => boolean;
  /** Makes a `field` under the scope on top, and puts it there; false when it could not. */
  enterField: (name: string, member: SyntaxNode, extra: Partial<Node>) => boolean;
  leave: () => void;
  /** Takes the name of every member, when the owner lists them. */
  list: MemberList | null;
}

/** A member that holds the literal being walked; `made` once it has a node. */
interface Holder { member: SyntaxNode; name: string; made: boolean }

/** What `value` is, through `as const`, `satisfies T` and parentheses. */
export function unwrappedValue(value: SyntaxNode | null): SyntaxNode | null {
  let node = value;
  while (node && ['as_expression', 'satisfies_expression', 'parenthesized_expression'].includes(node.type)) {
    node = node.namedChildren.find((child) => child?.type !== 'comment') ?? null;
  }
  return node;
}

/** The object literal `value` is, the same wrappers taken off. */
export function objectLiteralOf(value: SyntaxNode | null): SyntaxNode | null {
  const node = unwrappedValue(value);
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
    // Listed before what it holds, with `#` before one that has a node.
    const { list } = host;
    const before = list?.names.length ?? 0;
    list?.add(name, member);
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
    if (nested) {
      const named = list?.names ?? '';
      list?.token('{');
      const inner = list?.names.length;
      walkDataMembers(host, nested, holders);
      if (list && list.names.length === inner) list.names = named;
      else list?.token('}');
    }
    if (holders.pop()?.made) {
      host.leave();
      if (list) list.names = `${list.names.slice(0, before && before + 1)}#${list.names.slice(before && before + 1)}`;
    }
  }
}
