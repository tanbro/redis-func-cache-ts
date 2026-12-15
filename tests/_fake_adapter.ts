import type { AsyncAdapter, KeyName } from "../src/adapters/index.ts";
import { encodedToBytes } from "../src/serializers.ts";
import type { ScriptArgument, ScriptText } from "../src/scripts.ts";
import { LRU_GET_SCRIPT } from "../src/lua/lru_get.ts";
import { LRU_PUT_SCRIPT } from "../src/lua/lru_put.ts";
import { VACUUM_SCRIPT } from "../src/lua/vacuum.ts";

export interface ScriptCall {
  script: ScriptText;
  keys: readonly KeyName[];
  args: readonly ScriptArgument[];
}

export class FakeAdapter implements AsyncAdapter {
  readonly entries = new Map<string, Uint8Array>();
  readonly calls: ScriptCall[] = [];
  readonly scannedKeys: string[] = [];
  failRead = false;
  failWrite = false;
  vacuumReplies: unknown[] = [];

  private entryPrefix(indexKey: string): string {
    return `${indexKey}|`;
  }

  async runScript(
    script: ScriptText,
    keys: readonly KeyName[],
    args: readonly ScriptArgument[],
  ): Promise<unknown> {
    this.calls.push({ script, keys, args });
    if (script === LRU_GET_SCRIPT) {
      if (this.failRead) throw new Error("read boom");
      const hash = String(args[2]);
      return this.entries.get(`${this.entryPrefix(keys[0]!)}${hash}`) ?? null;
    }
    if (script === LRU_PUT_SCRIPT) {
      if (this.failWrite) throw new Error("write boom");
      const hash = String(args[3]);
      const value = args[4]!;
      this.entries.set(
        `${this.entryPrefix(keys[0]!)}${hash}`,
        encodedToBytes(value),
      );
      return 0;
    }
    if (script === VACUUM_SCRIPT) {
      return this.vacuumReplies.length > 0
        ? this.vacuumReplies.shift()
        : ["0", 0];
    }
    throw new Error("unexpected script");
  }

  async *scanIter(_match: string): AsyncIterable<KeyName> {
    for (const key of this.scannedKeys) {
      yield key;
    }
  }

  async delete(...keys: KeyName[]): Promise<number> {
    return this.unlink(...keys);
  }

  async unlink(...keys: KeyName[]): Promise<number> {
    let removed = 0;
    for (const key of keys) {
      for (const stored of [...this.entries.keys()]) {
        if (stored.startsWith(`${key}|`)) {
          this.entries.delete(stored);
          removed += 1;
        }
      }
    }
    return removed;
  }

  async scard(key: KeyName): Promise<number> {
    return this.zcard(key);
  }

  async zcard(key: KeyName): Promise<number> {
    const prefix = `${key}|`;
    let count = 0;
    for (const stored of this.entries.keys()) {
      if (stored.startsWith(prefix)) count += 1;
    }
    return count;
  }
}
