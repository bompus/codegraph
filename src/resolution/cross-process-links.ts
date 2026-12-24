/**
 * The synthesized links whose two sides run in different programs, or in
 * different windows of one: a client and the server it calls, a producer and
 * the worker that takes its job. A test on one side stands in for the other, so
 * `codegraph affected` stops at them (#3320).
 *
 * A pass that writes a new `synthesizedBy` is listed here or, when both sides
 * share a program, in `cross-process-links.test.ts`, which reads every pass and
 * fails on a name in neither. No imports: the read-only query path loads this.
 */
export const CROSS_PROCESS_LINKS = [
  'http-client', 'http-external', // tier-synthesizer.ts
  'queue-job', 'celery-dispatch', 'sidekiq-dispatch', 'laravel-job', // a producer and its worker
  'tauri-command', // a window and the Rust side
  'window-message', // postMessage between windows
] as const;

/**
 * Passes that also link within one program. Their link crosses when its
 * metadata has a `tier`, or for `tauri-event` when it is a `references`: a
 * window listening to an event type the Rust side declares.
 */
export const PARTLY_CROSS_PROCESS_LINKS = ['event-bus', 'tauri-event'] as const;

/** SQL that holds for an edge `e` between two programs. */
export const CROSS_PROCESS_EDGE_SQL = `(e.metadata IS NOT NULL AND (
  json_extract(e.metadata, '$.tier') IS NOT NULL
  OR IFNULL(json_extract(e.metadata, '$.synthesizedBy'), '') IN (${CROSS_PROCESS_LINKS.map((by) => `'${by}'`).join(', ')})
  OR (e.kind = 'references' AND IFNULL(json_extract(e.metadata, '$.synthesizedBy'), '') = 'tauri-event')))`;
