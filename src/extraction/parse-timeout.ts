/**
 * How long a parse of a project file may run (#3274).
 *
 * tree-sitter's error recovery can loop without reading on: a half-typed JSX
 * attribute (`<a {{b:>c:d(e f)` in a .tsx file) never finishes parsing. Nothing
 * outside a native parse can stop it. A parse worker's `terminate()` leaves the
 * thread spinning, which keeps the process from exiting, and a sync parses on
 * the process's own thread. So the kernel gets the file's budget, cancels the
 * parse when it runs past it, and the file is recorded as one that timed out.
 */
import type { ExtractionResult, Language } from '../types';
import { resolveParseBudgetMs, resolveParseTimeoutMs } from './parse-pool';

/** The budget of a source this long: the parse pool's own per-file budget. */
export function indexParseBudgetMs(contentLength: number): number {
  return resolveParseBudgetMs(resolveParseTimeoutMs(process.env.CODEGRAPH_PARSE_TIMEOUT_MS), contentLength);
}

/**
 * The last source whose parse ran past its budget, and the grammar that read
 * it. The extractor's retry and every framework reader that parses the same
 * file answer from here, instead of each spending the budget again.
 */
let lastTimeout: { source: string; language: Language; budgetMs: number } | null = null;

export function noteParseTimeout(source: string, language: Language, budgetMs: number): void {
  lastTimeout = { source, language, budgetMs };
}

/** The budget `source` already ran past as `language`, or null. */
export function timedOutBudgetMs(source: string, language: Language): number | null {
  return lastTimeout?.language === language && lastTimeout.source === source ? lastTimeout.budgetMs : null;
}

/** The message such a parse records, as the parse pool words its own timeout. */
export function parseTimeoutMessage(budgetMs: number): string {
  return `Parse timed out after ${budgetMs}ms`;
}

/** What indexing stores for such a file: no symbols, one error. */
export function parseTimeoutResult(filePath: string, budgetMs: number): ExtractionResult {
  return {
    nodes: [],
    edges: [],
    unresolvedReferences: [],
    errors: [{ message: parseTimeoutMessage(budgetMs), filePath, severity: 'error', code: 'parse_error' }],
    durationMs: budgetMs,
  };
}
