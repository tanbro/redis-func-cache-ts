import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createCluster } from "redis";
import { FuncCache, lruClusterMultiplePolicy, lruClusterPolicy } from "../src/index.ts";
import { createNodeRedisAdapter, type NodeRedisAdapter } from "../src/adapters/node-redis.ts";
import { startRedisCluster, type RedisClusterServer } from "./_redis_server.ts";
import { sleep } from "./_process.ts";

describe("integration: three-node redis cluster", () => {
  let server: RedisClusterServer;
  let client: ReturnType<typeof createCluster>;
  let adapter: NodeRedisAdapter;
  let rootPrefix: string;

  beforeAll(async () => {
    server = await startRedisCluster();
    client = createCluster({
      rootNodes: server.nodeUrls.map((url) => ({ url })),
    });
    client.on("error", () => {});
    await client.connect();
    adapter = createNodeRedisAdapter(client);
    rootPrefix = `cl:${Date.now()}:${Math.random().toString(36).slice(2)}:`;
  });

  afterAll(async () => {
    if (client) await client.quit();
    if (server) await server.stop();
  });

  it("runs cluster single keying with same-slot key pairs", async () => {
    const cache = new FuncCache({
      adapter,
      prefix: `${rootPrefix}single:`,
      policy: lruClusterPolicy,
    });
    let runs = 0;
    const wrapped = cache.wrap("cs", async (x: number) => {
      runs += 1;
      return x * 2;
    });
    expect(await wrapped(3)).toBe(6);
    expect(await wrapped(3)).toBe(6);
    expect(runs).toBe(1);
    expect(await cache.getSize()).toBe(1);
    expect(await cache.vacuum()).toBe(0);
    expect(await cache.purge()).toBeGreaterThan(0);
    expect(await cache.getSize()).toBe(0);
  });

  it("runs cluster multiple keying with scan, vacuum and batched purge", async () => {
    const cache = new FuncCache({
      adapter,
      prefix: `${rootPrefix}multiple:`,
      policy: lruClusterMultiplePolicy,
    });
    const runs = [0, 0];
    const a = cache.wrap("ca", async (x: number) => {
      runs[0] = (runs[0] ?? 0) + 1;
      return `a${x}`;
    });
    const b = cache.wrap("cb", async (x: number) => {
      runs[1] = (runs[1] ?? 0) + 1;
      return `b${x}`;
    });
    expect(await a(1)).toBe("a1");
    expect(await b(1)).toBe("b1");
    expect(await a(1)).toBe("a1");
    expect(await b(1)).toBe("b1");
    expect(runs).toEqual([1, 1]);
    expect(await cache.getSize()).toBe(2);
    expect(await cache.vacuum()).toBe(0);
    expect(await cache.purge(1)).toBe(4);
    expect(await cache.getSize()).toBe(0);
  });

  it("vacuums expired-field ghosts on the cluster", async () => {
    const cache = new FuncCache({
      adapter,
      prefix: `${rootPrefix}ghost:`,
      policy: lruClusterPolicy,
    });
    const [, valueKey] = cache.policy.calcKeyPair(cache.prefix, "ghost");
    let runs = 0;
    const wrapped = cache.wrap(
      "ghost",
      async (x: number) => {
        runs += 1;
        return x;
      },
      { ttl: 1 },
    );
    expect(await wrapped(5)).toBe(5);
    const deadline = Date.now() + 5000;
    while ((await client.hLen(valueKey)) > 0 && Date.now() < deadline) {
      await sleep(100);
    }
    expect(await client.hLen(valueKey)).toBe(0);
    expect(await cache.vacuum()).toBeGreaterThanOrEqual(1);
    expect(await cache.getSize()).toBe(0);
    expect(await wrapped(5)).toBe(5);
    expect(runs).toBe(2);
  });
});
