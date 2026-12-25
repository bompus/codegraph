/**
 * The program `scripts/build-aot.mjs` compiles: one file that holds the CLI,
 * its workers, `schema.sql` and `package.json`. `__dirname` keeps the path it
 * had when the program was built, and reads and workers under that path come
 * from the program, so most code needs no change. Two things differ. The
 * install on disk (the native kernel, a replaced `package.json`) is found from
 * the program's own location. And `process.execPath` is the program itself,
 * which takes no script and no runtime flags.
 */
import * as path from 'path';

/** Set by the build: a hash of the compiled modules. Absent in a normal build. */
declare const CODEGRAPH_COMPILED_FINGERPRINT: string | undefined;

export const compiledFingerprint: string | null =
  typeof CODEGRAPH_COMPILED_FINGERPRINT === 'undefined' ? null : CODEGRAPH_COMPILED_FINGERPRINT;

export const isCompiled = compiledFingerprint !== null;

/** Where the build writes the program, relative to the checkout or deployment. */
export const COMPILED_PROGRAM = `dist/compiled/codegraph${process.platform === 'win32' ? '.exe' : ''}`;

/** The checkout, package or bundle folder this process runs from: it holds `package.json` and `dist/`. */
export const installRoot = isCompiled
  ? path.resolve(path.dirname(process.execPath), '..', '..')
  : path.resolve(__dirname, '..');

/** The arguments before the command when `process.execPath` starts this CLI again. */
export function cliArguments(script: string, compiled = isCompiled): string[] {
  return compiled ? [] : [...process.execArgv, script];
}
