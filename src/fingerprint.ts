/**
 * Fingerprints — the TS counterpart of Python `fingerprint.py`.
 *
 * The explicit cache name passed by the caller is the whole function
 * identity. Runtime source text is deliberately excluded: bundling and
 * minification change it, and identical source can close over different
 * values. Callers use a new name when cached results become incompatible.
 */

import { createHash, type Hash } from "node:crypto";

export function createFingerprintHash(algorithm: string, name: string): Hash {
  return createHash(algorithm).update(name, "utf8").update("\0", "utf8");
}

export function b64digest(hash: Hash): string {
  return hash.digest("base64").replace(/=+$/, "");
}
