/**
 * Key naming — port of Python `keying.py`.
 *
 * Owns key-lifecycle IO (it alone knows the key layout). Key names are
 * stateless: `prefix`/`name` are explicit per-call parameters.
 */

import type { AsyncAdapter, KeyName } from "./adapters/index.ts";

export const FORBIDDEN_KEY_CHARS = "*?[]\\{}";

export function validateKeyFragment(kind: string, value: string): void {
  if (typeof value !== "string") {
    throw new TypeError(`${kind} must be a string`);
  }
  if (kind === "name" && value.length === 0) {
    throw new Error("name must not be empty");
  }
  const forbidden = [
    ...new Set(
      Array.from(value).filter((c) => FORBIDDEN_KEY_CHARS.includes(c)),
    ),
  ].sort();
  if (forbidden.length > 0) {
    throw new Error(
      `${kind} must not contain glob or hash-tag characters: ${JSON.stringify(forbidden)}`,
    );
  }
}

export abstract class Keying {
  abstract readonly key: string;

  abstract baseKey(prefix: string, name: string): string;

  calcKeyPair(prefix: string, name: string): [string, string] {
    const base = this.baseKey(prefix, name);
    return [`${base}:0`, `${base}:1`];
  }

  async *iterateKeyPairs(
    _adapter: AsyncAdapter,
    prefix: string,
  ): AsyncIterable<[KeyName, KeyName]> {
    yield this.calcKeyPair(prefix, "");
  }

  async purgeAllPairs(
    adapter: AsyncAdapter,
    prefix: string,
    _batchSize = 500,
  ): Promise<number> {
    const [indexKey, valueKey] = this.calcKeyPair(prefix, "");
    return adapter.unlink(indexKey, valueKey);
  }
}

export class SingleKeying extends Keying {
  readonly key: string;

  constructor(key: string) {
    super();
    validateKeyFragment("key", key);
    this.key = key;
  }

  override baseKey(prefix: string, _name: string): string {
    return `${prefix}${this.key}`;
  }
}

export class ClusterSingleKeying extends SingleKeying {
  override baseKey(prefix: string, _name: string): string {
    return `${prefix}{${this.key}}`;
  }
}

export class MultipleKeying extends Keying {
  readonly key: string;

  constructor(key: string) {
    super();
    validateKeyFragment("key", key);
    this.key = key;
  }

  override baseKey(prefix: string, name: string): string {
    return `${prefix}${this.key}:${name}`;
  }

  protected indexPattern(prefix: string): string {
    return `${prefix}${this.key}:*:0`;
  }

  protected allKeysPattern(prefix: string): string {
    return `${prefix}${this.key}:*`;
  }

  override async *iterateKeyPairs(
    adapter: AsyncAdapter,
    prefix: string,
  ): AsyncIterable<[KeyName, KeyName]> {
    for await (const indexKey of adapter.scanIter(this.indexPattern(prefix))) {
      if (!indexKey.endsWith(":0")) continue;
      yield [indexKey, `${indexKey.slice(0, -2)}:1`];
    }
  }

  override async purgeAllPairs(
    adapter: AsyncAdapter,
    prefix: string,
    batchSize = 500,
  ): Promise<number> {
    let removed = 0;
    let batch: KeyName[] = [];
    for await (const key of adapter.scanIter(this.allKeysPattern(prefix))) {
      batch.push(key);
      if (batch.length >= batchSize) {
        removed += await adapter.unlink(...batch);
        batch = [];
      }
    }
    if (batch.length > 0) {
      removed += await adapter.unlink(...batch);
    }
    return removed;
  }
}

export class ClusterMultipleKeying extends MultipleKeying {
  override baseKey(prefix: string, name: string): string {
    return `${prefix}${this.key}:{${name}}`;
  }
}
