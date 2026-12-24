/**
 * `codegraph status`'s offer to rebuild an out-of-date index: one built by an
 * older engine, or before the project's frameworks changed. Nothing rebuilds
 * without a yes, and a run nobody can answer only prints the hints.
 */

/** Why a full index is recommended, and the hint that says how to run one. */
export interface ReindexReason {
  warning: string;
  hint: string;
}

/** How long the question waits. Some agents run commands in a terminal of their own and never answer. */
export const ANSWER_LIMIT_MS = 30_000;

/** Whether `status` may stop and ask: never when a script reads its output or its exit code, in CI or on a `dumb` terminal. */
export function canAskInTerminal(
  options: { json?: boolean; strict?: boolean },
  io: { stdin?: boolean; stdout?: boolean } = { stdin: process.stdin.isTTY, stdout: process.stdout.isTTY },
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return !options.json && !options.strict && io.stdin === true && io.stdout === true && !env.CI && env.TERM !== 'dumb';
}

/** Print the reasons, and ask once for all of them. True when the user wants the rebuild. */
export async function offerReindex(
  reasons: readonly ReindexReason[],
  fileCount: number,
  out: { warn(line: string): void; info(line: string): void; gap(): void },
  /** Asks a yes/no question, false on cancel, and closes it when `signal` aborts; null when nobody can answer. */
  confirm: ((message: string, signal: AbortSignal) => Promise<boolean>) | null,
  limitMs = ANSWER_LIMIT_MS,
): Promise<boolean> {
  if (reasons.length === 0) return false;
  if (confirm) {
    for (const { warning } of reasons) out.warn(warning);
    const files = fileCount === 1 ? '1 file' : `all ${fileCount.toLocaleString('en-US')} files`;
    const limit = new AbortController();
    const timer = setTimeout(() => limit.abort(), limitMs);
    const answer = await Promise.race([
      confirm(`Rebuild the index now? Re-reads ${files}. No answer in ${Math.ceil(limitMs / 1000)} seconds means no.`, limit.signal),
      new Promise<false>((resolve) => limit.signal.addEventListener('abort', () => resolve(false), { once: true })),
    ]);
    clearTimeout(timer);
    if (answer && !limit.signal.aborted) return true;
    for (const { hint } of reasons) out.info(hint);
    out.gap();
    return false;
  }
  for (const { warning, hint } of reasons) {
    out.warn(warning);
    out.info(hint);
    out.gap();
  }
  return false;
}
