/**
 * Cache facade — port of Python `cache.py` (`RedisFuncCache`).
 *
 * Talks only to the Policy (via `locate`, get/put, and maintenance ops);
 * never to Keying/Hasher/Scripts directly. The wrapper accepts only
 * `serializer`, `excludes`, `ttl`, `updateTtl`, `writeOnly`; every other key
 * in the options object is JSON-encoded for the policy that names it.
 */

import { resolveAdapter, type Client, type ClientFamily } from "./adapters/create.ts";
import type { AsyncAdapter } from "./adapters/index.ts";
import { DEFAULT_MAXSIZE, DEFAULT_PREFIX, DEFAULT_TTL } from "./constants.ts";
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
  type SerializerSelection,
} from "./serializers.ts";

export type ClientFactory = () => Client | Promise<Client>;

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
  /** Unvalidated by design — the type system is the contract (Python ADR 0005). */
  private _handler: Handler | undefined = undefined;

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
        ? await resolveAdapter(options.client, options.family)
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

  private async resolveAdapter(): Promise<AsyncAdapter> {
    if (this.#adapter !== null) return this.#adapter;
    return resolveAdapter(await this.#factory!(), this.#family);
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

  get serializer(): Serializer {
    return this._serializer;
  }

  set serializer(value: Serializer) {
    this._serializer = validateSerializer(value);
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
      const effectiveSerializer =
        serializerInstance ?? (serializerPromise ? await serializerPromise : cache.serializer);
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
      const adapter = await cache.resolveAdapter();

      if (!writeOnly) {
        encodeOptions(policyOptions);
        const hit = await cache.readOne(
          adapter,
          located,
          name,
          filteredArgs,
          effectiveUpdateTtl,
          policyOptions,
        );
        if (hit !== null) {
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

      const result = (await Reflect.apply(fn, this, args)) as Awaited<ReturnType<F>>;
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
      );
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
  ): Promise<Uint8Array | null> {
    try {
      return await this.policy.get(adapter, this.prefix, name, args, {
        updateTtl,
        ttl: this.ttl,
        options,
        located,
      });
    } catch (error) {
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
    } catch (error) {
      if (!this.ignoreBackendErrors) throw error;
      console.error(error);
    }
  }

  async purge(batchSize = 500): Promise<number> {
    validatePositiveInt("batchSize", batchSize);
    const adapter = await this.resolveAdapter();
    return this.policy.purge(adapter, this.prefix, batchSize);
  }

  async vacuum(batchSize = 500): Promise<number> {
    validatePositiveInt("batchSize", batchSize);
    const adapter = await this.resolveAdapter();
    return this.policy.vacuum(adapter, this.prefix, batchSize);
  }

  async getSize(): Promise<number> {
    const adapter = await this.resolveAdapter();
    return this.policy.getSize(adapter, this.prefix);
  }
}
