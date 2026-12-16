# Choose a Redis client

The [Quickstart](./quickstart) uses `redis` on Node.js. Bun can also use its built-in client for standalone text caches.

| Client                     | `family`       | Supported package versions | Topology                             | Binary serializers |
| -------------------------- | -------------- | -------------------------- | ------------------------------------ | ------------------ |
| `redis` (node-redis)       | `node-redis`   | `>=4.7.1 <7`               | Standalone, cluster, standalone pool | Yes                |
| `ioredis`                  | `ioredis`      | `>=5.0.0 <7`               | Standalone, cluster                  | Yes                |
| `@valkey/valkey-glide`     | `valkey-glide` | `>=2.0.0 <3`               | Standalone, cluster                  | Yes                |
| Bun built-in `RedisClient` | `bun`          | Included with Bun          | Standalone                           | Text only          |

Use Node.js 22.18+ or Bun 1.2+. The built-in `RedisClient` is Bun-specific. When choosing a third-party client, check its runtime and platform support, especially for GLIDE's native bindings.

## Connect and select a topology

Open the connection before passing `client` to `await FuncCache.create({ client })`. Your application owns connection shutdown. The library detects the client family by default. Pass `family` to select an adapter explicitly.

Use `factory` in place of `client` to resolve an existing shared client or pool on demand. Each wrapped invocation resolves the factory once for its cache operations.

For a cluster, use a cluster preset such as `lruTClusterPolicy` so both keys used by a cache operation share a Redis hash slot.

## Choose a serialization format

`json` is the default. `superjson` preserves additional JavaScript types in a text representation. `msgpack` and `cbor` require a binary-safe client and their corresponding optional packages. Bun's built-in client decodes script replies as text, so the library rejects writes of binary-encoded values through it. See [Serializers](/api/#serializers) for package names.
