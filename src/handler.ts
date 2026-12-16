/**
 * Handler extension around the four serialization boundaries — port of
 * Python `handler.py`. Async-aware, settable per cache or per function.
 *
 * The cache converts every cached value twice on each full cycle: the
 * user function's return value is *serialized* into bytes on the write
 * path (cache miss), and those bytes are *deserialized* back into the
 * returned value on the read path (cache hit). A handler may intervene
 * at up to four points — before and after each of the two conversions:
 *
 * - `beforeSerialize`: replace the value about to be serialized, or take
 *   over the write entirely by returning ready-made bytes (`[true, value]`).
 * - `afterSerialize`: post-process the serialized bytes (compress, encrypt,
 *   prefix…) before they are written to Redis.
 * - `beforeDeserialize`: replace the raw bytes about to be deserialized, or
 *   take over the read entirely by returning the final result (`[true, value]`).
 * - `afterDeserialize`: post-process the deserialized value (enrich,
 *   validate, convert…) before it is returned to the caller.
 *
 * Return conventions (mirroring the Python protocol): a `before*` hook
 * returns a `[handled, value]` pair — `handled: true` skips the library's
 * own conversion **and every later step on that path** (including the
 * paired `after*` hook); an `after*` hook returns the replacement value
 * directly. Errors thrown by a handler are never caught by the library.
 *
 * Unlike the Python protocol, there is a single group of four hooks: the
 * TS cache always executes asynchronously (sync functions are wrapped in
 * a Promise), so each hook may return its value directly or as a Promise;
 * the cache awaits either. As in Python the interface is purely
 * structural — an implementation does not need to extend {@link BaseHandler};
 * no runtime validation of the handler is performed (the type system is
 * the contract, per Python ADR 0005).
 */

import type { Encoded } from "./serializers.ts";
import type { KeyName } from "./adapters/index.ts";

/** A hook result that may be delivered synchronously or as a Promise. */
export type MaybePromise<T> = T | Promise<T>;

/** Immutable context passed to every handler method (one per invocation). */
export interface HandlerContext {
  /** The `(zset_key, hash_key)` pair for this cache entry. */
  keys: readonly [KeyName, KeyName];
  /** The hash field for this invocation. */
  hashValue: string;
  /** The decorated (original) function. */
  func: (...args: unknown[]) => unknown;
  /** The effective positional arguments (after `excludes` filtering). */
  args: readonly unknown[];
}

export interface Handler {
  /** Intervene on the write path before the library serializes `value`.
   * Returns `[handled, value]`; when `handled` is true, `value` must be
   * ready-made bytes (`Encoded`) written to Redis as-is. */
  beforeSerialize(value: unknown, ctx: HandlerContext): MaybePromise<[boolean, unknown]>;
  /** Post-process the serialized bytes before they are written to Redis.
   * Only invoked when `beforeSerialize` did not take over the write. */
  afterSerialize(value: Encoded, ctx: HandlerContext): MaybePromise<Encoded>;
  /** Intervene on the read path before the library deserializes `value`.
   * Returns `[handled, value]`; when `handled` is true, `value` is the
   * **final** result returned to the caller. Only invoked on a cache hit. */
  beforeDeserialize(value: Uint8Array, ctx: HandlerContext): MaybePromise<[boolean, unknown]>;
  /** Post-process the deserialized value before it is returned to the
   * caller. Only invoked when `beforeDeserialize` did not take over the read. */
  afterDeserialize(value: unknown, ctx: HandlerContext): MaybePromise<unknown>;
}

/** Concrete handler base class with pass-through defaults for every hook.
 * Subclass it and override only the hooks you care about; a bare instance
 * behaves as a no-op handler. */
export class BaseHandler implements Handler {
  /** Pass-through: report unhandled, return `value` unchanged. */
  beforeSerialize(value: unknown, _ctx: HandlerContext): MaybePromise<[boolean, unknown]> {
    return [false, value];
  }
  /** Pass-through: return `value` unchanged. */
  afterSerialize(value: Encoded, _ctx: HandlerContext): MaybePromise<Encoded> {
    return value;
  }
  /** Pass-through: report unhandled, return `value` unchanged. */
  beforeDeserialize(value: Uint8Array, _ctx: HandlerContext): MaybePromise<[boolean, unknown]> {
    return [false, value];
  }
  /** Pass-through: return `value` unchanged. */
  afterDeserialize(value: unknown, _ctx: HandlerContext): MaybePromise<unknown> {
    return value;
  }
}
