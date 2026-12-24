/**
 * An `@implementation` the Objective-C grammar gives up on (#3505): C++ in one
 * method's body can leave the block, or the whole `.mm` file, an ERROR node
 * with its method definitions as children. They are still the class's.
 */
import { describe, it, expect } from 'vitest';
import { extractFromSource } from '../src/extraction';

const BROKEN = `#import <Foundation/Foundation.h>

@interface Holder : NSObject
- (int)count;
@end

@implementation Holder

- (int)count {
  return [self bonus] + 1;
}

- (void)finalize:(int)mask
{
  if (mask & 1) {
    const auto &props = static_cast<const app::Props &>(*_props);
    for (const auto &item : props.items) {
      [self use:item.name];
    }
  }
}

- (int)bonus {
  return 2;
}

@end
`;

const symbols = (file: string, source: string) =>
  extractFromSource(file, source).nodes.filter((n) => n.kind !== 'file').map((n) => `${n.kind} ${n.qualifiedName} ${n.startLine}-${n.endLine}`);

describe('an @implementation the parser gives up on', () => {
  it('still gives its methods to the class in an Objective-C++ file', () => {
    expect(symbols('Holder.mm', BROKEN)).toContain('method Holder::count 9-11');
    expect(symbols('Holder.mm', BROKEN)).not.toContain('function count 9-11');
  });

  it('gives the class its methods inside an #if, and its static functions', () => {
    const source = BROKEN.replace('- (void)finalize:', `static int helper(int a)
{
  return a;
}

#if DEBUG
- (int)debugCount {
  return 1;
}
#else
- (int)releaseCount {
  return 2;
}
#endif

- (void)finalize:`);
    const found = symbols('Holder.mm', source).map((line) => line.replace(/ \d+-\d+$/, ''));
    expect(found).toEqual(expect.arrayContaining(['method Holder::count', 'function Holder::helper', 'method Holder::debugCount', 'method Holder::releaseCount']));
    expect(found.filter((line) => /Count$|helper$/.test(line) && !line.includes('Holder::'))).toEqual([]);
  });

  it('ends the class at its @end, also when recovery swallowed that', () => {
    const source = `@implementation Holder {
- (void)finalize:(Mask)mask
{
@end
static BOOL near(CGFloat a, CGFloat b)
{
}
`;
    expect(symbols('Holder.mm', source)).toContain('function near 5-7');
  });

  it('leaves a .m file as it was read', () => {
    expect(symbols('Holder.m', BROKEN)).toContain('function count 9-11');
  });
});
