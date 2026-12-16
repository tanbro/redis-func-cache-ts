# Configure expiration and eviction

Use TTL to control how long cached data can be reused. Use `maxsize` and an eviction policy to limit entries in each cache index and choose which entries to discard at capacity.

```ts
const cache = await FuncCache.create({ client, ttl: 600, maxsize: 500 });
const getProduct = cache.wrap("catalog:get-product:v1", loadProduct, { ttl: 30 });
```

- Cache-level `ttl` applies to the Redis key pair. It is a positive number of seconds and defaults to 3600.
- Function-level `ttl` sets a lifetime in seconds for each stored result. It uses hash-field expiration, which requires Redis 7.4+ or Valkey 9.0+. Omit it or set it to zero to use key-level expiration alone.
- `updateTtl` controls refreshing the key-pair TTL on a hit and defaults to `true`. Override it per function. Use a positive function-level TTL for a fixed lifetime on each stored result.
- `vacuum()` removes index members whose result fields have expired. It covers the cache prefix.

## Choose a policy

| Preset                 | Choose it when                                                                    |
| ---------------------- | --------------------------------------------------------------------------------- |
| `lruTPolicy` (default) | Recent calls predict reuse and timestamp-based recency suffices.                  |
| `lruPolicy`            | Exact recency ordering matters.                                                   |
| `fifoPolicy`           | You want insertion order to determine eviction.                                   |
| `fifoTPolicy`          | You want timestamp-based insertion order.                                         |
| `lfuPolicy`            | Frequently accessed values stay useful over time.                                 |
| `hyperbolicPolicy`     | Popularity changes over time and old accesses should lose weight.                 |
| `gdsfPolicy`           | Serialized sizes or recomputation costs vary. Set `cost` per function.            |
| `lruTrPolicy`          | One-off scans displace reusable results. Set `reject_p` to tune random admission. |
| `mruPolicy`            | Your cyclic workload benefits from evicting the most recently used entry.         |
| `rrPolicy`             | You want random replacement.                                                      |

Presets are shared instances. Select a topology and key layout through the [policy exports](/api/#policies). Changing the policy or key layout for an existing cache is a good time to switch its name or prefix, since the stored index can have a different meaning or type.
