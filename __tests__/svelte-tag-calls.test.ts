/**
 * A call inside the braces of a Svelte tag (`{@html `…${render(x)}…`}`,
 * `{#if ok({ id: pick(x) })}`) is the component's call, unless the tag or a
 * block around it declares the name.
 */
import { describe, it, expect } from 'vitest';
import { extractFromSource } from '../src/extraction';

const calls = (...markup: string[]) =>
  extractFromSource('src/lib/Card.svelte', markup.join('\n') + '\n')
    .unresolvedReferences.filter((r) => r.referenceKind === 'calls')
    .map((r) => `${r.referenceName}@${r.line}`);

describe('calls inside a Svelte tag', () => {
  it('are read from what a template literal interpolates', () => {
    expect(calls('{@html `<b>${render(card)}</b>${footer(card)}`}', '<p>{after()}</p>')).toEqual(['render@1', 'footer@1', 'after@2']);
  });

  it('are read from an object the tag passes', () => {
    expect(calls('{#if visible({ id: pick(card) })}', '{@const row = { label: title(card) }}', '{/if}')).toEqual(['pick@1', 'title@2']);
  });

  it('are left out when a block declares the name', () => {
    expect(calls('{#each rows as render}', '{@html `${render(1)}${other(1)}`}', '{/each}', '{@html `${render(2)}`}')).toEqual(['other@2', 'render@4']);
  });

  it('do not open a block for a tag written inside a string', () => {
    expect(calls("{@html '{#each rows as render}'}", '<p>{render(1)}</p>')).toEqual(['render@2']);
  });
});
