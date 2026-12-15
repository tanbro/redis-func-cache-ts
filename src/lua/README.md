# lua/

Lua scripts for atomic cache operations, ported from
`D:\Develop\redis_func_cache\src\redis_func_cache\lua\`.

Keep in sync with the ARGV builders in `../scripts.ts` and the golden tests.
Data layout per cached function: `:0` = index (ZSET; SET for RR) with
eviction scores, `:1` = HASH of `hash_value → serialized result`.
