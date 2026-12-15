/**
 * Client-family dispatch: the single place where a user-supplied client is
 * wrapped into the internal adapter. The core never imports a client library
 * at runtime; detection is by the client's command surface.
 */

import type { AsyncAdapter } from "./index.ts";
import { createNodeRedisAdapter, type NodeRedisClient } from "./node-redis.ts";

export type Client = NodeRedisClient;

function isNodeRedisClient(client: unknown): client is NodeRedisClient {
  if (client === null || typeof client !== "object") return false;
  const c = client as Partial<Record<string, unknown>>;
  return (
    typeof c.eval === "function" &&
    typeof c.evalSha === "function" &&
    typeof c.del === "function" &&
    typeof c.unlink === "function" &&
    typeof c.zCard === "function" &&
    typeof c.sCard === "function" &&
    (typeof c.scanIterator === "function" || typeof c.scan === "function")
  );
}

export function createAdapter(client: unknown): AsyncAdapter {
  if (isNodeRedisClient(client)) {
    return createNodeRedisAdapter(client);
  }
  if (client === null || client === undefined) {
    throw new TypeError("The cache requires a client instance, got null");
  }
  throw new TypeError(
    `Unsupported client type: ${typeof client}. Supported client families: node-redis (redis package).`,
  );
}
