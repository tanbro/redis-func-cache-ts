/**
 * Adapter for Bun's built-in `RedisClient` (the `bun` module), created
 * internally by `adapters/create.ts` from a user-supplied client.
 *
 * The client has no per-command methods for what the cache needs; every
 * operation goes through its generic `send(command, args)`, which takes and
 * returns the raw command reply.
 *
 * It is a standalone-only family: the client speaks to one server, with no
 * Redis Cluster or Sentinel support.
 *
 * The adapter is NOT binary-safe. `send()` decodes every bulk string in the
 * reply as UTF-8 text, whatever `{ buffer: true }` asks for (Bun ≤ 1.4), so a
 * script reply carrying binary cache bytes would come back corrupted. Text
 * encodings (the default `json`, `superjson`) round-trip losslessly; binary
 * ones are refused by the policy rather than silently corrupted — see
 * `AsyncAdapter.binarySafe`. `{ buffer: true }` is still sent so that a Bun
 * release honouring it makes the adapter binary-safe by changing one flag:
 * every reply reader here accepts both text and bytes.
 *
 * Commands run through EVALSHA with an EVAL retry on NOSCRIPT. The adapter
 * assumes the caller has configured the client and never connects or checks
 * connection state itself (the client connects on its first command anyway).
 * Client errors propagate unchanged.
 */

import { decodeKeyName, type AsyncAdapter, type KeyName } from "./index.ts";
import type { ScriptArgument, ScriptText } from "../scripts.ts";
import { isNoScriptError, scriptSha, toClientArgument } from "./shared.ts";

/** A client as the adapter uses it; Bun's `RedisClient` fits. */
export interface BunRedisClient {
  send(
    command: string,
    args: (string | number | Uint8Array)[],
    options?: { buffer?: boolean },
  ): Promise<unknown>;
}

type SendCommand = BunRedisClient["send"];

export class BunRedisAdapter implements AsyncAdapter {
  readonly binarySafe = false;

  private readonly send: SendCommand;

  constructor(client: BunRedisClient) {
    if (client === null || typeof client !== "object") {
      throw new TypeError("client must be a Bun RedisClient instance");
    }
    this.send = (command, args) => client.send(command, args, { buffer: true });
  }

  async runScript(
    script: ScriptText,
    keys: readonly KeyName[],
    args: readonly ScriptArgument[],
  ): Promise<unknown> {
    const command = [keys.length, ...keys, ...args.map(toClientArgument)];
    try {
      return await this.send("EVALSHA", [scriptSha(script), ...command]);
    } catch (error) {
      if (isNoScriptError(error)) {
        return await this.send("EVAL", [script, ...command]);
      }
      throw error;
    }
  }

  async *scanIter(match: string): AsyncIterable<KeyName> {
    let cursor = "0";
    do {
      // The reply is [cursor, keys of the page] as text or bytes.
      const [next, keys] = (await this.send("SCAN", [cursor, "MATCH", match])) as [
        string | Uint8Array,
        (string | Uint8Array)[],
      ];
      for (const key of keys) {
        yield decodeKeyName(key);
      }
      cursor = next.toString();
    } while (cursor !== "0");
  }

  async delete(...keys: KeyName[]): Promise<number> {
    return (await this.send("DEL", keys)) as number;
  }

  async unlink(...keys: KeyName[]): Promise<number> {
    return (await this.send("UNLINK", keys)) as number;
  }

  async scard(key: KeyName): Promise<number> {
    return (await this.send("SCARD", [key])) as number;
  }

  async zcard(key: KeyName): Promise<number> {
    return (await this.send("ZCARD", [key])) as number;
  }
}

export function createBunRedisAdapter(client: BunRedisClient): BunRedisAdapter {
  return new BunRedisAdapter(client);
}
