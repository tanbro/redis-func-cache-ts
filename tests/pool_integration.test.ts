import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createClientPool } from "redis";
import { FuncCache, lruMultiplePolicy } from "../src/index.ts";
import { startRedisServer, type RedisServer } from "./_redis_server.ts";

describe("integration: node-redis client pool", () => {
  let server: RedisServer;
  let pool: ReturnType<typeof createClientPool>;

  beforeAll(async () => {
    server = await startRedisServer();
    pool = createClientPool({ url: server.url }, { minimum: 1, maximum: 4 });
    pool.on("error", () => {});
    await pool.connect();
  });

  afterAll(async () => {
    if (pool) await pool.close();
    if (server) await server.stop();
  });

  it("caches and runs maintenance through a pooled client", async () => {
    const cache = await FuncCache.create({
      client: pool,
      prefix: "pool:",
      policy: lruMultiplePolicy,
    });
    let runs = 0;
    const a = cache.wrap("pool:a", async (x: number) => {
      runs += 1;
      return x * 2;
    });
    const b = cache.wrap("pool:b", async (x: number) => x + 1);
    expect(await a(3)).toBe(6);
    expect(await a(3)).toBe(6);
    expect(runs).toBe(1);
    expect(await b(4)).toBe(5);
    expect(await cache.getSize()).toBe(2);
    expect(await cache.vacuum()).toBe(0);
    expect(await cache.purge(1)).toBe(4);
    expect(await cache.getSize()).toBe(0);
  });

  it("connects lazily through a factory returning a pooled client", async () => {
    const lazyPool = createClientPool({ url: server.url }, { minimum: 1, maximum: 4 });
    lazyPool.on("error", () => {});
    try {
      const cache = await FuncCache.create({
        factory: async () => {
          if (!lazyPool.isOpen) await lazyPool.connect();
          return lazyPool;
        },
        prefix: "pool-factory:",
      });
      expect(lazyPool.isOpen).toBe(false);
      let runs = 0;
      const wrapped = cache.wrap("factory-fn", async (x: number) => {
        runs += 1;
        return x * 3;
      });
      expect(await wrapped(2)).toBe(6);
      expect(await wrapped(2)).toBe(6);
      expect(runs).toBe(1);
      expect(lazyPool.isOpen).toBe(true);
      expect(await cache.purge()).toBeGreaterThan(0);
    } finally {
      if (lazyPool.isOpen) await lazyPool.close();
    }
  });
});
