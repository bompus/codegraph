/**
 * A call named after a Kotlin modifier keyword at the start of a statement
 * (#3410), like Gradle's `allOpen { … }` or a class's own `open()`, was a parse
 * error under tree-sitter-kotlin 0.3.8. The grammar reads the call now, while a
 * run of modifiers before a declaration stays modifiers.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';
import { extractFromSource } from '../src/extraction';

const GRADLE = `plugins {
    kotlin("plugin.jpa") version "2.1.0"
}

allOpen {
    annotation("jakarta.persistence.Entity")
}

noArg { annotation("jakarta.persistence.Entity") }
`;

const DOOR = `class Door {
    fun open() {}
    fun close() {}
    fun inline(x: Int): Int = x

    fun reopen() {
        open()
    }

    fun toggle(isOpen: Boolean) {
        if (isOpen) close() else open()
    }

    fun widen(): Int {
        inline(1)
        return 0
    }
}
class Row { infix fun get(key: Int): Int = key }
class Other { fun get(i: Int): Int = i }
class Table { fun insert(body: () -> Unit): Row = Row() }
fun peek(t: Table): Int = t.insert { } get 1
`;

const MODIFIERS = `import com.example.support.Lock

actual open class Lockable {
    internal val lock = Lock()
}

internal sealed interface Argument {
    fun render(): String
}

class Holder(
    @JvmField @Transient internal val coroutine: Any?,
    private vararg val tables: String
)
`;

const callNames = (refs: { referenceKind: string; referenceName: string }[]) =>
  refs.filter((r) => r.referenceKind === 'calls').map((r) => r.referenceName);

describe('Kotlin calls named after a modifier keyword (#3410)', () => {
  it('a Gradle script calling annotation(…) in allOpen / noArg parses clean and keeps the calls', () => {
    const result = extractFromSource('build.gradle.kts', GRADLE, 'kotlin');
    expect(result.errors.filter((e) => e.code === 'parse_error')).toEqual([]);
    const calls = callNames(result.unresolvedReferences);
    expect(calls.filter((n) => n === 'annotation')).toHaveLength(2);
    expect(calls).toEqual(expect.arrayContaining(['allOpen', 'noArg', 'plugins']));
  });

  it('a statement-start open() / inline(…) parses as a call, also after else', () => {
    const result = extractFromSource('src/Door.kt', DOOR, 'kotlin');
    expect(result.errors.filter((e) => e.code === 'parse_error')).toEqual([]);
    const calls = callNames(result.unresolvedReferences);
    expect(calls.filter((n) => n === 'open' || n === 'inline')).toEqual(['open', 'open', 'inline']);
  });

  it('a run of modifiers before a declaration stays modifiers', () => {
    const result = extractFromSource('src/Lockable.kt', MODIFIERS, 'kotlin');
    expect(result.errors.filter((e) => e.code === 'parse_error')).toEqual([]);
    const byName = (name: string) => result.nodes.find((n) => n.name === name);
    expect(byName('Lockable')?.kind).toBe('class');
    expect(byName('lock')?.kind).toBe('field');
    expect(byName('Argument')?.kind).toBe('interface');
    expect(byName('render')?.kind).toBe('method');
    expect(byName('Holder')?.kind).toBe('class');
  });
});

describe('Kotlin calls named after a modifier keyword, end to end (#3410)', () => {
  let root = '';
  let cg: CodeGraph;

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-kotlin-modifier-calls-'));
    fs.writeFileSync(path.join(root, 'Door.kt'), DOOR);
    cg = await CodeGraph.init(root, { index: true });
  });

  afterAll(() => {
    cg?.close();
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  it('reopen() and toggle() call the class’s own open(), widen() its inline()', () => {
    const callees = (name: string) => cg.getOutgoingEdgesFrom([cg.getNodesByName(name)[0]!.id])
      .filter((e) => e.kind === 'calls').map((e) => cg.getNode(e.target)!.qualifiedName.split('::').slice(-2).join('::')).sort();
    expect(callees('reopen')).toEqual(['Door::open']);
    expect(callees('toggle')).toEqual(['Door::close', 'Door::open']);
    expect(callees('widen')).toEqual(['Door::inline']);
    // `get` after a lambda is not a namesake's.
    expect(callees('peek')).toEqual(['Table::insert']);
  });
});
