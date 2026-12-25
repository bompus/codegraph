# The compiled program against plain Bun, 2026-12-25

`npm run build:aot` compiles `dist/` ahead of time with Bun 1.5.0. Both sides run the same `dist/` and the same native kernel. Linux x64, 24 threads, memory at 5800 MT/s, Hyperfine 2.0.0 under the host benchmark lock, no heat slowdowns. Background server off, as each command runs alone.

Excalidraw, medians (20 runs per command, 5 per index and sync). "Bun again" repeats the first arm, so its gap to Bun is the noise.

| Command | Bun 1.5.0 | Bun again | Compiled | Change |
|---|---|---|---|---|
| `codegraph --version` | 19.1 ms | 19.0 ms | 4.2 ms | 78% faster |
| `codegraph status` | 86.0 ms | 86.4 ms | 57.7 ms | 33% faster |
| `codegraph explore` with two names | 128.5 ms | 127.2 ms | 87.8 ms | 32% faster |
| One-file `codegraph sync` | 1,026 ms, 375 MiB | 1,037 ms, 372 MiB | 903 ms, 290 MiB | 12% faster, 23% less memory |
| Full index | 2,453 ms, 1,783 MiB | 2,502 ms, 1,754 MiB | 2,245 ms, 1,458 MiB | 8% faster, 18% less memory |

A TypeScript project of 34,000 files, full index, two runs each: 55.1 s and 13,261 MiB on Bun, 54.4 s and 12,416 MiB compiled. The time shows no clear change; CPU time falls from 296 s to 270 s.

The MCP server without a background server, three runs, measured on a build tied to the build folder's paths: start to first answer 300 ms on Bun and 211 ms compiled; memory after 33 answers 274 MB and 162 MB; idle memory 417 MB and 358 MB.

Both sides write the same links on Excalidraw (equal hash after a full index, after a one-file sync, and after undoing it), and give the same `explore`, `callers` and prompt-hook answers.
