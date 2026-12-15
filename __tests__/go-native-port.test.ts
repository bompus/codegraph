import { describe, expect, it } from 'vitest';
import { requireKernel } from '../src/extraction/kernel/loader';

describe('native Go source scope', () => {
  it('returns the in-scope declaration and excludes names inside a func result type', () => {
    const Scope = requireKernel().GoSourceScope!;
    const native = new Scope(
      'package main\n'
        + 'func use(x *other.Client) func(hidden T) {\n'
        + ' switch n {\n'
        + ' case 1: x := v; x.Send()\n'
        + ' case 2: x.Send()\n'
        + ' }\n'
        + ' x.Send()\n'
        + '}\n'
        + 'func future() { later(); later := target; _ = later }\n',
    );
    expect(native.declarationAt('x', 5, 9)).toMatchObject({ line: 2, declaredType: '*other.Client' });
    expect(native.declarationAt('x', 4, 17)).toMatchObject({ line: 4 });
    expect(native.declarationAt('x', 4, 17)?.declaredType).toBeUndefined();
    expect(native.declarationAt('later', 9, 16)).toBeNull();
    expect(native.declarationAt('hidden', 7, 1)).toBeNull();
  });
});
