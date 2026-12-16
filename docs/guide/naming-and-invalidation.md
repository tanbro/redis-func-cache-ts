# Name and invalidate cached functions

A cache lookup uses the cache instance's `prefix`, the explicit function name and the hashed arguments. Choose stable names such as `catalog:get-product:v1`. Processes using the same cache configuration can share entries. Give applications or environments distinct prefixes when they need independent caches.

## Change the name when old values become incompatible

Bump `catalog:get-product:v1` to `catalog:get-product:v2` if you change the returned shape, the serialization format or which arguments determine the result. New calls start a fresh cache. Old keys remain subject to expiration or explicit cleanup.

Use `excludes` only for arguments that cannot affect the result. For example, `[[0, "traceId"]]` omits a trace identifier inside the first argument from the hash. The function still receives the original arguments.

## Purge when cached values must be removed

Use `await cache.purge()` to clear the **entire cache prefix**, including other functions under that prefix. To clear one function independently through this API, put it in a dedicated prefix when creating its cache. If data can remain temporarily stale, set its freshness window with [expiration](./expiration-and-eviction).
