/**
 * Helpers shared by the client-family adapters — not part of the public
 * `AsyncAdapter` contract.
 */

import { createHash } from "node:crypto";
import { Buffer } from "node:buffer";
import type { ScriptArgument, ScriptText } from "../scripts.ts";

/**
 * Copy a script argument into a `Buffer` the client packages accept as a
 * binary value (shares nothing with the caller's bytes).
 */
export function toClientArgument(arg: ScriptArgument): string | Buffer {
  if (typeof arg === "string") return arg;
  return Buffer.from(arg.buffer, arg.byteOffset, arg.byteLength);
}

/**
 * Whether a rejected command is the server's `NOSCRIPT` reply, meaning the
 * cached SHA must be replaced by a full `EVAL`. Errors are matched by message
 * prefix rather than class: each client package has its own error class, and
 * in a cluster the script may be missing on the node a slot moved to.
 */
export function isNoScriptError(error: unknown): boolean {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "object" && error !== null && "message" in error
        ? (error as { message: unknown }).message
        : undefined;
  return typeof message === "string" && message.startsWith("NOSCRIPT");
}

const scriptShas = new Map<ScriptText, string>();

/** SHA-1 digest the server uses to address a loaded script. */
export function scriptSha(script: ScriptText): string {
  let sha = scriptShas.get(script);
  if (sha === undefined) {
    sha = createHash("sha1").update(script, "utf8").digest("hex");
    scriptShas.set(script, sha);
  }
  return sha;
}
