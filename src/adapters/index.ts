/**
 * Client-library adapters — port of Python `adapters/` package.
 *
 * The core is client-agnostic: wrap the supplied client into the
 * family-matching adapter (node-redis / ioredis / valkey-glide / Bun …),
 * memoized per client. Runtime difference between Bun and Node.js lives here
 * if any; application code only uses standard `node:*` and Web APIs.
 */

import type { ScriptArgument, ScriptText } from "../scripts.ts";

export type KeyName = string;

export interface AsyncAdapter {
  /**
   * Whether script replies reach the policy undecoded. An adapter that cannot
   * promise it would corrupt a binary cache value into a wrong cache hit, so
   * the policy refuses to write one through it.
   */
  readonly binarySafe: boolean;
  runScript(
    script: ScriptText,
    keys: readonly KeyName[],
    args: readonly ScriptArgument[],
  ): Promise<unknown>;
  scanIter(match: string): AsyncIterable<KeyName>;
  delete(...keys: KeyName[]): Promise<number>;
  unlink(...keys: KeyName[]): Promise<number>;
  scard(key: KeyName): Promise<number>;
  zcard(key: KeyName): Promise<number>;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function normalizeValueReply(reply: unknown): Uint8Array | null {
  if (reply === null || reply === undefined) return null;
  if (typeof reply === "string") return textEncoder.encode(reply);
  if (reply instanceof Uint8Array) return reply;
  throw new TypeError(`Unexpected reply type from cache read: ${typeof reply}`);
}

export function decodeKeyName(key: string | Uint8Array): string {
  return typeof key === "string" ? key : textDecoder.decode(key);
}
