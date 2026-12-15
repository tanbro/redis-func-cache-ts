/**
 * Cache facade — port of Python `cache.py` (`RedisFuncCache`).
 *
 * Talks only to the Policy (via `locate`, get/put, and maintenance ops);
 * never to Keying/Hasher/Scripts directly. The wrapper accepts only
 * `serializer`, `excludes`, `ttl`, `updateTtl`, `writeOnly`; every other key
 * in the options object is JSON-encoded for the policy that names it.
 */

import type { AsyncAdapter } from "./adapters/index.ts";
import { DEFAULT_MAXSIZE, DEFAULT_PREFIX, DEFAULT_TTL } from "./constants.ts";
import { applyExcludes, validateExcludes, type Excludes } from "./hashing.ts";
import { validateKeyFragment } from "./keying.ts";
import { Policy, lruTPolicy, type Located } from "./policies/index.ts";
import { encodeOptions, type OptionsMap } from "./scripts.ts";
import {
  jsonSerializer,
  type Encoded,
  type Serializer,
} from "./serializers.ts";

export interface FuncCacheOptions {
  adapter: AsyncAdapter;
  prefix?: string;
  maxsize?: number;
  ttl?: number;
  updateTtl?: boolean;
  policy?: Policy;
  serializer?: Serializer;
  ignoreBackendErrors?: boolean;
}

export interface WrapOptions {
  serializer?: Serializer;
  excludes?: Excludes;
  ttl?: number;
  updateTtl?: boolean;
  writeOnly?: boolean;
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
    throw new TypeError(
      "serializer must provide serialize() and deserialize()",
    );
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
  readonly adapter: AsyncAdapter;
  private _prefix = DEFAULT_PREFIX;
  private _maxsize = DEFAULT_MAXSIZE;
  private _ttl = DEFAULT_TTL;
  private _updateTtl = true;
  private _ignoreBackendErrors = false;
  private _policy: Policy = lruTPolicy;
  private _serializer: Serializer = jsonSerializer;

  constructor(options: FuncCacheOptions) {
    if (options === null || typeof options !== "object") {
      throw new TypeError("options must be an object");
    }
    if (options.adapter === null || typeof options.adapter !== "object") {
      throw new TypeError("adapter is required");
    }
    this.adapter = options.adapter;
    if (options.prefix !== undefined) this.prefix = options.prefix;
    if (options.maxsize !== undefined) this.maxsize = options.maxsize;
    if (options.ttl !== undefined) this.ttl = options.ttl;
    if (options.updateTtl !== undefined) this.updateTtl = options.updateTtl;
    if (options.policy !== undefined) this.policy = options.policy;
    if (options.serializer !== undefined) this.serializer = options.serializer;
    if (options.ignoreBackendErrors !== undefined) {
      this.ignoreBackendErrors = options.ignoreBackendErrors;
    }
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

  wrap<F extends (...args: any[]) => any>(
    name: string,
    fn: F,
    options: WrapOptions = {},
  ): WrappedFunction<F> {
    validateKeyFragment("name", name);
    if (typeof fn !== "function") {
      throw new TypeError("fn must be a function");
    }
    if (
      options === null ||
      typeof options !== "object" ||
      Array.isArray(options)
    ) {
      throw new TypeError("options must be an object");
    }
    if (options.excludes !== undefined) validateExcludes(options.excludes);
    if (options.serializer !== undefined)
      validateSerializer(options.serializer);
    const fieldTtl = validateFieldTtl(options.ttl);
    if (options.updateTtl !== undefined)
      validateBoolean("updateTtl", options.updateTtl);
    if (options.writeOnly !== undefined)
      validateBoolean("writeOnly", options.writeOnly);

    const excludes = options.excludes;
    const serializer = options.serializer;
    const updateTtlOverride = options.updateTtl;
    const writeOnly = options.writeOnly ?? false;
    const policyOptions = collectPolicyOptions(options);
    const cache = this;

    const wrapped = async function (
      this: ThisParameterType<F>,
      ...args: Parameters<F>
    ): Promise<Awaited<ReturnType<F>>> {
      const effectiveSerializer = serializer ?? cache.serializer;
      const effectiveUpdateTtl = updateTtlOverride ?? cache.updateTtl;
      const filteredArgs = applyExcludes(args, excludes);
      const located = cache.policy.locate(cache.prefix, name, filteredArgs);

      if (!writeOnly) {
        encodeOptions(policyOptions);
        const hit = await cache.readOne(
          located,
          name,
          filteredArgs,
          effectiveUpdateTtl,
          policyOptions,
        );
        if (hit !== null) {
          return effectiveSerializer.deserialize(hit) as Awaited<ReturnType<F>>;
        }
      }

      const result = (await Reflect.apply(fn, this, args)) as Awaited<
        ReturnType<F>
      >;
      const encoded = effectiveSerializer.serialize(result);
      encodeOptions(policyOptions);
      cache.policy.scripts.calcExtArgs(policyOptions);
      await cache.writeOne(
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

  private async readOne(
    located: Located,
    name: string,
    args: readonly unknown[],
    updateTtl: boolean,
    options: OptionsMap,
  ): Promise<Uint8Array | null> {
    try {
      return await this.policy.get(this.adapter, this.prefix, name, args, {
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
    located: Located,
    name: string,
    args: readonly unknown[],
    value: Encoded,
    fieldTtl: number,
    updateTtl: boolean,
    options: OptionsMap,
  ): Promise<void> {
    try {
      await this.policy.put(this.adapter, this.prefix, name, args, {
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
    return this.policy.purge(this.adapter, this.prefix, batchSize);
  }

  async vacuum(batchSize = 500): Promise<number> {
    validatePositiveInt("batchSize", batchSize);
    return this.policy.vacuum(this.adapter, this.prefix, batchSize);
  }

  async getSize(): Promise<number> {
    return this.policy.getSize(this.adapter, this.prefix);
  }
}
