/// <reference types="bun-types" />
import type { Client } from "../src/index.ts";
import { type Redis as RedisClient, type Cluster } from "ioredis";
import type { GlideClient, GlideClusterClient } from "@valkey/valkey-glide";
import type { createClient, createCluster } from "redis";
import type { RedisClient as BunRedisClient } from "bun";

// Real client types must be accepted by the public `Client` union without casts.
export function acceptsClients(
  nodeRedis: ReturnType<typeof createClient>,
  nodeRedisCluster: ReturnType<typeof createCluster>,
  ioredis: RedisClient,
  ioredisCluster: Cluster,
  glide: GlideClient,
  glideCluster: GlideClusterClient,
  bunRedis: BunRedisClient,
): Client[] {
  return [nodeRedis, nodeRedisCluster, ioredis, ioredisCluster, glide, glideCluster, bunRedis];
}
