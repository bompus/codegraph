/**
 * An explicit backing field (Kotlin 2.x) is the property's code: the calls in
 * `field = MutableStateFlow(State())` come from the property above it.
 */
import { describe, it, expect } from 'vitest';
import { extractFromSource } from '../src/extraction';
import type { ExtractionResult } from '../src/types';

const SOURCE = `package app

class StatsViewModel : ViewModel() {
    val state: StateFlow<State>
        field = MutableStateFlow(State())

    val refreshing: StateFlow<Boolean>
        field: MutableStateFlow<Boolean> = MutableStateFlow(loading())

    fun loading(): Boolean = false
}

class State
`;

function refsFrom(result: ExtractionResult, name: string): string[] {
  const property = result.nodes.find((n) => n.name === name);
  if (!property) return [];
  return result.unresolvedReferences
    .filter((r) => r.fromNodeId === property.id)
    .map((r) => `${r.referenceKind} ${r.referenceName}`);
}

describe('Kotlin explicit backing fields', () => {
  it('attribute the initializer’s calls to the property, and mint no `field`', () => {
    const result = extractFromSource('src/StatsViewModel.kt', SOURCE, 'kotlin');
    expect(result.errors.filter((e) => e.code === 'parse_error')).toEqual([]);
    expect(result.nodes.some((n) => n.name === 'field')).toBe(false);
    expect(refsFrom(result, 'state')).toEqual(expect.arrayContaining(['calls MutableStateFlow', 'calls State']));
    expect(refsFrom(result, 'refreshing')).toEqual(expect.arrayContaining(['calls MutableStateFlow', 'calls loading']));
  });
});
