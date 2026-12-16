/**
 * Client-family dispatch — port of Python `adapters/__init__.py`.
 *
 * Registry of supported client families. Each family is registered only if
 * its client package is actually importable (dynamic `import()`, failure =
 * not installed — exactly the Python `try: import redis / except ImportError`
 * idiom). Matching is done by the family's probe over the loaded module;
 * families whose client classes are exported use `instanceof` (Python-parity
 * accuracy); node-redis keeps a structural probe because its pool/factory
 * objects do not expose stable exported classes.
 *
 * The core never imports a client package at module scope — imports happen
 * only here, lazily, on the first `resolveAdapter` call. All supported
 * client packages must be declared as OPTIONAL peerDependencies so npm does
 * not force-install them.
 */

import type { AsyncAdapter } from "./index.ts";
import { createNodeRedisAdapter, type NodeRedisClient } from "./node-redis.ts";

export type Client = NodeRedisClient;

export type ClientFamily = "node-redis";

interface FamilySpec {
  name: ClientFamily;
  /** Import specifier of the client package; import failure = not installed. */
  specifier: string;
  /** Match a client against the loaded module (classes) or its shape. */
  matches(client: unknown): boolean;
  create(client: unknown): AsyncAdapter;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}

function hasFunction(value: Record<string, unknown>, key: string): boolean {
  return typeof value[key] === "function";
}

/** Structural probe for node-redis. `zCard`/`sCard` (camelCase) are the
 * family sentinels — ioredis uses lowercase and would not match. */
function isNodeRedisClient(client: unknown): client is NodeRedisClient {
  if (!isObject(client)) return false;
  return (
    hasFunction(client, "eval") &&
    hasFunction(client, "evalSha") &&
    hasFunction(client, "del") &&
    hasFunction(client, "unlink") &&
    hasFunction(client, "zCard") &&
    hasFunction(client, "sCard") &&
    (hasFunction(client, "scanIterator") || hasFunction(client, "scan"))
  );
}

const FAMILIES: FamilySpec[] = [
  {
    name: "node-redis",
    specifier: "redis",
    matches: isNodeRedisClient,
    create: (client) => createNodeRedisAdapter(client as NodeRedisClient),
  },
];

const moduleCache = new Map<string, Promise<unknown>>();

/** Dynamically import a family's package; resolves to null when not installed. */
async function loadModule(specifier: string): Promise<unknown | null> {
  let pending = moduleCache.get(specifier);
  if (pending === undefined) {
    pending = import(specifier).catch(() => null);
    moduleCache.set(specifier, pending);
  }
  return pending;
}

async function specFor(family: ClientFamily): Promise<FamilySpec> {
  const spec = FAMILIES.find((f) => f.name === family);
  if (spec === undefined) {
    throw new TypeError(`Unknown client family: ${family}`);
  }
  return spec;
}

function unsupportedError(client: unknown, installed: string[]): TypeError {
  const type = client === null ? "null" : typeof client;
  return new TypeError(
    `Unsupported client type: ${type}. ` +
      `Supported client families: ${installed.length > 0 ? installed.join(", ") : "none installed"}. ` +
      `Install the matching client package or pass an explicit "family" option.`,
  );
}

/**
 * Wrap a user-supplied client into the family-matching adapter.
 *
 * @param client - the client instance (already connected; never connected here)
 * @param family - explicit family, skipping detection; still verified by the
 *   family's probe so a mismatched client fails loudly instead of silently.
 */
export async function resolveAdapter(
  client: unknown,
  family?: ClientFamily,
): Promise<AsyncAdapter> {
  if (family !== undefined) {
    const spec = await specFor(family);
    const installed = await loadModule(spec.specifier);
    if (installed === null) {
      throw new TypeError(
        `Client family "${family}" requires the "${spec.specifier}" package, which is not installed`,
      );
    }
    if (!spec.matches(client)) {
      throw new TypeError(`Client does not match the declared family "${family}"`);
    }
    return spec.create(client);
  }

  if (client === null || client === undefined) {
    throw new TypeError(`The cache requires a client instance or factory, got ${client}`);
  }

  const hits: FamilySpec[] = [];
  const installed: string[] = [];
  for (const spec of FAMILIES) {
    const module_ = await loadModule(spec.specifier);
    if (module_ === null) continue;
    installed.push(spec.name);
    if (spec.matches(client)) hits.push(spec);
  }

  if (hits.length > 1) {
    throw new TypeError(
      `Client matches multiple families (${hits.map((h) => h.name).join(", ")}); ` +
        `pass an explicit "family" option to disambiguate`,
    );
  }
  const [hit] = hits;
  if (hit === undefined) {
    throw unsupportedError(client, installed);
  }
  return hit.create(client);
}
