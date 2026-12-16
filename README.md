# redis-func-cache-ts

> A TypeScript library providing decorators to cache function results in Redis / Valkey —
> the TypeScript port of [redis_func_cache](https://github.com/tanbro/redis_func_cache).

## Status

🚧 Work in progress. The async path is implemented: all eviction policies, single /
multiple / cluster keyings, key-level and field-level TTL, purge and vacuum, class method
decorators, plus client adapters (node-redis, ioredis, valkey-glide and Bun's built-in Redis
client), handlers, named serializers, and cache modes with statistics. There will never be a sync
API (see `docs/adr-0001-no-sync-and-remaining-plan.md`); see `docs/port-design.md` for the agreed
scope and design decisions.

The package ships **TypeScript source directly**: `exports` points at `src/index.ts`, so
Bun and Node.js ≥ 22.18 (native type stripping) consume it with no build step, and
bundler-based projects (Vite/esbuild/tsup) transpile it themselves. Only standard `node:*`
and Web APIs are used, so the same package runs on both runtimes.

## Usage

### Decorator

The class method decorator is the primary entry point. It delegates to the same wrapper and
requires an explicit cache name; only async methods are supported.

```ts
import { createClient } from "redis";
import { FuncCache } from "redis-func-cache";

const client = createClient({ url: "redis://localhost:6379" });
client.on("error", console.error);

const cache = new FuncCache({ client });

class CatalogService {
  @cache.decorate("catalog:get-product:v1", { ttl: 60 })
  async getProduct(id: string) {
    return loadProduct(id);
  }
}

// In your async app startup, call `await client.connect()` before invoking
// cached methods.
```

Standard ECMAScript decorators need a TypeScript/bundler transform; Node's native type
stripping does not transform decorator syntax (TypeScript targeting ES2022 or lower emits the
transform). `cache.decorate` accepts class methods, instance or static.

### Wrapped function

Use `wrap` for standalone functions and arrow functions. With a connection pool, pass a
client factory instead of a single client; it is resolved on first use, so no module-level IO
is needed:

```ts
import { createClientPool } from "redis";
import { FuncCache } from "redis-func-cache";

const pool = createClientPool({ url: "redis://localhost:6379" }, { minimum: 2, maximum: 8 });
pool.on("error", console.error);

const pooledCache = new FuncCache({
  factory: async () => {
    if (!pool.isOpen) await pool.connect();
    return pool;
  },
  prefix: "func-cache:",
});

const cached = pooledCache.wrap(
  "catalog:get-product:v1",
  async (id: string) => loadProduct(id),
  { ttl: 60 },
);

// Later, inside an async request handler:
// const product = await cached("p-1");
```

The factory must return a client (or Promise of one); returning the pool object is fine because
it exposes the same command surface as a client.

- Every wrapped function and decorated method takes an explicit, stable cache name as its
  identity; rename it (for example `...:v2`) when cached results become incompatible.
- `FuncCache` takes exactly one of `client` or `factory`. `client` belongs to one of the
  supported families and is recognised automatically, or pinned with the `family` option:

  | `family`        | Client                                                        | Topology          | Optional peer range     |
  | --------------- | ------------------------------------------------------------- | ----------------- | ----------------------- |
  | `node-redis`    | `redis` client, cluster client or `createClientPool()` pool  | all               | `redis >=4.7.1 <7`      |
  | `ioredis`       | `ioredis` `Redis` or `Cluster`                                 | standalone, cluster | `ioredis >=5.0.0 <7`  |
  | `valkey-glide`  | `@valkey/valkey-glide` `GlideClient` or `GlideClusterClient`  | standalone, cluster | `@valkey/valkey-glide >=2.0.0 <3` |
  | `bun`           | Bun's built-in `RedisClient` (needs no package)               | standalone only   | —                      |

  The library manages the adapter internally. Bun's built-in client decodes every reply as text,
  so through it a binary serializer (`msgpack`, `cbor`) is refused on write with a `TypeError`
  rather than stored corrupted; `json` and `superjson` work.
  A `factory` returns such a client (sync or Promise) and is resolved once per wrapped call (read
  and write share it) and once per maintenance call; it should wrap a lightweight shared pool
  rather than pin a connection while the wrapped function runs.
- `wrap` accepts sync and Promise-returning functions and returns `Promise<Awaited<R>>`;
  `decorate` requires async methods and returns `Promise<R>`. A thrown error or rejected Promise
  skips the cache write.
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
- The library assumes the client is already connected; it does not open connections.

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

## Named serializers

You can select a named format in `FuncCache.create({ serializer })`,
`wrap(..., { serializer })`, or by assigning `cache.serializer = "superjson"`. Custom serializers
remain welcome everywhere a serializer is taken, either as an object with
`serialize`/`deserialize` methods or built from a function pair with `defineSerializer`.

- `json` — the built-in default, always available.
- `superjson` — JSON-compatible text that preserves `Date`, `Map`, `Set`, `BigInt`, `RegExp`,
  `NaN`/`±Infinity`. Requires the optional dependency `superjson`.
- `msgpack` — MessagePack bytes via `@msgpack/msgpack`; preserves `Date`. Requires the optional
  dependency `@msgpack/msgpack`.
- `cbor` — CBOR bytes via `cbor-x`; preserves `Date`, `Map`, `Set`, `BigInt`. Requires the
  optional dependency `cbor-x`.

Optional dependencies are declared as optional peer dependencies: nothing is pulled in unless
you install it yourself, and the named format works once its package is present. Unknown names
fail during creation or synchronously in `wrap` and on assignment. A known name whose package
is missing fails with an install hint when the serializer is resolved.

Assigning `"json"` or a custom serializer takes effect immediately. An optional format loads
on the next wrapped call that uses the cache default. Until it loads successfully, reading
`cache.serializer` returns the last resolved instance. Each call uses one serializer throughout,
and a wrapper with its own serializer keeps using that override.

Changing formats reuses the same cache keys. Purge entries written with the previous format
or use a fresh prefix when changing to an incompatible format.

## Cache modes and statistics

Scenario: an admin job must refresh a cached product without trusting the stale entry, a
consistency check must prove an entry *is* cached without ever computing it, and a request
handler wants to know how much the cache actually helped. Each is one scoped call on the cache;
the decorated function itself never changes.

```ts
import { CacheMissError } from "redis-func-cache";

// A wrapped function: on a miss it executes loadProduct and stores the result.
const getProduct = cache.wrap("catalog:get-product:v1", (id: string) => loadProduct(id), {
  ttl: 60,
});

// 1. Refresh: execute unconditionally, then store — no read of the possibly stale entry.
//    The callback runs under a mode with read=false; its awaited work inherits that mode,
//    and the caller's own mode is untouched once the promise settles.
await cache.writeOnly(() => getProduct("p-1"));

// 2. Consistency check: read only. A miss rejects with CacheMissError and never executes
//    the function — nothing is written either.
try {
  const product = await cache.readOnly(() => getProduct("p-1"));
} catch (e) {
  if (!(e instanceof CacheMissError)) throw e;
  // the entry is not cached
}

// 3. Measure: every wrapped call made inside the callback is counted on the returned Stats.
const { stats, result } = await cache.statsContext(() => getProduct("p-1"));
stats.hit; //   1 — served from cache
stats.exec; //  0 — the function did not run

// Bypass the cache entirely (executes, neither reads nor writes).
await cache.noCache(() => getProduct("p-1"));
```

The three convenience scopes only flip their own flags and keep the rest of the enclosing
mode: `writeOnly` → read off; `readOnly` → write off and execution off; `noCache` → read and
write off. For any other combination use an explicit `Mode`:

```ts
import { Mode, Stats } from "redis-func-cache";

// A maintenance job that may read but must never repopulate the cache.
const maintenance = cache.getMode(); // a copy — editing it changes nothing yet
maintenance.write = false;
await cache.modeContext(maintenance, () => getProduct("p-1"));

// Accumulate across several scopes by passing an existing Stats.
const stats = new Stats();
await cache.statsContext(stats, () => getProduct("p-1"));
await cache.statsContext(stats, () => getProduct("p-2"));
```

Counters: `count` (calls attempted), `read` / `write` (gets / puts that completed), `hit` /
`miss`, `exec` (function executions that returned), `err` (backend errors, swallowed or not).
Statistics only observe — no extra round trips.

Scopes are carried by `node:async_hooks` and follow the async chain of the callback, including
work it spawns that outlives it; scopes nest and the innermost wins. `readOnly` rejecting on a
miss differs from the current Python source (which executes the function) and matches the
Python documentation. For framework integrations where a callback does not fit,
`getMode()` / `setMode(mode)` / `resetMode(token)` exist, but `setMode` edits the current scope
in place — visible to everything sharing it, and outside every scope that is the whole cache
instance — so prefer the callback scopes when isolation matters.

## Tooling

Development and tests run on Node.js: Vitest for tests, the native TypeScript 7 `tsc` for type
checking, and Prettier for formatting. Bun is a supported runtime; CI runs the integration
suites under Bun as well.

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
