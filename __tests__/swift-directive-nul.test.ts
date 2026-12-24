/**
 * `#if`, `#elseif`, `#else` and `#endif` followed by a NUL or the end of the
 * file (docs/grammars/tree-sitter-swift.patch). The scanner of tree-sitter-swift
 * 0.7.4 went on matching the bytes past the end of the directive's string, so a
 * token's length depended on how the build laid out its strings. Every token
 * must be as long as its word.
 */
import { describe, it, expect } from 'vitest';
import { parseSourceTreeSync, type TreeNode } from '../src/extraction/parse-tree';

const BLOCKS: Record<string, string> = {
  '#if': 'let z = 0\n#if',
  '#elseif': '#if A\nlet a = 1\n#elseif',
  '#else': '#if A\nlet a = 1\n#else',
  '#endif': '#if A\nlet a = 1\n#endif',
};
// The last four are what followed the words in memory in a Linux build without the fix.
const AFTER = ['', '\0', '\0\n', '\0 B\n', '\0\0\n', '\0#endif\n', '\0elseA\n', '\0else', '\0elseif B\n#endif\n', '\n', ' B\n', '\0in', '\0-', '\0{', '\0tuple_end'];

describe('a Swift directive before a NUL or the end of the file', () => {
  it.each(Object.entries(BLOCKS))('%s ends where its word ends', (word, block) => {
    for (const text of AFTER.flatMap((after) => [block + after, (block + after).replace(/\n/g, '\r\n')])) {
      const tokens: string[] = [];
      const visit = (node: TreeNode): void => {
        if (node.childCount === 0) {
          const at = text.slice(node.startIndex, node.endIndex);
          if (/^\s*#(if|else|end)/.test(at)) tokens.push(at.trim());
        }
        for (let i = 0; i < node.childCount; i++) visit(node.child(i)!);
      };
      visit(parseSourceTreeSync(text, 'swift')!.rootNode);
      expect(tokens.filter((t) => !(t in BLOCKS)), JSON.stringify(text)).toEqual([]);
      expect(tokens, JSON.stringify(text)).toContain(word);
    }
  });
});
