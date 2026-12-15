/**
 * node-redis adapter for the `redis` package (node-redis v6+).
 *
 * Explicit entry point: `createNodeRedisAdapter(client)` from
 * `redis-func-cache/adapters/node-redis`. The adapter assumes the caller has
 * connected the client; it never connects or checks connection state itself.
 * Commands run through EVALSHA with an EVAL retry on NOSCRIPT. Client errors
 * propagate unchanged.
 */

import { createHash } from "node:crypto";
import { Buffer } from "node:buffer";
import { decodeKeyName, type AsyncAdapter, type KeyName } from "./index.ts";
import type { ScriptArgument, ScriptText } from "../scripts.ts";

export interface NodeRedisClient {
  eval(
    script: string,
    options?: { keys?: string[]; arguments?: (string | Buffer)[] },
  ): Promise<unknown>;
  evalSha(
    sha1: string,
    options?: { keys?: string[]; arguments?: (string | Buffer)[] },
  ): Promise<unknown>;
  scanIterator(options?: {
    MATCH?: string;
  }): AsyncIterable<readonly (string | Uint8Array)[]>;
  del(keys: string[]): Promise<number>;
  unlink(keys: string[]): Promise<number>;
  zCard(key: string): Promise<number>;
  sCard(key: string): Promise<number>;
}

function toClientArgument(arg: ScriptArgument): string | Buffer {
  if (typeof arg === "string") return arg;
  return Buffer.from(arg.buffer, arg.byteOffset, arg.byteLength);
}

function isNoScriptError(error: unknown): boolean {
  if (error instanceof Error) return error.message.startsWith("NOSCRIPT");
  if (typeof error === "object" && error !== null && "message" in error) {
    const message = (error as { message: unknown }).message;
    return typeof message === "string" && message.startsWith("NOSCRIPT");
  }
  return false;
}

export class NodeRedisAdapter implements AsyncAdapter {
  private readonly client: NodeRedisClient;
  private readonly scriptShas = new Map<ScriptText, string>();

  constructor(client: NodeRedisClient) {
    if (client === null || typeof client !== "object") {
      throw new TypeError("client must be a node-redis client instance");
    }
    this.client = client;
  }

  private shaOf(script: ScriptText): string {
    let sha = this.scriptShas.get(script);
    if (sha === undefined) {
      sha = createHash("sha1").update(script, "utf8").digest("hex");
      this.scriptShas.set(script, sha);
    }
    return sha;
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
      return await this.client.evalSha(this.shaOf(script), options);
    } catch (error) {
      if (isNoScriptError(error)) {
        return await this.client.eval(script, options);
      }
      throw error;
    }
  }

  async *scanIter(match: string): AsyncIterable<KeyName> {
    for await (const keys of this.client.scanIterator({ MATCH: match })) {
      for (const key of keys) {
        yield decodeKeyName(key);
      }
    }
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

export function createNodeRedisAdapter(
  client: NodeRedisClient,
): NodeRedisAdapter {
  return new NodeRedisAdapter(client);
}
