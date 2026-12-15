/**
 * Per-call sub-key hashing — port of Python `hashing.py`.
 *
 * Pure: no Redis IO. The fingerprint is the explicit cache name plus the
 * JSON-encoded arguments after exclude paths are applied; runtime source is
 * not part of it. Hashers are stateless and shareable.
 */

import { createFingerprintHash, b64digest } from "./fingerprint.ts";

export type HashAlgorithm = "md5" | "sha1" | "sha256" | "sha512";
export type DigestEncoding = "hex" | "base64";

export type ExcludePath = readonly (string | number)[];
export type Excludes = readonly ExcludePath[];

export interface Hasher {
  calcHash(name: string, args: readonly unknown[]): string;
}

export interface JsonHasherOptions {
  algorithm?: HashAlgorithm;
  digest?: DigestEncoding;
}

const HASH_ALGORITHMS: readonly HashAlgorithm[] = [
  "md5",
  "sha1",
  "sha256",
  "sha512",
];

export function encodeJsonArgs(args: readonly unknown[]): string {
  const encoded = JSON.stringify(args);
  if (encoded === undefined) {
    throw new TypeError("Failed to encode cache arguments as JSON");
  }
  return encoded;
}

export function validateExcludes(excludes: Excludes): void {
  if (!Array.isArray(excludes)) {
    throw new TypeError("excludes must be an array of paths");
  }
  for (const path of excludes) {
    if (!Array.isArray(path) || path.length === 0) {
      throw new TypeError("each exclude path must be a non-empty array");
    }
    for (const segment of path) {
      if (typeof segment === "number") {
        if (!Number.isInteger(segment) || segment < 0) {
          throw new TypeError(
            "exclude path index must be a non-negative integer",
          );
        }
      } else if (typeof segment !== "string") {
        throw new TypeError(
          "exclude path segments must be strings or non-negative integers",
        );
      }
    }
  }
}

function filterValue(value: unknown, paths: readonly ExcludePath[]): unknown {
  if (paths.length === 0) return value;

  const remove = new Set<string | number>();
  const children = new Map<string | number, ExcludePath[]>();
  for (const path of paths) {
    const head = path[0]!;
    const tail = path.slice(1);
    if (tail.length === 0) {
      remove.add(head);
    } else {
      const list = children.get(head);
      if (list) list.push(tail);
      else children.set(head, [tail]);
    }
  }

  if (Array.isArray(value)) {
    let changed = false;
    const out: unknown[] = [];
    for (let i = 0; i < value.length; i++) {
      if (remove.has(i)) {
        changed = true;
        continue;
      }
      const childPaths = children.get(i);
      if (childPaths) {
        const filtered = filterValue(value[i], childPaths);
        if (filtered !== value[i]) changed = true;
        out.push(filtered);
      } else {
        out.push(value[i]);
      }
    }
    return changed ? out : value;
  }

  if (value !== null && typeof value === "object") {
    const source = value as Record<string, unknown>;
    const keys = Object.keys(source);
    const relevant = keys.some((key) => remove.has(key) || children.has(key));
    if (!relevant) return value;
    const out = Object.create(Object.getPrototypeOf(value)) as Record<
      string,
      unknown
    >;
    for (const key of keys) {
      if (remove.has(key)) continue;
      const childPaths = children.get(key);
      out[key] = childPaths
        ? filterValue(source[key], childPaths)
        : source[key];
    }
    return out;
  }

  return value;
}

export function applyExcludes(
  args: readonly unknown[],
  excludes?: Excludes,
): readonly unknown[] {
  if (!excludes || excludes.length === 0) return args;
  return filterValue(args, excludes) as readonly unknown[];
}

export class JsonHasher implements Hasher {
  readonly algorithm: HashAlgorithm;
  readonly digestEncoding: DigestEncoding;

  constructor(options: JsonHasherOptions = {}) {
    const algorithm = options.algorithm ?? "sha256";
    const digestEncoding = options.digest ?? "hex";
    if (!HASH_ALGORITHMS.includes(algorithm)) {
      throw new TypeError(`Unsupported hash algorithm: ${String(algorithm)}`);
    }
    if (digestEncoding !== "hex" && digestEncoding !== "base64") {
      throw new TypeError(
        `Unsupported digest encoding: ${String(digestEncoding)}`,
      );
    }
    this.algorithm = algorithm;
    this.digestEncoding = digestEncoding;
  }

  calcHash(name: string, args: readonly unknown[]): string {
    const hash = createFingerprintHash(this.algorithm, name);
    hash.update(encodeJsonArgs(args), "utf8");
    return this.digestEncoding === "hex" ? hash.digest("hex") : b64digest(hash);
  }
}
