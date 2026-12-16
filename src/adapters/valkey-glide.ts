/**
 * Adapter for the `@valkey/valkey-glide` package (v2+), created internally by
 * `adapters/create.ts` from a user-supplied client.
 *
 * One adapter serves both topologies. GLIDE's shapes differ from the contract
 * in three places, reconciled here:
 *
 * - script invocation is `invokeScript(Script(code), { keys, args })` — the
 *   client loads the script and falls back from EVALSHA to EVAL itself, so
 *   there is no NOSCRIPT handling to do;
 * - `delete`/`unlink` take a single list (a cluster client splits it by slot
 *   on its own);
 * - `scan` returns `[cursor, keys]`, with a stateful cursor object on a
 *   cluster client instead of the `0`-terminated string cursor.
 *
 * Replies are requested with `Decoder.Bytes`: the default string decoder
 * throws on a bulk string that is not valid UTF-8, which binary cache values
 * are not.
 *
 * The package is never imported statically — it would become a hard
 * dependency of every consumer. The client family registry loads it and
 * builds the adapter's runtime from the module namespace; this module only
 * describes the part of it the adapter uses. The adapter assumes the caller
 * has connected the client and never connects or checks connection state
 * itself. Client errors propagate unchanged.
 */

import { decodeKeyName, type AsyncAdapter, type KeyName } from "./index.ts";
import type { ScriptArgument, ScriptText } from "../scripts.ts";
import { toClientArgument } from "./shared.ts";

interface ScanOptions {
  match?: string;
  decoder?: number;
}

interface ScriptInvocation {
  keys?: (string | Uint8Array)[];
  args?: (string | Uint8Array)[];
  decoder?: number;
}

/**
 * A client as the adapter uses it; the standalone and cluster classes both
 * fit — their `scan` overloads differ only in the cursor passed back and forth.
 */
export interface ValkeyGlideClient {
  scan(
    cursor: string | Uint8Array | object,
    options?: ScanOptions,
  ): Promise<[unknown, (string | Uint8Array)[]]>;
  invokeScript(script: object, options?: ScriptInvocation): Promise<unknown>;
  del(keys: (string | Uint8Array)[]): Promise<number>;
  unlink(keys: (string | Uint8Array)[]): Promise<number>;
  zcard(key: string | Uint8Array): Promise<number>;
  scard(key: string | Uint8Array): Promise<number>;
}

type ScanCursor = string | Uint8Array | { isFinished(): boolean };

type ScanningClient = Omit<ValkeyGlideClient, "scan"> & {
  scan(cursor: ScanCursor, options: ScanOptions): Promise<[ScanCursor, (string | Uint8Array)[]]>;
};

/**
 * What the adapter needs from the loaded module at runtime, handed in by the
 * client family registry.
 */
export interface ValkeyGlideRuntime {
  readonly Script: new (code: string) => object;
  readonly Decoder: { readonly Bytes: number };
  /** Cluster clients only; absent for a standalone client. */
  readonly ClusterScanCursor?: new () => { isFinished(): boolean };
}

/**
 * `Script` handles are native objects that must be released explicitly, so
 * they are created once per script text and kept for the life of the process:
 * the set of script texts is fixed and small, while adapters (and clients, in
 * factory mode) come and go.
 */
const scriptHandles = new WeakMap<object, Map<ScriptText, object>>();

function scriptHandle(Script: ValkeyGlideRuntime["Script"], script: ScriptText): object {
  let handles = scriptHandles.get(Script);
  if (handles === undefined) {
    handles = new Map();
    scriptHandles.set(Script, handles);
  }
  let handle = handles.get(script);
  if (handle === undefined) {
    handle = new Script(script);
    handles.set(script, handle);
  }
  return handle;
}

export class ValkeyGlideAdapter implements AsyncAdapter {
  readonly binarySafe = true;
  private readonly client: ScanningClient;
  private readonly runtime: ValkeyGlideRuntime;

  constructor(client: ValkeyGlideClient, runtime: ValkeyGlideRuntime) {
    if (client === null || typeof client !== "object") {
      throw new TypeError("client must be a valkey-glide client instance");
    }
    this.client = client as ScanningClient;
    this.runtime = runtime;
  }

  async runScript(
    script: ScriptText,
    keys: readonly KeyName[],
    args: readonly ScriptArgument[],
  ): Promise<unknown> {
    return await this.client.invokeScript(scriptHandle(this.runtime.Script, script), {
      keys: [...keys],
      args: args.map(toClientArgument),
      decoder: this.runtime.Decoder.Bytes,
    });
  }

  async *scanIter(match: string): AsyncIterable<KeyName> {
    const options = { match, decoder: this.runtime.Decoder.Bytes };
    const ClusterScanCursor = this.runtime.ClusterScanCursor;
    if (ClusterScanCursor !== undefined) {
      // A cluster cursor ends by its own flag; a standalone one ends at "0".
      let cursor: ScanCursor = new ClusterScanCursor();
      while (!(cursor as { isFinished(): boolean }).isFinished()) {
        const [next, keys] = await this.client.scan(cursor, options);
        for (const key of keys) {
          yield decodeKeyName(key);
        }
        cursor = next;
      }
      return;
    }
    let cursor: ScanCursor = "0";
    do {
      const [next, keys] = await this.client.scan(cursor, options);
      for (const key of keys) {
        yield decodeKeyName(key);
      }
      cursor = next;
    } while (cursor.toString() !== "0");
  }

  async delete(...keys: KeyName[]): Promise<number> {
    return await this.client.del(keys);
  }

  async unlink(...keys: KeyName[]): Promise<number> {
    return await this.client.unlink(keys);
  }

  async scard(key: KeyName): Promise<number> {
    return await this.client.scard(key);
  }

  async zcard(key: KeyName): Promise<number> {
    return await this.client.zcard(key);
  }
}

export function createValkeyGlideAdapter(
  client: ValkeyGlideClient,
  runtime: ValkeyGlideRuntime,
): ValkeyGlideAdapter {
  return new ValkeyGlideAdapter(client, runtime);
}
