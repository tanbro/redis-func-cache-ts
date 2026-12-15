/**
 * Eviction policies — port of Python `policies/` package.
 *
 * `Policy(keying, hasher, scripts)` composes three orthogonal components.
 * Policies are stateless: `prefix`/`name` are explicit per-call parameters;
 * presets are pre-composed shareable singletons. Never copy or bind a policy.
 */

import {
  normalizeValueReply,
  type AsyncAdapter,
  type KeyName,
} from "../adapters/index.ts";
import { JsonHasher, type Hasher } from "../hashing.ts";
import {
  ClusterMultipleKeying,
  ClusterSingleKeying,
  MultipleKeying,
  SingleKeying,
  type Keying,
} from "../keying.ts";
import {
  FifoScripts,
  FifoTScripts,
  GdsfScripts,
  HyperbolicScripts,
  LfuScripts,
  LruScripts,
  LruTScripts,
  LruTrScripts,
  MruScripts,
  RrScripts,
  buildGetArgs,
  buildPutArgs,
  type OptionsMap,
  type Scripts,
} from "../scripts.ts";
import type { Encoded } from "../serializers.ts";

export interface Located {
  keys: [KeyName, KeyName];
  hashValue: string;
}

export interface GetOptions {
  updateTtl: boolean;
  ttl: number;
  options?: OptionsMap;
  located?: Located;
}

export interface PutOptions {
  value: Encoded;
  maxsize: number;
  updateTtl: boolean;
  ttl: number;
  fieldTtl?: number;
  options?: OptionsMap;
  located?: Located;
}

function parseVacuumReply(reply: unknown): [string, number] {
  if (!Array.isArray(reply) || reply.length < 2) {
    throw new TypeError("Unexpected reply from vacuum script");
  }
  const rawCursor = reply[0];
  const cursor =
    typeof rawCursor === "string"
      ? rawCursor
      : rawCursor instanceof Uint8Array
        ? new TextDecoder().decode(rawCursor)
        : String(rawCursor);
  const removed = Number(reply[1]);
  if (!Number.isFinite(removed)) {
    throw new TypeError("Unexpected removed count from vacuum script");
  }
  return [cursor, removed];
}

export class Policy {
  readonly keying: Keying;
  readonly hasher: Hasher;
  readonly scripts: Scripts;

  constructor(keying: Keying, hasher: Hasher, scripts: Scripts) {
    this.keying = keying;
    this.hasher = hasher;
    this.scripts = scripts;
  }

  calcKeyPair(prefix: string, name: string): [KeyName, KeyName] {
    return this.keying.calcKeyPair(prefix, name);
  }

  calcHash(name: string, args: readonly unknown[]): string {
    return this.hasher.calcHash(name, args);
  }

  locate(prefix: string, name: string, args: readonly unknown[]): Located {
    return {
      keys: this.calcKeyPair(prefix, name),
      hashValue: this.calcHash(name, args),
    };
  }

  async get(
    adapter: AsyncAdapter,
    prefix: string,
    name: string,
    args: readonly unknown[],
    options: GetOptions,
  ): Promise<Uint8Array | null> {
    const located = options.located ?? this.locate(prefix, name, args);
    const reply = await adapter.runScript(
      this.scripts.getScriptText,
      located.keys,
      buildGetArgs(
        options.updateTtl,
        options.ttl,
        located.hashValue,
        options.options,
      ),
    );
    return normalizeValueReply(reply);
  }

  async put(
    adapter: AsyncAdapter,
    prefix: string,
    name: string,
    args: readonly unknown[],
    options: PutOptions,
  ): Promise<void> {
    const located = options.located ?? this.locate(prefix, name, args);
    const extArgs = this.scripts.calcExtArgs(options.options);
    await adapter.runScript(
      this.scripts.putScriptText,
      located.keys,
      buildPutArgs(
        options.maxsize,
        options.updateTtl,
        options.ttl,
        located.hashValue,
        options.value,
        options.fieldTtl ?? 0,
        extArgs,
        options.options,
      ),
    );
  }

  iterateKeyPairs(
    adapter: AsyncAdapter,
    prefix: string,
  ): AsyncIterable<[KeyName, KeyName]> {
    return this.keying.iterateKeyPairs(adapter, prefix);
  }

  async getSize(adapter: AsyncAdapter, prefix: string): Promise<number> {
    let total = 0;
    for await (const [indexKey] of this.iterateKeyPairs(adapter, prefix)) {
      total +=
        this.scripts.indexStructure === "set"
          ? await adapter.scard(indexKey)
          : await adapter.zcard(indexKey);
    }
    return total;
  }

  async purge(
    adapter: AsyncAdapter,
    prefix: string,
    batchSize = 500,
  ): Promise<number> {
    return this.keying.purgeAllPairs(adapter, prefix, batchSize);
  }

  async vacuumOnePair(
    adapter: AsyncAdapter,
    indexKey: KeyName,
    valueKey: KeyName,
    batchSize: number,
  ): Promise<number> {
    let removed = 0;
    let cursor = "0";
    for (;;) {
      const reply = await adapter.runScript(
        this.scripts.vacuumScriptText,
        [indexKey, valueKey],
        [cursor, String(batchSize)],
      );
      const [nextCursor, removedInChunk] = parseVacuumReply(reply);
      cursor = nextCursor;
      removed += removedInChunk;
      if (cursor === "0") return removed;
    }
  }

  async vacuum(
    adapter: AsyncAdapter,
    prefix: string,
    batchSize = 500,
  ): Promise<number> {
    let removed = 0;
    for await (const [indexKey, valueKey] of this.iterateKeyPairs(
      adapter,
      prefix,
    )) {
      removed += await this.vacuumOnePair(
        adapter,
        indexKey,
        valueKey,
        batchSize,
      );
    }
    return removed;
  }
}

function presets(
  baseKey: string,
  scripts: Scripts,
): [Policy, Policy, Policy, Policy] {
  return [
    new Policy(new SingleKeying(baseKey), new JsonHasher(), scripts),
    new Policy(new MultipleKeying(`${baseKey}-m`), new JsonHasher(), scripts),
    new Policy(
      new ClusterSingleKeying(`${baseKey}-c`),
      new JsonHasher(),
      scripts,
    ),
    new Policy(
      new ClusterMultipleKeying(`${baseKey}-cm`),
      new JsonHasher(),
      scripts,
    ),
  ];
}

export const [
  lruPolicy,
  lruMultiplePolicy,
  lruClusterPolicy,
  lruClusterMultiplePolicy,
] = presets("lru", new LruScripts());

export const [
  lruTPolicy,
  lruTMultiplePolicy,
  lruTClusterPolicy,
  lruTClusterMultiplePolicy,
] = presets("lru_t", new LruTScripts());

export const [
  lruTrPolicy,
  lruTrMultiplePolicy,
  lruTrClusterPolicy,
  lruTrClusterMultiplePolicy,
] = presets("lru_tr", new LruTrScripts());

export const [
  lfuPolicy,
  lfuMultiplePolicy,
  lfuClusterPolicy,
  lfuClusterMultiplePolicy,
] = presets("lfu", new LfuScripts());

export const [
  fifoPolicy,
  fifoMultiplePolicy,
  fifoClusterPolicy,
  fifoClusterMultiplePolicy,
] = presets("fifo", new FifoScripts());

export const [
  fifoTPolicy,
  fifoTMultiplePolicy,
  fifoTClusterPolicy,
  fifoTClusterMultiplePolicy,
] = presets("fifo_t", new FifoTScripts());

export const [
  mruPolicy,
  mruMultiplePolicy,
  mruClusterPolicy,
  mruClusterMultiplePolicy,
] = presets("mru", new MruScripts());

export const [
  rrPolicy,
  rrMultiplePolicy,
  rrClusterPolicy,
  rrClusterMultiplePolicy,
] = presets("rr", new RrScripts());

export const [
  gdsfPolicy,
  gdsfMultiplePolicy,
  gdsfClusterPolicy,
  gdsfClusterMultiplePolicy,
] = presets("gdsf", new GdsfScripts());

export const [
  hyperbolicPolicy,
  hyperbolicMultiplePolicy,
  hyperbolicClusterPolicy,
  hyperbolicClusterMultiplePolicy,
] = presets("hyperbolic", new HyperbolicScripts());
