# lua scripts

Lua scripts for atomic cache operations, ported from [redis_func_cache](https://github.com/tanbro/redis_func_cache).

Keep in sync with the ARGV builders in `../scripts.ts` and the golden tests.
Data layout per cached function: `:0` = index (ZSET; SET for RR) with eviction scores, `:1` = HASH of `hash_value → serialized result`.
