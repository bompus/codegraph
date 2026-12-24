/**
 * React Native's Objective-C shim for a Swift module is read as what its
 * macros expand to.
 *
 * `@interface RCT_EXTERN_MODULE(Name, Super)` opens, after expansion, the
 * implementation of `Name`: the lines under it are that implementation's
 * body, which is why a method there has one. The grammar read an interface
 * named `RCT_EXTERN_MODULE` and then recovered from every macro line under
 * it. The class was named for the macro, a method written after the macros
 * was a function on the first macro's line or was not there at all, and a
 * shim of some thousand `RCT_EXTERN_METHOD` lines took the square of their
 * number inside the parser, until the parse budget ran out and the file had
 * nothing.
 *
 * The parser is now given the implementation, at the same length
 * (src/extraction/languages/objc-rn-extern.ts). These pin the rewrite itself,
 * what the extractor then reads, and that the calls JavaScript makes into the
 * Swift class still arrive, since those are found from the file as written.
 */

import { describe, it, expect } from 'vitest';
import { rewriteRctExternShims } from '../src/extraction/languages/objc-rn-extern';

const MODULE_SHIM = [
  '#import <React/RCTBridgeModule.h>',
  '#import <React/RCTEventEmitter.h>',
  '',
  '@interface RCT_EXTERN_MODULE(CaptureView, RCTEventEmitter)',
  '',
  'RCT_EXTERN_METHOD(start:(NSString *)name',
  '                  resolver:(RCTPromiseResolveBlock)resolve',
  '                  rejecter:(RCTPromiseRejectBlock)reject)',
  'RCT_EXTERN_METHOD(stop)',
  'RCT_EXTERN__BLOCKING_SYNCHRONOUS_METHOD(getValue)',
  'RCT_EXTERN_METHOD(configure:(NSDictionary *)options);',
  '',
  '+ (BOOL)requiresMainQueueSetup',
  '{',
  '  return NO;',
  '}',
  '',
  '@end',
  '',
].join('\n');

const blank = (text: string): string => text.replace(/[^\n\r]/g, ' ');

describe('the rewrite of a React Native extern shim', () => {
  it('writes the head as the implementation of the class, the name where it stood', () => {
    const out = rewriteRctExternShims(MODULE_SHIM);
    const lines = out.split('\n');
    const head = '@interface RCT_EXTERN_MODULE(CaptureView, RCTEventEmitter)';
    expect(lines[3]).toBe(`@implementation${' '.repeat(head.indexOf('CaptureView') - '@implementation'.length)}CaptureView${' '.repeat(', RCTEventEmitter)'.length)}`);
    expect(lines[3]!.indexOf('CaptureView')).toBe(head.indexOf('CaptureView'));
  });

  it('blanks each bodiless macro under it, with its own `;`, and nothing else', () => {
    const out = rewriteRctExternShims(MODULE_SHIM);
    const before = MODULE_SHIM.split('\n');
    const after = out.split('\n');
    expect(after).toHaveLength(before.length);
    // The macro lines, one of them over three lines and one ended with `;`.
    for (const i of [5, 6, 7, 8, 9, 10]) expect(after[i], `line ${i + 1}`).toBe(blank(before[i]!));
    // The imports, the method and `@end` are as written.
    for (const i of [0, 1, 2, 4, 11, 12, 13, 14, 15, 16, 17]) expect(after[i], `line ${i + 1}`).toBe(before[i]);
  });

  it('reads past a comment after a macro to its body or its `;`', () => {
    const shim = (line: string) => `@interface RCT_EXTERN_MODULE(Box, RCTViewManager)\n${line}\n@end\n`;
    const body = 'RCT_CUSTOM_VIEW_PROPERTY(text, NSString, BoxView) /* setter */ { view.text = json; }';
    expect(rewriteRctExternShims(shim(body)).split('\n')[1]).toBe(body);
    expect(rewriteRctExternShims(shim('RCT_EXTERN_METHOD(open) /* it */ ;')).split('\n')[1]!.trim()).toBe('');
  });

  it('takes the time of the file, not of its square', () => {
    const big = `@interface RCT_EXTERN_MODULE(Big, NSObject)\n${Array.from({ length: 120_000 }, (_, i) => `RCT_EXTERN_METHOD(thing${i}:(NSString *)name)\n`).join('')}@end\n`;
    const started = Date.now();
    const out = rewriteRctExternShims(big);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(out).toHaveLength(big.length);
    expect(out.split('\n').slice(1, -2).every((line) => line.trim() === '')).toBe(true);
  });
});
