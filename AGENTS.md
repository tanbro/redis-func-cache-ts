# AGENTS.md

`redis-func-cache-ts`: a TypeScript port of the Python library
[`redis_func_cache`](https://github.com/tanbro/redis_func_cache) — decorators that cache function
results in Redis/Valkey, with pluggable eviction policies, sync/async functions, and atomic Lua
get/put scripts. Runtime and toolchain is **Bun** (no Node-specific APIs unless unavoidable).

**Reference implementation (read before porting anything): `D:\Develop\redis_func_cache`** — the
origin Python project, with full architecture docs in its `AGENTS.md`, `CLAUDE.md`, and `docs/`.
Port design decisions must stay consistent with it; when behavior is unclear, mirror the Python
source in `src/redis_func_cache/` (modules: `adapters`, `cache.py`, `policies`, `keying`,
`hashing`, `scripts.py`, `serializers.py`, `handler.py`, `lua/`, `fingerprint.py`).
A DeepSeek design discussion was shared (`chat.deepseek.com/share/wr0cv2toh17vktvdsg`) but is
not machine-readable; ask the user if a decision seems to depend on it.

## Current state

Scaffold complete. Entry: `src/index.ts` (package `exports` points at it — **the library
ships TS source directly**, no build step; consumers are Bun, Node ≥ 22.18 native type
stripping, and bundlers). Source modules mirror the Python package one-to-one: `cache.ts`,
`policies/`, `keying.ts`, `hashing.ts`, `scripts.ts`, `serializers.ts`, `handler.ts`,
`fingerprint.ts`, `adapters/`, `lua/` (README documents the data layout), `exceptions.ts`,
`constants.ts`. Each stub file's doc comment carries the invariants for that module — keep
them when filling in code. Tests live in `tests/` (`bun test`); integration tests will need
real Redis/Valkey via testcontainers (Python reference: `tests/_containers.py` — standalone

- 3-node cluster per client family).

CI (`.github/workflows/ci.yml`): a Bun job (latest) runs check/fmt/test; a Node matrix
(22 + latest) proves the TS source imports via native type stripping. Compatibility is
proven by fresh dependency resolution + runtime matrix, never a lockfile.

## Commands

```bash
bun install        # install deps (no bun.lock in git — never use --frozen-lockfile);
                   # also installs git hooks via the "prepare" script (lefthook)
bun check          # typecheck (script "typecheck") — run before declaring anything done
bun fmt            # format (Bun's built-in formatter)
bun test           # run tests
```

Git gates ([lefthook.yml](lefthook.yml)): pre-commit = `bun fmt` on staged files +
`bun check`; pre-push = full `bun test`. Keep pre-commit fast — do not add tests there.

`bun run prepublishOnly` = check + test + publint + `attw --profile esm-only`. The esm-only
profile is deliberate: the package is ESM-only TS source (`engines` requires Node ≥ 22.18
native type stripping), so CJS `require()` resolving to ESM is a known, accepted limitation —
do not "fix" it by adding a CJS build. Repo URL fields assume `github.com/tanbro/redis-func-cache-ts`;
correct them if the remote differs. Upstream license is BSD-3-Clause (NOT MIT).

Releases: bump version → `git tag vX.Y.Z` → push. `.github/workflows/release.yml` publishes
via npm trusted publishing (OIDC, no token). The trusted publisher is **stage-only** (npm's
recommended security default), so the workflow uses `npm stage publish`, NOT `npm publish`
(which 403s with "OIDC permission denied"). Releases then sit in npm's review queue
(`npm stage list` to check) before going public. Prerelease versions get dist-tag `alpha`,
never `latest`.

## Porting rules carried over from the Python project

These are hard invariants in the reference implementation — keep them when porting:

- **Composition**: a cache = `Policy(keying, hasher, scripts)`. Declaration lives in Scripts,
  actions in Policy; the cache layer only talks to the Policy via `locate` (single
  identity-assembly point), get/put, and maintenance ops. Hasher and Scripts are pure — no Redis IO.
- **Data layout**: each cached function owns a key pair — `:0` = index (ZSET/SET) with eviction
  scores, `:1` = HASH of `hash_value → serialized result`. Get/put/vacuum are single atomic Lua
  scripts (see `lua/` in the Python repo).
- **Decorator API**: the decorator accepts only `serializer`, `excludes`, `ttl`, `update_ttl`,
  `write_only`; extra kwargs are JSON-encoded reserved options read only by the policy that names
  them. Never add eager validation of that set.
- **Stateless policies**: `prefix`/`name` are explicit per-call parameters; presets are shareable
  singletons. Never reintroduce binding/copying of policies.
- **Excludes**: anchor both exclude filters on bound signatures; never index arguments by
  enumeration order and never exclude catch-all parameters (`...rest`) as a whole — either causes
  silent wrong-result cache hits. In TS this maps to being careful with rest-parameter-based
  fingerprinting.
- Sync cache requires a sync client, async requires an async client; wrong-type arguments →
  `TypeError`, state problems → `Error`/`RuntimeError` equivalent.

## Conventions

- ESM (`"type": "module"`), TypeScript strict via `tsconfig.json`.
- Dependency floor = oldest verified version; keep the runtime client-library-agnostic (core must
  not depend on a specific Redis client; adapt per client behind the adapter layer, as the Python
  `adapters/` package does).
- **This repo is a library: `bun.lock` is git-ignored on purpose.** CI must run without
  `--frozen-lockfile` so tests validate freshly resolved dependency versions; compatibility is
  guaranteed by version ranges + CI, never by a lockfile.
