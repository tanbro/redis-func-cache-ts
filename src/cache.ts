/**
 * Cache facade — port of Python `cache.py` (`RedisFuncCache`).
 *
 * The decorator entry point. Talks ONLY to the Policy (via `locate`,
 * get/put, and maintenance ops); never to Keying/Hasher/Scripts directly.
 * Hard API invariant: the decorator accepts only `serializer`, `excludes`,
 * `ttl`, `update_ttl`, `write_only`; extra kwargs are reserved options
 * JSON-encoded for the policy that names them.
 */

export {};
