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

/** Whether `status` may stop and ask: never when a script reads its output or its exit code. */
export function canAskInTerminal(options: { json?: boolean; strict?: boolean }, io: { stdin?: boolean; stdout?: boolean } = { stdin: process.stdin.isTTY, stdout: process.stdout.isTTY }): boolean {
  return !options.json && !options.strict && io.stdin === true && io.stdout === true;
}

/** Print the reasons, and ask once for all of them. True when the user wants the rebuild. */
export async function offerReindex(
  reasons: readonly ReindexReason[],
  fileCount: number,
  out: { warn(line: string): void; info(line: string): void; gap(): void },
  /** Asks a yes/no question, false on cancel; null when nobody can answer. */
  confirm: ((message: string) => Promise<boolean>) | null,
): Promise<boolean> {
  if (reasons.length === 0) return false;
  if (confirm) {
    for (const { warning } of reasons) out.warn(warning);
    if (await confirm(`Rebuild the index now? Re-reads ${fileCount === 1 ? '1 file' : `all ${fileCount.toLocaleString('en-US')} files`}.`)) return true;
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
