/**
 * Adapter for the `ioredis` package (v5+), created internally by
 * `adapters/create.ts` from a user-supplied client.
 *
 * One adapter serves both topologies, which share the package and the command
 * surface: a standalone `Redis` client and a `Cluster` client. Two cluster
 * differences are reconciled here:
 *
 * - `SCAN` on a `Cluster` reaches a single node only, so scanning visits every
 *   node returned by `nodes("master")` in turn.
 * - multi-key `DEL`/`UNLINK` are sent as one command, which the server rejects
 *   with CROSSSLOT when the keys map to different hash slots — so keys are
 *   grouped by slot first and one command is sent per group.
 *
 * Replies are read through `callBuffer`, whatever the client's options say:
 * the plain commands decode bulk strings as UTF-8 and silently corrupt binary
 * cache values. Commands run through EVALSHA with an
 * EVAL retry on NOSCRIPT (in a cluster the script is loaded per node, so the
 * retry is routine). The adapter assumes the caller has connected the client
 * and never connects or checks connection state itself. Client errors
 * propagate unchanged.
 */

import { decodeKeyName, type AsyncAdapter, type KeyName } from "./index.ts";
import type { ScriptArgument, ScriptText } from "../scripts.ts";
import { isNoScriptError, scriptSha, toClientArgument } from "./shared.ts";

/** The part of a connection the adapter sends commands through. */
interface IORedisCommands {
  /** Sends a raw command and returns the reply undecoded (bulk strings as bytes). */
  callBuffer(command: string, args: (string | Buffer | number)[]): Promise<unknown>;
  del(keys: string[]): Promise<number>;
  unlink(keys: string[]): Promise<number>;
  zcard(key: string): Promise<number>;
  scard(key: string): Promise<number>;
}

export type IORedisStandaloneClient = IORedisCommands;

export interface IORedisClusterClient extends IORedisCommands {
  /** One connection per master node, which `SCAN` must visit in turn. */
  nodes(role: "master"): IORedisCommands[];
}

export type IORedisClient = IORedisStandaloneClient | IORedisClusterClient;

// CRC16-CCITT (XMODEM), the polynomial Redis Cluster hashes keys with.
const CRC16_TABLE = new Uint16Array(
  Array.from({ length: 256 }, (_, i) => {
    let crc = i << 8;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc & 0x8000) !== 0 ? (crc << 1) ^ 0x1021 : crc << 1;
    }
    return crc & 0xffff;
  }),
);

/**
 * Hash slot of a key, by the server's rule: only the first `{tag}` with a
 * non-empty body is hashed, otherwise the whole key.
 */
export function keySlot(key: string): number {
  const start = key.indexOf("{");
  const end = start === -1 ? -1 : key.indexOf("}", start + 1);
  const hashed = end > start + 1 ? key.slice(start + 1, end) : key;
  let crc = 0;
  for (const byte of Buffer.from(hashed, "utf8")) {
    crc = ((crc << 8) & 0xffff) ^ CRC16_TABLE[((crc >> 8) ^ byte) & 0xff]!;
  }
  return crc & 0x3fff;
}

function groupBySlot(keys: readonly string[]): string[][] {
  const groups = new Map<number, string[]>();
  for (const key of keys) {
    const slot = keySlot(key);
    const group = groups.get(slot);
    if (group === undefined) groups.set(slot, [key]);
    else group.push(key);
  }
  return [...groups.values()];
}

export class IORedisAdapter implements AsyncAdapter {
  readonly binarySafe = true;
  private readonly client: IORedisClient;
  private readonly cluster: boolean;

  constructor(client: IORedisClient, cluster: boolean) {
    if (client === null || typeof client !== "object") {
      throw new TypeError("client must be an ioredis client or cluster instance");
    }
    this.client = client;
    this.cluster = cluster;
  }

  async runScript(
    script: ScriptText,
    keys: readonly KeyName[],
    args: readonly ScriptArgument[],
  ): Promise<unknown> {
    const command = [keys.length, ...keys, ...args.map(toClientArgument)];
    try {
      return await this.client.callBuffer("EVALSHA", [scriptSha(script), ...command]);
    } catch (error) {
      if (isNoScriptError(error)) {
        return await this.client.callBuffer("EVAL", [script, ...command]);
      }
      throw error;
    }
  }

  private async *scanNode(node: IORedisCommands, match: string): AsyncIterable<KeyName> {
    let cursor = "0";
    do {
      // The reply is [cursor, keys of the page], bulk strings as bytes.
      const [next, keys] = (await node.callBuffer("SCAN", [cursor, "MATCH", match])) as [
        string | Buffer,
        Buffer[],
      ];
      for (const key of keys) {
        yield decodeKeyName(key);
      }
      cursor = next.toString();
    } while (cursor !== "0");
  }

  async *scanIter(match: string): AsyncIterable<KeyName> {
    if (this.cluster) {
      for (const node of (this.client as IORedisClusterClient).nodes("master")) {
        yield* this.scanNode(node, match);
      }
      return;
    }
    yield* this.scanNode(this.client as IORedisStandaloneClient, match);
  }

  private async removeAll(command: "del" | "unlink", keys: readonly KeyName[]): Promise<number> {
    if (keys.length === 0) return 0;
    if (!this.cluster) {
      return await this.client[command]([...keys]);
    }
    // One command per slot; the group's first key decides the node it goes to.
    const removed = await Promise.all(
      groupBySlot(keys).map((group) => this.client[command](group)),
    );
    return removed.reduce((total, count) => total + count, 0);
  }

  async delete(...keys: KeyName[]): Promise<number> {
    return await this.removeAll("del", keys);
  }

  async unlink(...keys: KeyName[]): Promise<number> {
    return await this.removeAll("unlink", keys);
  }

  async scard(key: KeyName): Promise<number> {
    return await this.client.scard(key);
  }

  async zcard(key: KeyName): Promise<number> {
    return await this.client.zcard(key);
  }
}

export function createIORedisAdapter(client: IORedisClient, cluster: boolean): IORedisAdapter {
  return new IORedisAdapter(client, cluster);
}
