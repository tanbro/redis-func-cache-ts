/**
 * Client-library adapters — port of Python `adapters/` package.
 *
 * The core is client-agnostic: wrap the supplied client into the
 * family-matching adapter (node-redis / valkey-glide / ioredis …), memoized
 * per client. Runtime difference between Bun and Node.js lives here if any;
 * application code only uses standard `node:*` and Web APIs.
 */

export {};
