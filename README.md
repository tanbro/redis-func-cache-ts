# redis-func-cache-ts

> A TypeScript library providing decorators to cache function results in Redis / Valkey —
> the TypeScript port of [redis_func_cache](https://github.com/tanbro/redis_func_cache).

## Status

🚧 Work in progress. The async path is implemented: all eviction policies, single /
multiple / cluster keyings, key-level and field-level TTL, purge and vacuum, class method
decorators, plus a node-redis adapter. Sync APIs, handlers, optional serializers and extra
client adapters remain out of the first release; see `docs/port-design.md` for the agreed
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
- `FuncCache` takes exactly one of `client` or `factory`. `client` is a node-redis client,
  cluster client, or `createClientPool()` pool; the library manages the adapter internally. The
  optional peer range is `redis >=4.7.1 <7` (4.x, 5.x and 6.x; `createClientPool()` requires 5+).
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

Instead of a custom object, `serializer` accepts a name in the places that take one —
`FuncCache.create({ serializer })` and `wrap(..., { serializer })`. Custom serializers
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
fail immediately (`create` before connecting, `wrap` synchronously); a known name whose package
is missing fails with an install hint when the serializer is resolved.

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
