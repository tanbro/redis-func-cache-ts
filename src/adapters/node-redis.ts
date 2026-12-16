/**
 * Adapter for the `redis` package (node-redis v4+), created internally by
 * `adapters/create.ts` from a user-supplied client or client factory.
 *
 * Accepts a single client, a cluster client, or a `createClientPool()` pool
 * (its command surface is client-like; scanning falls back to page-by-page
 * `scan()` where the pool has no `scanIterator`). The adapter assumes the
 * caller has connected the client and never connects or checks connection
 * state itself. Commands run through EVALSHA with an EVAL retry on NOSCRIPT.
 * Client errors propagate unchanged.
 */

import { decodeKeyName, type AsyncAdapter, type KeyName } from "./index.ts";
import type { ScriptArgument, ScriptText } from "../scripts.ts";
import { isNoScriptError, scriptSha, toClientArgument } from "./shared.ts";

export interface NodeRedisScanReply {
  cursor: string | number | Uint8Array;
  keys: readonly (string | Uint8Array)[];
}

export interface NodeRedisClient {
  eval: (...args: any[]) => Promise<unknown>;
  evalSha: (...args: any[]) => Promise<unknown>;
  scanIterator?: (
    ...args: any[]
  ) => AsyncIterable<readonly (string | Uint8Array)[] | string | Uint8Array>;
  scan?: (...args: any[]) => Promise<NodeRedisScanReply>;
  readonly masters?: readonly unknown[];
  nodeClient?: (node: any) => Promise<Pick<NodeRedisClient, "scan" | "scanIterator">>;
  del: (keys: string[]) => Promise<number>;
  unlink: (keys: string[]) => Promise<number>;
  zCard: (key: string) => Promise<number>;
  sCard: (key: string) => Promise<number>;
}

export class NodeRedisAdapter implements AsyncAdapter {
  readonly binarySafe = true;
  private readonly client: NodeRedisClient;

  constructor(client: NodeRedisClient) {
    if (client === null || typeof client !== "object") {
      throw new TypeError("client must be a node-redis client or pool instance");
    }
    if (typeof client.scanIterator !== "function" && typeof client.scan !== "function") {
      throw new TypeError("client must provide scanIterator() or scan()");
    }
    this.client = client;
  }

  async runScript(
    script: ScriptText,
    keys: readonly KeyName[],
    args: readonly ScriptArgument[],
  ): Promise<unknown> {
    const options = {
      keys: [...keys],
      arguments: args.map(toClientArgument),
    };
    try {
      return await this.client.evalSha(scriptSha(script), options);
    } catch (error) {
      if (isNoScriptError(error)) {
        return await this.client.eval(script, options);
      }
      throw error;
    }
  }

  private async *scanNode(
    node: Pick<NodeRedisClient, "scan" | "scanIterator">,
    match: string,
  ): AsyncIterable<KeyName> {
    if (typeof node.scanIterator === "function") {
      for await (const chunk of node.scanIterator({ MATCH: match })) {
        if (typeof chunk === "string" || chunk instanceof Uint8Array) {
          yield decodeKeyName(chunk);
        } else {
          for (const key of chunk) {
            yield decodeKeyName(key);
          }
        }
      }
      return;
    }
    if (typeof node.scan !== "function") {
      throw new TypeError("client must provide scanIterator() or scan()");
    }
    let cursor = "0";
    do {
      const reply = await node.scan(cursor, { MATCH: match });
      for (const key of reply.keys) {
        yield decodeKeyName(key);
      }
      cursor =
        typeof reply.cursor === "string"
          ? reply.cursor
          : typeof reply.cursor === "number"
            ? String(reply.cursor)
            : new TextDecoder().decode(reply.cursor);
    } while (cursor !== "0");
  }

  async *scanIter(match: string): AsyncIterable<KeyName> {
    const { masters, nodeClient, scanIterator } = this.client;
    // Older cluster clients expose SCAN as a command routed to a single node.
    if (scanIterator === undefined && masters !== undefined && nodeClient !== undefined) {
      for (const master of masters) {
        yield* this.scanNode(await nodeClient.call(this.client, master), match);
      }
      return;
    }
    yield* this.scanNode(this.client, match);
  }

  async delete(...keys: KeyName[]): Promise<number> {
    return this.client.del([...keys]);
  }

  async unlink(...keys: KeyName[]): Promise<number> {
    return this.client.unlink([...keys]);
  }

  async scard(key: KeyName): Promise<number> {
    return this.client.sCard(key);
  }

  async zcard(key: KeyName): Promise<number> {
    return this.client.zCard(key);
  }
}

export function createNodeRedisAdapter(client: NodeRedisClient): NodeRedisAdapter {
  return new NodeRedisAdapter(client);
}
