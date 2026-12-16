/**
 * Client-family dispatch — port of Python `adapters/__init__.py`.
 *
 * Registry of supported client families. Each family is registered only if
 * its client package is actually importable (dynamic `import()`, failure =
 * not installed — exactly the Python `try: import redis / except ImportError`
 * idiom). Matching is done by the family's probe over the loaded module:
 * families whose client classes are exported use `instanceof` (Python-parity
 * accuracy); node-redis keeps a structural probe because its pool/factory
 * objects do not expose stable exported classes. ioredis additionally accepts
 * a structural match, since a project can easily end up with two installed
 * copies of it and an instance of the other copy fails `instanceof`. Bun's
 * built-in client is matched the same way, through the `bun` module, which
 * only Bun can import.
 *
 * The core never imports a client package at module scope — imports happen
 * only here, lazily, on the first `createAdapter` call. A family's package is
 * only loaded when the client already has the methods every instance of that
 * family has (the hint), so a node-redis user never loads the native
 * valkey-glide binding. Every supported client package that is one must be
 * declared as an OPTIONAL peerDependency so npm does not force-install it.
 */

import type { AsyncAdapter } from "./index.ts";
import { createNodeRedisAdapter, type NodeRedisClient } from "./node-redis.ts";
import { createIORedisAdapter, type IORedisClient } from "./ioredis.ts";
import { createValkeyGlideAdapter, type ValkeyGlideClient } from "./valkey-glide.ts";
import { createBunRedisAdapter, type BunRedisClient } from "./bun-redis.ts";

export type Client = NodeRedisClient | IORedisClient | ValkeyGlideClient | BunRedisClient;

export type ClientFamily = "node-redis" | "ioredis" | "valkey-glide" | "bun";

/** Shape of the classes a client module may export. */
interface ClientClass {
  prototype: object;
}

interface BunModule {
  RedisClient?: ClientClass;
}

interface IORedisModule {
  Redis?: ClientClass;
  Cluster?: ClientClass;
}

interface ValkeyGlideModule {
  GlideClient?: ClientClass;
  GlideClusterClient?: ClientClass;
  Script: new (code: string) => object;
  Decoder: { Bytes: number };
  ClusterScanCursor?: new () => { isFinished(): boolean };
}

interface FamilySpec {
  name: ClientFamily;
  /** Import specifier of the client package; import failure = not installed. */
  specifier: string;
  /** Cheap necessary condition over the client's shape, checked before importing. */
  hint(client: unknown): boolean;
  /** Match a client against the loaded module (classes) or its shape. */
  matches(client: unknown, module: unknown): boolean;
  create(client: unknown, module: unknown): AsyncAdapter;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}

function hasFunction(value: Record<string, unknown>, key: string): boolean {
  return typeof value[key] === "function";
}

function hasFunctions(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return keys.every((key) => hasFunction(value, key));
}

function instanceOf(value: unknown, Class: unknown): boolean {
  return typeof Class === "function" && value instanceof (Class as abstract new () => unknown);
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

/** Structural probe for ioredis, its `callBuffer` escape hatch being the sentinel. */
function isIORedisShape(client: unknown): client is IORedisClient {
  return (
    isObject(client) && hasFunctions(client, ["callBuffer", "del", "unlink", "zcard", "scard"])
  );
}

function createIORedis(client: unknown, module: IORedisModule): AsyncAdapter {
  return createIORedisAdapter(client as IORedisClient, instanceOf(client, module.Cluster));
}

function createValkeyGlide(client: unknown, module: ValkeyGlideModule): AsyncAdapter {
  return createValkeyGlideAdapter(client as ValkeyGlideClient, {
    Script: module.Script,
    Decoder: module.Decoder,
    ClusterScanCursor: instanceOf(client, module.GlideClusterClient)
      ? module.ClusterScanCursor
      : undefined,
  });
}

const FAMILIES: FamilySpec[] = [
  {
    name: "node-redis",
    specifier: "redis",
    hint: (client) => isObject(client) && hasFunctions(client, ["eval", "zCard", "sCard"]),
    matches: (client) => isNodeRedisClient(client),
    create: (client) => createNodeRedisAdapter(client as NodeRedisClient),
  },
  {
    name: "ioredis",
    specifier: "ioredis",
    hint: (client) => isObject(client) && hasFunctions(client, ["callBuffer", "zcard", "scard"]),
    matches: (client, module) => {
      const { Redis, Cluster } = module as IORedisModule;
      return instanceOf(client, Redis) || instanceOf(client, Cluster) || isIORedisShape(client);
    },
    create: (client, module) => createIORedis(client as IORedisClient, module as IORedisModule),
  },
  {
    name: "valkey-glide",
    specifier: "@valkey/valkey-glide",
    hint: (client) => isObject(client) && hasFunction(client, "invokeScript"),
    matches: (client, module) => {
      const { GlideClient, GlideClusterClient } = module as ValkeyGlideModule;
      return instanceOf(client, GlideClient) || instanceOf(client, GlideClusterClient);
    },
    create: (client, module) =>
      createValkeyGlide(client as ValkeyGlideClient, module as ValkeyGlideModule),
  },
  {
    // Built into the Bun runtime: `import("bun")` fails everywhere else, which
    // is the same "not installed" as a missing npm package.
    name: "bun",
    specifier: "bun",
    hint: (client) =>
      isObject(client) && hasFunctions(client, ["send", "close"]) && "onclose" in client,
    matches: (client, module) => instanceOf(client, (module as BunModule).RedisClient),
    create: (client) => createBunRedisAdapter(client as BunRedisClient),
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
export async function createAdapter(client: unknown, family?: ClientFamily): Promise<AsyncAdapter> {
  if (family !== undefined) {
    const spec = await specFor(family);
    const installed = await loadModule(spec.specifier);
    if (installed === null) {
      throw new TypeError(
        `Client family "${family}" requires the "${spec.specifier}" module, which is not available`,
      );
    }
    if (!spec.matches(client, installed)) {
      throw new TypeError(`Client does not match the declared family "${family}"`);
    }
    return spec.create(client, installed);
  }

  if (client === null || client === undefined) {
    throw new TypeError(`The cache requires a client instance or factory, got ${client}`);
  }

  let hit: FamilySpec | undefined;
  for (const spec of FAMILIES) {
    if (!spec.hint(client)) continue;
    const module_ = await loadModule(spec.specifier);
    if (module_ === null) continue;
    if (spec.matches(client, module_)) {
      if (hit !== undefined) {
        throw new TypeError(
          `Client matches multiple families (${hit.name}, ${spec.name}); ` +
            `pass an explicit "family" option to disambiguate`,
        );
      }
      hit = spec;
    }
  }

  if (hit === undefined) {
    // The hint is no evidence of what is installed: list every family whose
    // package loads, so the user is told what the client could have been.
    const installed: string[] = [];
    for (const spec of FAMILIES) {
      if ((await loadModule(spec.specifier)) !== null) installed.push(spec.name);
    }
    throw unsupportedError(client, installed);
  }
  return hit.create(client, await loadModule(hit.specifier));
}
