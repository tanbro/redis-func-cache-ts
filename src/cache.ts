/**
 * Cache facade — port of Python `cache.py` (`RedisFuncCache`).
 *
 * Talks only to the Policy (via `locate`, get/put, and maintenance ops);
 * never to Keying/Hasher/Scripts directly. The wrapper accepts only
 * `serializer`, `excludes`, `ttl`, `updateTtl`, `writeOnly`; every other key
 * in the options object is JSON-encoded for the policy that names it.
 *
 * Also hosts the mode and statistics facilities (Python `Mode`, `Stats`,
 * `get_mode`/`set_mode`/`reset_mode`/`mode_context`/`no_cache`/`read_only`/
 * `write_only`/`stats_context`). Python scopes them with `ContextVar`; the TS
 * carrier is one `AsyncLocalStorage` store per cache instance holding both
 * the active mode and the active stats, so they follow the async chain of the
 * call that installed them without explicit parameters.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { createAdapter, type Client, type ClientFamily } from "./adapters/create.ts";
import type { AsyncAdapter } from "./adapters/index.ts";
import { DEFAULT_MAXSIZE, DEFAULT_PREFIX, DEFAULT_TTL } from "./constants.ts";
import { CacheMissError } from "./exceptions.ts";
import { applyExcludes, validateExcludes, type Excludes } from "./hashing.ts";
import { validateKeyFragment } from "./keying.ts";
import type { Handler, HandlerContext } from "./handler.ts";
import { Policy, lruTPolicy, type Located } from "./policies/index.ts";
import { encodeOptions, type OptionsMap } from "./scripts.ts";
import {
  encodedToBytes,
  isSerializerName,
  jsonSerializer,
  resolveSerializer,
  SERIALIZER_NAMES,
  type Encoded,
  type Serializer,
  type SerializerName,
  type SerializerSelection,
} from "./serializers.ts";

export type ClientFactory = () => Client | Promise<Client>;

/**
 * How a decorated call may use the cache — port of Python `RedisFuncCache.Mode`.
 * All three flags default to `true`.
 */
export class Mode {
  /** Allow reading from the cache backend. */
  read: boolean;
  /** Allow writing to the cache backend. */
  write: boolean;
  /** Allow executing the user function (on a miss, or when reading is off). */
  execute: boolean;

  constructor(init: Partial<Mode> = {}) {
    this.read = validateBoolean("mode.read", init.read ?? true);
    this.write = validateBoolean("mode.write", init.write ?? true);
    this.execute = validateBoolean("mode.execute", init.execute ?? true);
  }

  /** A copy with the given flags replaced (Python `dataclasses.replace`). */
  with(patch: Partial<Mode>): Mode {
    return new Mode({ read: this.read, write: this.write, execute: this.execute, ...patch });
  }
}

const DEFAULT_MODE = new Mode();

/**
 * Per-scope operation counters — port of Python `RedisFuncCache.Stats`.
 * Statistics observe only; they never alter behavior.
 */
export class Stats {
  /** Cache operations attempted (one per call into a decorated function). */
  count = 0;
  /** Cache gets that completed (only counted when the mode allows reading). */
  read = 0;
  /** Cache puts that completed successfully. */
  write = 0;
  /** User function executions that completed successfully. */
  exec = 0;
  /** Gets that found nothing. */
  miss = 0;
  /** Gets that found the entry. */
  hit = 0;
  /** Backend errors, swallowed or not. */
  err = 0;
}

/** The contextual state shared by the mode and statistics facilities. */
interface CacheScope {
  mode: Mode;
  stats: Stats | null;
}

/** Opaque handle returned by {@link FuncCache.setMode}. */
export interface ModeToken {
  scope: CacheScope;
  mode: Mode;
}

function validateMode(mode: Mode): Mode {
  if (!(mode instanceof Mode)) {
    throw new TypeError("mode must be an instance of Mode");
  }
  return mode;
}

function validateStats(stats: Stats): Stats {
  if (!(stats instanceof Stats)) {
    throw new TypeError("stats must be an instance of Stats");
  }
  return stats;
}

export interface FuncCacheOptions {
  client?: Client;
  /** Explicit client family, skipping detection (still verified by probe). */
  family?: ClientFamily;
  factory?: ClientFactory;
  prefix?: string;
  maxsize?: number;
  ttl?: number;
  updateTtl?: boolean;
  policy?: Policy;
  /** A serializer instance, or the name of one in the registry. */
  serializer?: SerializerSelection;
  handler?: Handler;
  ignoreBackendErrors?: boolean;
}

export interface WrapOptions {
  /** A serializer instance, or the name of one in the registry. */
  serializer?: SerializerSelection;
  excludes?: Excludes;
  ttl?: number;
  updateTtl?: boolean;
  writeOnly?: boolean;
  /** Per-function handler overriding the cache-level one. */
  handler?: Handler;
  [option: string]: unknown;
}

export type WrappedFunction<F extends (...args: any[]) => any> = (
  this: ThisParameterType<F>,
  ...args: Parameters<F>
) => Promise<Awaited<ReturnType<F>>>;

const RESERVED_OPTION_KEYS = new Set([
  "serializer",
  "excludes",
  "ttl",
  "updateTtl",
  "writeOnly",
  "handler",
]);

function validatePositiveInt(kind: string, value: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new TypeError(`${kind} must be a number`);
  }
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${kind} must be a positive integer`);
  }
  return value;
}

function validateBoolean(kind: string, value: boolean): boolean {
  if (typeof value !== "boolean") {
    throw new TypeError(`${kind} must be a boolean`);
  }
  return value;
}

function validateSerializer(serializer: Serializer): Serializer {
  if (
    serializer === null ||
    typeof serializer !== "object" ||
    typeof serializer.serialize !== "function" ||
    typeof serializer.deserialize !== "function"
  ) {
    throw new TypeError("serializer must provide serialize() and deserialize()");
  }
  return serializer;
}

function validateFieldTtl(value: unknown): number {
  if (value === undefined) return 0;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new TypeError("ttl must be a number");
  }
  if (!Number.isInteger(value) || value < 0) {
    throw new Error("ttl must be a non-negative integer");
  }
  return value;
}

function collectPolicyOptions(options: WrapOptions): OptionsMap {
  const result: OptionsMap = {};
  for (const [key, value] of Object.entries(options)) {
    if (!RESERVED_OPTION_KEYS.has(key)) {
      result[key] = value;
    }
  }
  return result;
}

export class FuncCache {
  /** Fixed-client mode: resolved once by {@link FuncCache.create}, held here. */
  readonly #adapter: AsyncAdapter | null;
  /** Factory (pool) mode: adapter is resolved per call, never memoized. */
  readonly #factory?: ClientFactory;
  readonly #family?: ClientFamily;
  private _prefix = DEFAULT_PREFIX;
  private _maxsize = DEFAULT_MAXSIZE;
  private _ttl = DEFAULT_TTL;
  private _updateTtl = true;
  private _ignoreBackendErrors = false;
  private _policy: Policy = lruTPolicy;
  private _serializer: Serializer = jsonSerializer;
  private pendingSerializer?: SerializerName;
  /** Unvalidated by design — the type system is the contract (Python ADR 0005). */
  private _handler: Handler | undefined = undefined;
  /**
   * Mode/stats carrier. Each `als.run()` (i.e. each `*Context`/`noCache`/…
   * call) gets a fresh scope object, so sibling async branches inside
   * different scopes never see each other; the root scope is what calls
   * outside every scope share.
   */
  readonly #scopeStorage = new AsyncLocalStorage<CacheScope>();
  readonly #rootScope: CacheScope = { mode: DEFAULT_MODE, stats: null };

  private constructor(options: FuncCacheOptions, adapter: AsyncAdapter | null) {
    if (options === null || typeof options !== "object") {
      throw new TypeError("options must be an object");
    }
    const hasClient = options.client !== undefined && options.client !== null;
    const hasFactory = options.factory !== undefined && options.factory !== null;
    if (hasClient && hasFactory) {
      throw new TypeError("provide either client or factory, not both");
    }
    if (!hasClient && !hasFactory) {
      throw new TypeError("client or factory is required");
    }
    if (hasFactory) {
      if (typeof options.factory !== "function") {
        throw new TypeError("factory must be a function");
      }
      this.#factory = options.factory;
    }
    if (options.family !== undefined) this.#family = options.family;
    this.#adapter = adapter;
    if (options.prefix !== undefined) this.prefix = options.prefix;
    if (options.maxsize !== undefined) this.maxsize = options.maxsize;
    if (options.ttl !== undefined) this.ttl = options.ttl;
    if (options.updateTtl !== undefined) this.updateTtl = options.updateTtl;
    if (options.policy !== undefined) this.policy = options.policy;
    if (options.serializer !== undefined) {
      if (typeof options.serializer === "string") {
        throw new TypeError("named serializer must be resolved via FuncCache.create");
      }
      this.serializer = options.serializer;
    }
    if (options.handler !== undefined) this.handler = options.handler;
    if (options.ignoreBackendErrors !== undefined) {
      this.ignoreBackendErrors = options.ignoreBackendErrors;
    }
  }

  /**
   * Sole construction entry. With a fixed `client`, the adapter is resolved
   * here (wrong clients fail immediately, like the Python `__init__`); with
   * `factory`, resolution is deferred to each call — that is the mode's own
   * semantics, matching the Python per-call behavior.
   */
  static async create(options: FuncCacheOptions): Promise<FuncCache> {
    const adapter =
      options.client !== undefined && options.client !== null
        ? await createAdapter(options.client, options.family)
        : null;
    if (typeof options.serializer === "string") {
      if (!isSerializerName(options.serializer)) {
        throw new TypeError(
          `unknown serializer ${JSON.stringify(options.serializer)}, expected one of: ${SERIALIZER_NAMES.join(", ")}`,
        );
      }
      // Named selection fails fast at creation, like the adapter probe.
      const serializer = await resolveSerializer(options.serializer);
      return new FuncCache({ ...options, serializer }, adapter);
    }
    return new FuncCache(options, adapter);
  }

  private async createAdapter(): Promise<AsyncAdapter> {
    if (this.#adapter !== null) return this.#adapter;
    return createAdapter(await this.#factory!(), this.#family);
  }

  get prefix(): string {
    return this._prefix;
  }

  set prefix(value: string) {
    validateKeyFragment("prefix", value);
    this._prefix = value;
  }

  get maxsize(): number {
    return this._maxsize;
  }

  set maxsize(value: number) {
    this._maxsize = validatePositiveInt("maxsize", value);
  }

  get ttl(): number {
    return this._ttl;
  }

  set ttl(value: number) {
    this._ttl = validatePositiveInt("ttl", value);
  }

  get updateTtl(): boolean {
    return this._updateTtl;
  }

  set updateTtl(value: boolean) {
    this._updateTtl = validateBoolean("updateTtl", value);
  }

  get ignoreBackendErrors(): boolean {
    return this._ignoreBackendErrors;
  }

  set ignoreBackendErrors(value: boolean) {
    this._ignoreBackendErrors = validateBoolean("ignoreBackendErrors", value);
  }

  get policy(): Policy {
    return this._policy;
  }

  set policy(value: Policy) {
    if (!(value instanceof Policy)) {
      throw new TypeError("policy must be an instance of Policy");
    }
    this._policy = value;
  }

  /** The most recently resolved default. Optional formats resolve on first use. */
  get serializer(): Serializer {
    return this._serializer;
  }

  set serializer(value: SerializerSelection) {
    if (typeof value === "string" && value !== "json") {
      if (!isSerializerName(value)) {
        throw new TypeError(
          `unknown serializer ${JSON.stringify(value)}, expected one of: ${SERIALIZER_NAMES.join(", ")}`,
        );
      }
      this.pendingSerializer = value;
      return;
    }
    this._serializer = value === "json" ? jsonSerializer : validateSerializer(value);
    this.pendingSerializer = undefined;
  }

  private async resolveDefaultSerializer(name: SerializerName): Promise<Serializer> {
    const serializer = await resolveSerializer(name);
    if (this.pendingSerializer === name) {
      this._serializer = serializer;
      this.pendingSerializer = undefined;
    }
    return serializer;
  }

  get handler(): Handler | undefined {
    return this._handler;
  }

  set handler(value: Handler | undefined) {
    this._handler = value;
  }

  wrap<F extends (...args: any[]) => any>(
    name: string,
    fn: F,
    options: WrapOptions = {},
  ): WrappedFunction<F> {
    validateKeyFragment("name", name);
    if (typeof fn !== "function") {
      throw new TypeError("fn must be a function");
    }
    if (options === null || typeof options !== "object" || Array.isArray(options)) {
      throw new TypeError("options must be an object");
    }
    if (options.excludes !== undefined) validateExcludes(options.excludes);
    // Named selections validate the name eagerly; the optional package is
    // imported (memoized) on first call — module resolution in ESM is async.
    let serializerInstance: Serializer | undefined;
    let serializerPromise: Promise<Serializer> | undefined;
    if (options.serializer !== undefined) {
      if (typeof options.serializer === "string") {
        if (!isSerializerName(options.serializer)) {
          throw new TypeError(
            `unknown serializer ${JSON.stringify(options.serializer)}, expected one of: ${SERIALIZER_NAMES.join(", ")}`,
          );
        }
        serializerPromise = resolveSerializer(options.serializer);
      } else {
        serializerInstance = validateSerializer(options.serializer);
      }
    }
    const fieldTtl = validateFieldTtl(options.ttl);
    if (options.updateTtl !== undefined) validateBoolean("updateTtl", options.updateTtl);
    if (options.writeOnly !== undefined) validateBoolean("writeOnly", options.writeOnly);

    const excludes = options.excludes;
    const wrapHandler = options.handler;
    const updateTtlOverride = options.updateTtl;
    const writeOnly = options.writeOnly ?? false;
    const policyOptions = collectPolicyOptions(options);
    const cache = this;

    const wrapped = async function (
      this: ThisParameterType<F>,
      ...args: Parameters<F>
    ): Promise<Awaited<ReturnType<F>>> {
      // Read the contextual state before the first await: that is the
      // caller's async context. One snapshot per call, like Python.
      const scope = cache.#scopeStorage.getStore() ?? cache.#rootScope;
      const { mode } = scope;
      const stats = scope.stats;
      if (stats) stats.count++;
      const pendingSerializer = cache.pendingSerializer;
      const effectiveSerializer =
        serializerInstance ??
        (serializerPromise
          ? await serializerPromise
          : pendingSerializer === undefined
            ? cache.serializer
            : await cache.resolveDefaultSerializer(pendingSerializer));
      const effectiveUpdateTtl = updateTtlOverride ?? cache.updateTtl;
      const handler = wrapHandler ?? cache.handler;
      const filteredArgs = applyExcludes(args, excludes);
      const located = cache.policy.locate(cache.prefix, name, filteredArgs);
      const ctx: HandlerContext = {
        keys: located.keys,
        hashValue: located.hashValue,
        func: fn,
        args: filteredArgs,
      };
      const adapter = await cache.createAdapter();

      if (mode.read && !writeOnly) {
        encodeOptions(policyOptions);
        const hit = await cache.readOne(
          adapter,
          located,
          name,
          filteredArgs,
          effectiveUpdateTtl,
          policyOptions,
          stats,
        );
        if (hit !== null) {
          if (stats) stats.hit++;
          if (handler === undefined) {
            return effectiveSerializer.deserialize(hit) as Awaited<ReturnType<F>>;
          }
          const [handled, value] = await handler.beforeDeserialize(hit, ctx);
          if (handled) {
            return value as Awaited<ReturnType<F>>;
          }
          const bytes = typeof value === "string" ? encodedToBytes(value) : (value as Uint8Array);
          const deserialized = effectiveSerializer.deserialize(bytes);
          return (await handler.afterDeserialize(deserialized, ctx)) as Awaited<ReturnType<F>>;
        }
      }

      if (!mode.execute) {
        throw new CacheMissError("The cache does not hit and function will not execute");
      }
      const result = (await Reflect.apply(fn, this, args)) as Awaited<ReturnType<F>>;
      if (stats) stats.exec++;

      if (mode.write) {
        let encoded: Encoded;
        if (handler === undefined) {
          encoded = effectiveSerializer.serialize(result);
        } else {
          const [handled, value] = await handler.beforeSerialize(result, ctx);
          if (handled) {
            encoded = value as Encoded;
          } else {
            encoded = effectiveSerializer.serialize(value);
            encoded = await handler.afterSerialize(encoded, ctx);
          }
        }
        encodeOptions(policyOptions);
        cache.policy.scripts.calcExtArgs(policyOptions);
        await cache.writeOne(
          adapter,
          located,
          name,
          filteredArgs,
          encoded,
          fieldTtl,
          effectiveUpdateTtl,
          policyOptions,
          stats,
        );
      }
      return result;
    } as WrappedFunction<F>;

    return wrapped;
  }

  decorate<This, Args extends unknown[], R>(
    name: string,
    options: WrapOptions = {},
  ): (
    value: (this: This, ...args: Args) => Promise<R>,
    context: ClassMethodDecoratorContext<This, (this: This, ...args: Args) => Promise<R>>,
  ) => (this: This, ...args: Args) => Promise<R> {
    validateKeyFragment("name", name);
    return (value, context) => {
      if ((context as { kind: string }).kind !== "method") {
        throw new TypeError(`cache.decorate only supports class methods, got ${context.kind}`);
      }
      return this.wrap(name, value, options) as unknown as (
        this: This,
        ...args: Args
      ) => Promise<R>;
    };
  }

  private async readOne(
    adapter: AsyncAdapter,
    located: Located,
    name: string,
    args: readonly unknown[],
    updateTtl: boolean,
    options: OptionsMap,
    stats: Stats | null,
  ): Promise<Uint8Array | null> {
    try {
      const hit = await this.policy.get(adapter, this.prefix, name, args, {
        updateTtl,
        ttl: this.ttl,
        options,
        located,
      });
      if (stats) {
        stats.read++;
        // Only a get that completed empty is a miss — a swallowed backend
        // error is counted in `err` instead.
        if (hit === null) stats.miss++;
      }
      return hit;
    } catch (error) {
      if (stats) stats.err++;
      if (!this.ignoreBackendErrors) throw error;
      console.error(error);
      return null;
    }
  }

  private async writeOne(
    adapter: AsyncAdapter,
    located: Located,
    name: string,
    args: readonly unknown[],
    value: Encoded,
    fieldTtl: number,
    updateTtl: boolean,
    options: OptionsMap,
    stats: Stats | null,
  ): Promise<void> {
    try {
      await this.policy.put(adapter, this.prefix, name, args, {
        value,
        maxsize: this.maxsize,
        updateTtl,
        ttl: this.ttl,
        fieldTtl,
        options,
        located,
      });
      if (stats) stats.write++;
    } catch (error) {
      if (stats) stats.err++;
      if (!this.ignoreBackendErrors) throw error;
      console.error(error);
    }
  }

  // --- Mode control (Python `get_mode` / `set_mode` / `reset_mode` /
  // `mode_context` / `no_cache` / `read_only` / `write_only`) ---

  /**
   * The mode active in the current async context, as a copy.
   *
   * Port of Python's `mode` property (a `ContextVar` read, version 2.0).
   * Each async scope reads its own value — the same `cache.mode` can differ
   * between concurrent branches, and the returned copy can be edited freely
   * without affecting the cache. To activate a mode, pass it (or a `with()`
   * patch of it) to {@link FuncCache.modeContext} or {@link FuncCache.setMode}.
   */
  get mode(): Mode {
    return this.#currentScope().mode.with({});
  }

  /**
   * Install `mode` in the current scope and return a token for
   * {@link FuncCache.resetMode}.
   *
   * Unlike Python's `ContextVar.set`, an `AsyncLocalStorage` store cannot be
   * swapped for the *current* continuation, so this mutates the scope in
   * place: the new mode is visible to everything sharing that scope,
   * including sibling async branches, until reset. A scope is created by each
   * callback-style method below; outside all of them the scope is the cache's
   * root, shared by every call on this instance. Prefer the callback-style
   * methods — they are the ones that isolate.
   */
  setMode(mode: Mode): ModeToken {
    validateMode(mode);
    const scope = this.#currentScope();
    const token: ModeToken = { scope, mode: scope.mode };
    scope.mode = mode;
    return token;
  }

  /** Restore the mode that was active when `token` was created. */
  resetMode(token: ModeToken): void {
    if (token === null || typeof token !== "object" || token.scope === undefined) {
      throw new TypeError("token must come from setMode()");
    }
    const scope = this.#currentScope();
    if (token.scope !== scope) {
      throw new Error("mode token was created in a different scope");
    }
    scope.mode = token.mode;
  }

  /** Run `fn` under `mode`; the previous mode is restored when it settles. */
  async modeContext<F extends (...args: any[]) => any>(
    mode: Mode,
    fn: F,
  ): Promise<Awaited<ReturnType<F>>> {
    validateMode(mode);
    return this.#runScoped({ mode, stats: this.#currentScope().stats }, fn);
  }

  /** Run `fn` with cache reads and writes disabled; the function always executes. */
  noCache<F extends (...args: any[]) => any>(fn: F): Promise<Awaited<ReturnType<F>>> {
    return this.modeContext(this.mode.with({ read: false, write: false }), fn);
  }

  /**
   * Run `fn` reading only: read on, write off, execution off. A miss rejects
   * with `CacheMissError` instead of executing the function — useful for
   * consistency checks and warmup validation ("this key must be cached").
   */
  readOnly<F extends (...args: any[]) => any>(fn: F): Promise<Awaited<ReturnType<F>>> {
    return this.modeContext(this.mode.with({ read: true, write: false, execute: false }), fn);
  }

  /** Run `fn` bypassing cache reads but still writing the result. */
  writeOnly<F extends (...args: any[]) => any>(fn: F): Promise<Awaited<ReturnType<F>>> {
    return this.modeContext(this.mode.with({ read: false, write: true }), fn);
  }

  // --- Statistics (Python `stats_context`) ---

  /** Run `fn` with a fresh {@link Stats} counting every decorated call inside. */
  async statsContext<F extends (...args: any[]) => any>(
    fn: F,
  ): Promise<{ stats: Stats; result: Awaited<ReturnType<F>> }>;
  /** Run `fn` accumulating into the existing `stats`. */
  async statsContext<F extends (...args: any[]) => any>(
    stats: Stats,
    fn: F,
  ): Promise<Awaited<ReturnType<F>>>;
  async statsContext<F extends (...args: any[]) => any>(
    statsOrFn: Stats | F,
    maybeFn?: F,
  ): Promise<Awaited<ReturnType<F>> | { stats: Stats; result: Awaited<ReturnType<F>> }> {
    if (maybeFn !== undefined) validateStats(statsOrFn as Stats);
    const stats = maybeFn !== undefined ? (statsOrFn as Stats) : new Stats();
    const fn = (maybeFn ?? statsOrFn) as F;
    if (typeof fn !== "function") {
      throw new TypeError("fn must be a function");
    }
    const result = await this.#runScoped({ mode: this.#currentScope().mode, stats }, fn);
    return maybeFn !== undefined ? result : { stats, result };
  }

  #currentScope(): CacheScope {
    return this.#scopeStorage.getStore() ?? this.#rootScope;
  }

  #runScoped<F extends (...args: any[]) => any>(
    scope: CacheScope,
    fn: F,
  ): Promise<Awaited<ReturnType<F>>> {
    if (typeof fn !== "function") {
      throw new TypeError("fn must be a function");
    }
    // `run` keeps the scope on everything `fn` awaits or spawns, until the
    // returned promise settles; the caller's own scope is untouched.
    return Promise.resolve(this.#scopeStorage.run(scope, fn));
  }

  async purge(batchSize = 500): Promise<number> {
    validatePositiveInt("batchSize", batchSize);
    const adapter = await this.createAdapter();
    return this.policy.purge(adapter, this.prefix, batchSize);
  }

  async vacuum(batchSize = 500): Promise<number> {
    validatePositiveInt("batchSize", batchSize);
    const adapter = await this.createAdapter();
    return this.policy.vacuum(adapter, this.prefix, batchSize);
  }

  async getSize(): Promise<number> {
    const adapter = await this.createAdapter();
    return this.policy.getSize(adapter, this.prefix);
  }
}
