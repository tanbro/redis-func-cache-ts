# redis-func-cache-ts

> A TypeScript library providing decorators to cache function results in Redis / Valkey —
> the TypeScript port of [redis_func_cache](https://github.com/tanbro/redis_func_cache).

## Status

🚧 Work in progress. The async path is implemented: all eviction policies, single /
multiple / cluster keyings, key-level and field-level TTL, purge and vacuum, plus a
node-redis adapter. Sync APIs, handlers, optional serializers, extra client adapters and
class method decorators remain out of the first release; see `docs/port-design.md` for the
agreed scope and design decisions.

The package ships **TypeScript source directly**: `exports` points at `src/index.ts`, so
Bun and Node.js ≥ 22.18 (native type stripping) consume it with no build step, and
bundler-based projects (Vite/esbuild/tsup) transpile it themselves. Only standard `node:*`
and Web APIs are used, so the same package runs on both runtimes.

## Usage

```ts
import { createClient } from "redis";
import { FuncCache } from "redis-func-cache";
import { createNodeRedisAdapter } from "redis-func-cache/adapters/node-redis";

const client = createClient({ url: "redis://localhost:6379" });
await client.connect();

const cache = new FuncCache({
  adapter: createNodeRedisAdapter(client),
  prefix: "func-cache:",
});

const getProduct = cache.wrap(
  "catalog:get-product:v1",
  async (id: string) => loadProduct(id),
  { ttl: 60 },
);

const product = await getProduct("p-1");
```

- Every wrapped function takes an explicit, stable cache name as its identity; rename it
  (for example `...:v2`) when cached results become incompatible.
- `wrap` accepts sync and Promise-returning functions and returns `Promise<Awaited<R>>`;
  a thrown error or rejected Promise skips the cache write.
- Wrapper options: `serializer`, `excludes`, `ttl` (hash-field TTL), `updateTtl`,
  `writeOnly`. Other keys are passed through as JSON-encoded policy options (`cost` for
  GDSF, `reject_p` for LRU-TR) without validation by the wrapper.
- `excludes` takes path arrays rooted at the arguments array: `[[1]]` excludes the second
  argument, `[[0, "session"]]` excludes the `session` property of the first argument,
  `[[0, "opts", "token"]]` is nested. The wrapped function still receives the original
  arguments unchanged.
- Policies compose as `new Policy(keying, hasher, scripts)`; presets such as `lruTPolicy`
  (the default) are shared, stateless instances. Cache-level `purge()`, `vacuum()` and
  `getSize()` cover all key pairs under the cache's prefix.
- The adapter assumes the client is already connected; it does not open connections.

## Default JSON encoding limits

Arguments are encoded with `JSON.stringify` (after `excludes`) and results with the default
`jsonSerializer`. This is deliberately simple and comes with observable limits:

- Array items that are `undefined`, `NaN`, or `±Infinity` serialize as `null` and collide
  with an explicit `null`; `-0` and `0` encode identically.
- Object properties whose value is `undefined`, a function, or a Symbol are dropped.
- `bigint` values and circular references throw `TypeError`.
- Object properties follow insertion order, but integer-like keys sort first; objects with
  `toJSON` and `Date` are encoded through `toJSON`.
- A top-level `undefined`, function, or Symbol result cannot be stored (serializing throws);
  `NaN`/`±Infinity` results become `null`; `Date` becomes an ISO string; binary data and
  other special types need a custom serializer.

A custom serializer has the shape
`{ serialize(value: unknown): string | Uint8Array; deserialize(data: Uint8Array): unknown }`.
Cache misses are detected from the raw Redis nil reply before `deserialize` is called, so
results do not need a reserved sentinel value. Serialization and deserialization errors
propagate to the caller.

## Tooling

Development and tests run on Node.js: Vitest for tests, the native TypeScript 7 `tsc` for type
checking, and Prettier for formatting. Bun is a supported runtime and gets a smoke run in CI.

```bash
npm install          # install dependencies from package-lock.json
npm run typecheck    # type check with tsc
npm run fmt          # format with Prettier
npm test             # run tests (integration tests start redis:alpine via docker)
```

`package-lock.json` is committed to pin the dev/test environment. `bun.lock` is not tracked: Bun
is a supported runtime and uses the npm-installed `node_modules`, avoiding a second drifting
lockfile. Library consumers resolve their own dependency tree from `package.json`.

## License

[BSD-3-Clause](LICENSE), same as the upstream Python project.
