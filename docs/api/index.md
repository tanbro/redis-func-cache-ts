# API overview

See the [API reference](./reference/) for exported signatures, types, and JSDoc.

Import `FuncCache` from `redis-func-cache`.

```ts
const cache = await FuncCache.create({ client });
const getProduct = cache.wrap("catalog:get-product:v1", loadProduct, { ttl: 60 });
```

| Entry point                       | Purpose                                                                      |
| --------------------------------- | ---------------------------------------------------------------------------- |
| `await FuncCache.create(options)` | Create a cache with a client or client factory.                              |
| `cache.wrap(name, fn, options?)`  | Wrap a synchronous or async function. Calls to the wrapper return a promise. |
| `cache.decorate(name, options?)`  | Decorate an async class method with standard ECMAScript decorator syntax.    |

## Configuration

| Option                  | On `create()`                                                                   | On `wrap()` and `decorate()`                                 |
| ----------------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| `client`, `factory`     | Supply exactly one.                                                             |                                                              |
| `family`                | Select the client adapter. Defaults to detection.                               |                                                              |
| `prefix`                | Cache namespace. Defaults to `func-cache:`.                                     |                                                              |
| `maxsize`               | Maximum entries per cache index. Defaults to `1024`.                            |                                                              |
| `ttl`                   | Key-pair TTL in seconds. Defaults to `3600`.                                    | Per-result TTL in seconds.                                   |
| `updateTtl`             | Refresh the key-pair TTL on a hit. Defaults to `true`.                          | Override the cache default.                                  |
| `policy`                | Defaults to `lruTPolicy`.                                                       |                                                              |
| `serializer`            | Serializer name or object. Defaults to JSON.                                    | Override the cache default.                                  |
| `handler`               | Optional lifecycle handler.                                                     | Override the cache handler.                                  |
| `ignoreBackendErrors`   | Cache read and write errors propagate by default. Set to `true` to ignore them. |                                                              |
| `excludes`              |                                                                                 | Argument paths excluded from hashing.                        |
| `writeOnly`             |                                                                                 | Skip lookup, run the function and write the result.          |
| Policy-specific options |                                                                                 | Passed through to the policy, such as `cost` and `reject_p`. |

See [`FuncCacheOptions` and `WrapOptions`][cache-source] for declarations.

## Maintenance and diagnostics

| Method                  | Purpose                                                                                      |
| ----------------------- | -------------------------------------------------------------------------------------------- |
| `purge(batchSize?)`     | Delete cache key pairs under the prefix. Returns the number of Redis keys removed.           |
| `vacuum(batchSize?)`    | Remove index members whose result fields are missing. Returns the number of members removed. |
| `getSize()`             | Count entries in indexes under the prefix.                                                   |
| `statsContext(fn)`      | Run a callback and collect hit, miss and execution statistics. Returns `{ result, stats }`.  |
| `modeContext(mode, fn)` | Apply a cache mode within a callback.                                                        |

## Policies

See the [policy selection table](/guide/expiration-and-eviction#choose-a-policy) and [preset declarations][policy-source]. For example, the LRU-T family exports `lruTPolicy`, `lruTMultiplePolicy`, `lruTClusterPolicy` and `lruTClusterMultiplePolicy`. Multiple layouts add a policy-specific segment to the key namespace. Cluster variants use hash tags to keep each key pair in one slot.

## Serializers

Select `json`, `superjson`, `msgpack` or `cbor` by name, or supply your own `Serializer` with `defineSerializer()`. Install the optional package for your chosen format:

| Format      | Optional package   |
| ----------- | ------------------ |
| JSON        | Built in           |
| SuperJSON   | `superjson`        |
| MessagePack | `@msgpack/msgpack` |
| CBOR        | `cbor-x`           |

See the [serializer declarations][serializer-source] and [client compatibility](/guide/choose-a-redis-client#choose-a-serialization-format).

## Extension interfaces

- [`Handler` and `HandlerContext`][handler-source] provide lifecycle hooks.
- [`Policy`][policy-source] composes [`Keying`][keying-source], [`Hasher`][hashing-source] and [`Scripts`][scripts-source].

[cache-source]: https://github.com/tanbro/redis-func-cache-ts/blob/HEAD/src/cache.ts
[policy-source]: https://github.com/tanbro/redis-func-cache-ts/blob/HEAD/src/policies/index.ts
[serializer-source]: https://github.com/tanbro/redis-func-cache-ts/blob/HEAD/src/serializers.ts
[handler-source]: https://github.com/tanbro/redis-func-cache-ts/blob/HEAD/src/handler.ts
[keying-source]: https://github.com/tanbro/redis-func-cache-ts/blob/HEAD/src/keying.ts
[hashing-source]: https://github.com/tanbro/redis-func-cache-ts/blob/HEAD/src/hashing.ts
[scripts-source]: https://github.com/tanbro/redis-func-cache-ts/blob/HEAD/src/scripts.ts
