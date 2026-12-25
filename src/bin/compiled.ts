/**
 * Entry point of the compiled program (scripts/build-aot.mjs). The program also
 * runs the watchdog child that a script build starts with `node -e`.
 */
import '../mcp/early-ppid';
import { WATCHDOG_CHILD_COMMAND, runWatchdogChild } from '../mcp/liveness-watchdog';

if (process.argv[2] === WATCHDOG_CHILD_COMMAND) runWatchdogChild();
else require('./codegraph');
