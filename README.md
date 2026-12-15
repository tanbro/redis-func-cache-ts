# redis-func-cache-ts

> A TypeScript library providing decorators to cache function results in Redis / Valkey —
> the TypeScript port of [redis_func_cache](https://github.com/tanbro/redis_func_cache).

## Status

🚧 Work in progress. Source layout mirrors the Python package one-to-one under `src/`
(`cache`, `policies`, `keying`, `hashing`, `scripts`, `serializers`, `handler`,
`fingerprint`, `adapters`, `lua/`, `exceptions`, `constants`) — each stub documents the
invariants it must keep. See [AGENTS.md](AGENTS.md) for porting rules and the reference
implementation at `D:\Develop\redis_func_cache` (or the upstream GitHub repo).

The package ships **TypeScript source directly**: `exports` points at `src/index.ts`, so
Bun and Node.js ≥ 22.18 (native type stripping) consume it with no build step, and
bundler-based projects (Vite/esbuild/tsup) transpile it themselves. Only standard `node:*`
and Web APIs are used, so the same package runs on both runtimes.

## Planned features (parity with the Python library)

- Decorator syntax caching any function's result in a **distributed** Redis/Valkey backend —
  shared across processes and hosts, surviving restarts and deploys.
- Pluggable eviction policies: LRU, LFU, FIFO, MRU, RR, GDSF, Hyperbolic, … composed from
  keying / hasher / Lua-script components.
- Atomic cache operations: every get/put/vacuum is a single Lua script.
- Sync and async functions, sync and async I/O.
- Multiple serialization formats; client-library-agnostic core with adapters per client.

## Tooling

This project uses [Bun](https://bun.com) as its runtime and toolchain (created with `bun init`,
bun v1.4.5).

```bash
bun install        # install dependencies (no lockfile is committed — this is a library)
bun check          # type check
bun fmt            # format the code
bun test           # run tests
```

`bun.lock` is intentionally not tracked in git: as a library, its lockfile only pins the
dev/test environment; consumers resolve their own dependency tree. CI runs against freshly
resolved versions to verify compatibility.

## License

[BSD-3-Clause](LICENSE), same as the upstream Python project.
