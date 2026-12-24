/**
 * Three grammar scanners keep a character or a count in a C `char` (upstream
 * #3645). Where that is signed, a word with an accented letter, or a count over
 * 127, never matched its end, and the rest of the file was lost.
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';

const LONG = 'E'.repeat(140);
const HASHES = '#'.repeat(130);

describe('what follows a text a scanner measures in a char', () => {
  let dir = '';
  let cg: CodeGraph | undefined;
  afterEach(() => {
    cg?.close();
    cg = undefined;
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  it.each([
    ['a Ruby heredoc whose word has an accented letter', 'a.rb', "x = <<'é'\nbody\né\ndef after\n  1\nend\n", 'after'],
    ['an indented one, with letters around it', 'b.rb', 'x = <<~"DÉBUT"\n  body\n  DÉBUT\ndef after\n  1\nend\n', 'after'],
    ['a Terraform heredoc with a name of 140 characters', 'c.tf', `resource "a" "doc" {\n  t = <<${LONG}\nhello\n${LONG}\n}\nresource "a" "after" {\n  x = 1\n}\n`, 'a.after'],
    ['a Swift raw string with 130 #', 'd.swift', `let s = ${HASHES}"a \\${HASHES}(1) b"${HASHES}\nfunc after() {}\n`, 'after'],
  ])('is indexed after %s', async (_what, file, source, name) => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-scanner-char-'));
    fs.writeFileSync(path.join(dir, file), source);
    cg = await CodeGraph.init(dir, { index: true });
    expect(cg.getNodesInFile(file).map((n) => n.name)).toContain(name);
  });
});
