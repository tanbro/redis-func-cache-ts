import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createClient } from "redis";
import {
  FuncCache,
  fifoPolicy,
  fifoTPolicy,
  gdsfPolicy,
  hyperbolicPolicy,
  lfuPolicy,
  lruTPolicy,
  lruTrPolicy,
  mruPolicy,
  rrPolicy,
  type FuncCacheOptions,
} from "../src/index.ts";
import {
  createNodeRedisAdapter,
  type NodeRedisAdapter,
} from "../src/adapters/node-redis.ts";
import { startRedisServer, type RedisServer } from "./_redis_server.ts";

describe("integration: eviction policies", () => {
  let server: RedisServer;
  let client: ReturnType<typeof createClient>;
  let adapter: NodeRedisAdapter;
  let rootPrefix: string;

  const makeCache = (
    suffix: string,
    options: Omit<Partial<FuncCacheOptions>, "adapter" | "prefix">,
  ): FuncCache =>
    new FuncCache({
      adapter,
      prefix: `${rootPrefix}${suffix}:`,
      ...options,
    });

  beforeAll(async () => {
    server = await startRedisServer();
    client = createClient({ url: server.url });
    client.on("error", () => {});
    await client.connect();
    adapter = createNodeRedisAdapter(client);
    rootPrefix = `pol:${Date.now()}:${Math.random().toString(36).slice(2)}:`;
  });

  afterAll(async () => {
    if (client) await client.quit();
    if (server) await server.stop();
  });

  function countingFn(runs: Map<number, number>) {
    return async (x: number) => {
      runs.set(x, (runs.get(x) ?? 0) + 1);
      return x;
    };
  }

  it("evicts lowest frequency under LFU", async () => {
    const cache = makeCache("lfu", { policy: lfuPolicy, maxsize: 2 });
    const runs = new Map<number, number>();
    const wrapped = cache.wrap("lfu", countingFn(runs));
    await wrapped(1);
    await wrapped(1);
    await wrapped(2);
    await wrapped(3);
    expect(await wrapped(1)).toBe(1);
    expect(runs.get(1)).toBe(1);
    expect(await wrapped(2)).toBe(2);
    expect(runs.get(2)).toBe(2);
  });

  it("evicts oldest insertion under FIFO regardless of reads", async () => {
    const cache = makeCache("fifo", { policy: fifoPolicy, maxsize: 2 });
    const runs = new Map<number, number>();
    const wrapped = cache.wrap("fifo", countingFn(runs));
    await wrapped(1);
    await wrapped(2);
    await wrapped(1);
    await wrapped(3);
    expect(await wrapped(2)).toBe(2);
    expect(runs.get(2)).toBe(1);
    expect(await wrapped(1)).toBe(1);
    expect(runs.get(1)).toBe(2);
  });

  it("evicts the most recently used entry under MRU", async () => {
    const cache = makeCache("mru", { policy: mruPolicy, maxsize: 2 });
    const runs = new Map<number, number>();
    const wrapped = cache.wrap("mru", countingFn(runs));
    await wrapped(1);
    await wrapped(2);
    await wrapped(3);
    expect(await wrapped(1)).toBe(1);
    expect(runs.get(1)).toBe(1);
    expect(await wrapped(2)).toBe(2);
    expect(runs.get(2)).toBe(2);
  });

  it("evicts a random entry under RR while keeping capacity", async () => {
    const cache = makeCache("rr", { policy: rrPolicy, maxsize: 2 });
    const runs = new Map<number, number>();
    const wrapped = cache.wrap("rr", countingFn(runs));
    await wrapped(1);
    await wrapped(2);
    await wrapped(3);
    expect(await cache.getSize()).toBe(2);
    await wrapped(1);
    await wrapped(2);
    await wrapped(3);
    const total = [...runs.values()].reduce((sum, n) => sum + n, 0);
    expect(total).toBeGreaterThanOrEqual(4);
    expect(await cache.getSize()).toBe(2);
  });

  it("scores GDSF by cost and validates the cost option", async () => {
    const cache = makeCache("gdsf", { policy: gdsfPolicy, maxsize: 2 });
    const runs = new Map<number, number>();
    const cheap = cache.wrap("cheap", countingFn(runs), { cost: 1 });
    const expensive = cache.wrap("expensive", countingFn(runs), { cost: 100 });
    await expensive(1);
    await cheap(2);
    const fill = cache.wrap("fill", countingFn(runs), { cost: 1 });
    await fill(3);
    expect(await expensive(1)).toBe(1);
    expect(runs.get(1)).toBe(1);
    expect(await cheap(2)).toBe(2);
    expect(runs.get(2)).toBe(2);

    const badCache = makeCache("gdsf-bad", { policy: gdsfPolicy });
    const bad = badCache.wrap("bad", async () => 1, { cost: 0 });
    await expect(bad()).rejects.toThrow(Error);
  });

  it("keeps frequently accessed entries under Hyperbolic", async () => {
    const cache = makeCache("hyperbolic", {
      policy: hyperbolicPolicy,
      maxsize: 2,
    });
    const runs = new Map<number, number>();
    const wrapped = cache.wrap("hyperbolic", countingFn(runs));
    await wrapped(1);
    await wrapped(1);
    await wrapped(2);
    await wrapped(3);
    expect(await wrapped(1)).toBe(1);
    expect(runs.get(1)).toBe(1);
    expect(await wrapped(2)).toBe(2);
    expect(runs.get(2)).toBe(2);
  });

  it("evicts by last access time under LRU-T", async () => {
    const cache = makeCache("lru-t", { policy: lruTPolicy, maxsize: 2 });
    const runs = new Map<number, number>();
    const wrapped = cache.wrap("lru-t", countingFn(runs));
    await wrapped(1);
    await Bun.sleep(5);
    await wrapped(2);
    await Bun.sleep(5);
    expect(await wrapped(1)).toBe(1);
    await Bun.sleep(5);
    await wrapped(3);
    expect(await wrapped(1)).toBe(1);
    expect(runs.get(1)).toBe(1);
    expect(await wrapped(2)).toBe(2);
    expect(runs.get(2)).toBe(2);
  });

  it("evicts by insertion time under FIFO-T", async () => {
    const cache = makeCache("fifo-t", { policy: fifoTPolicy, maxsize: 2 });
    const runs = new Map<number, number>();
    const wrapped = cache.wrap("fifo-t", countingFn(runs));
    await wrapped(1);
    await Bun.sleep(5);
    await wrapped(2);
    await Bun.sleep(5);
    await wrapped(1);
    await Bun.sleep(5);
    await wrapped(3);
    expect(await wrapped(2)).toBe(2);
    expect(runs.get(2)).toBe(1);
    expect(await wrapped(1)).toBe(1);
    expect(runs.get(1)).toBe(2);
  });

  it("supports random admission in LRU-TR via reject_p", async () => {
    const rejectAll = makeCache("lru-tr-reject", { policy: lruTrPolicy });
    let runs = 0;
    const rejecting = rejectAll.wrap(
      "reject-all",
      async (x: number) => {
        runs += 1;
        return x;
      },
      { reject_p: 1 },
    );
    await rejecting(1);
    await rejecting(1);
    expect(runs).toBe(2);
    expect(await rejectAll.getSize()).toBe(0);

    const admitAll = makeCache("lru-tr-admit", {
      policy: lruTrPolicy,
      maxsize: 2,
    });
    const counts = new Map<number, number>();
    const wrapped = admitAll.wrap("admit-all", countingFn(counts), {
      reject_p: 0,
    });
    await wrapped(1);
    await Bun.sleep(5);
    await wrapped(2);
    await Bun.sleep(5);
    await wrapped(1);
    await Bun.sleep(5);
    await wrapped(3);
    expect(await wrapped(1)).toBe(1);
    expect(counts.get(1)).toBe(1);
    expect(await wrapped(2)).toBe(2);
    expect(counts.get(2)).toBe(2);

    const badCache = makeCache("lru-tr-bad", { policy: lruTrPolicy });
    const bad = badCache.wrap("bad", async () => 1, { reject_p: 2 });
    await expect(bad()).rejects.toThrow(Error);
  });
});
