import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { fileURLToPath } from "node:url";
import { createClient } from "redis";
import {
  FuncCache,
  lruMultiplePolicy,
  type FuncCacheOptions,
} from "../src/index.ts";
import {
  createNodeRedisAdapter,
  type NodeRedisAdapter,
} from "../src/adapters/node-redis.ts";
import { startRedisServer, type RedisServer } from "./_redis_server.ts";

describe("integration: standalone redis with node-redis adapter", () => {
  let server: RedisServer;
  let client: ReturnType<typeof createClient>;
  let adapter: NodeRedisAdapter;
  let rootPrefix: string;

  const makeCache = (
    suffix: string,
    options: Omit<Partial<FuncCacheOptions>, "adapter" | "prefix"> = {},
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
    rootPrefix = `it:${Date.now()}:${Math.random().toString(36).slice(2)}:`;
  });

  afterAll(async () => {
    if (client) await client.quit();
    if (server) await server.stop();
  });

  it("caches an anonymous function result", async () => {
    const cache = makeCache("anonymous");
    let runs = 0;
    const wrapped = cache.wrap("anonymous", async (x: number) => {
      runs += 1;
      return x * 2;
    });
    expect(await wrapped(21)).toBe(42);
    expect(await wrapped(21)).toBe(42);
    expect(runs).toBe(1);
  });

  it("keeps identical function source separate per cache name", async () => {
    const cache = makeCache("same-source");
    const runs = [0, 0];
    const makeFn = (tag: number) => async (x: number) => {
      runs[tag] = (runs[tag] ?? 0) + 1;
      return `${tag}:${x}`;
    };
    const a = cache.wrap("same:a", makeFn(0));
    const b = cache.wrap("same:b", makeFn(1));
    expect(await a(7)).toBe("0:7");
    expect(await b(7)).toBe("1:7");
    expect(await a(7)).toBe("0:7");
    expect(await b(7)).toBe("1:7");
    expect(runs).toEqual([1, 1]);
  });

  it("separates entries by argument value", async () => {
    const cache = makeCache("args");
    let runs = 0;
    const wrapped = cache.wrap("args", async (a: number, b: { k: string }) => {
      runs += 1;
      return `${a}:${b.k}`;
    });
    expect(await wrapped(1, { k: "x" })).toBe("1:x");
    expect(await wrapped(2, { k: "x" })).toBe("2:x");
    expect(await wrapped(1, { k: "y" })).toBe("1:y");
    expect(await wrapped(1, { k: "x" })).toBe("1:x");
    expect(runs).toBe(3);
  });

  it("hits the cache from another process with the same name and arguments", async () => {
    const cache = makeCache("cross-process");
    const name = "shared-fn";
    const arg = { id: 5 };
    const wrapped = cache.wrap(name, async (value: { id: number }) => {
      return { from: "parent", value };
    });
    expect(await wrapped(arg)).toEqual({ from: "parent", value: arg });

    const childPath = fileURLToPath(
      new URL("./helpers/cross_process_child.ts", import.meta.url),
    );
    const proc = Bun.spawn(
      [
        process.execPath,
        childPath,
        server.url,
        cache.prefix,
        name,
        JSON.stringify(arg),
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect(code, stderr).toBe(0);
    const output = JSON.parse(stdout.trim()) as {
      result: unknown;
      executed: boolean;
    };
    expect(output.executed).toBe(false);
    expect(output.result).toEqual({ from: "parent", value: arg });
  }, 15000);

  it("evicts the least recently used entry at maxsize", async () => {
    const limited = makeCache("eviction", { maxsize: 2 });
    const runs = new Map<number, number>();
    const wrapped = limited.wrap("eviction", async (x: number) => {
      runs.set(x, (runs.get(x) ?? 0) + 1);
      return x * 10;
    });
    expect(await wrapped(1)).toBe(10);
    expect(await wrapped(2)).toBe(20);
    expect(await wrapped(3)).toBe(30);
    expect(await limited.getSize()).toBe(2);
    expect(await wrapped(1)).toBe(10);
    expect(runs.get(1)).toBe(2);
    expect(await limited.getSize()).toBe(2);
  });

  it("expires the key pair after the cache-level ttl", async () => {
    const short = makeCache("key-ttl", { ttl: 1 });
    let runs = 0;
    const wrapped = short.wrap("key-ttl", async (x: number) => {
      runs += 1;
      return x;
    });
    expect(await wrapped(9)).toBe(9);
    expect(await short.getSize()).toBe(1);
    const deadline = Date.now() + 5000;
    while ((await short.getSize()) !== 0 && Date.now() < deadline) {
      await Bun.sleep(100);
    }
    expect(await short.getSize()).toBe(0);
    expect(await wrapped(9)).toBe(9);
    expect(runs).toBe(2);
  });

  it("supports writeOnly by executing and writing without reading", async () => {
    const cache = makeCache("write-only");
    const name = "write-only";
    let writeRuns = 0;
    const writer = cache.wrap(
      name,
      async (x: number) => {
        writeRuns += 1;
        return x * 100;
      },
      { writeOnly: true },
    );
    expect(await writer(3)).toBe(300);
    expect(await writer(3)).toBe(300);
    expect(writeRuns).toBe(2);

    let readerRuns = 0;
    const reader = cache.wrap(name, async (x: number) => {
      readerRuns += 1;
      return -1;
    });
    expect(await reader(3)).toBe(300);
    expect(readerRuns).toBe(0);
  });

  it("propagates function errors without caching them", async () => {
    const cache = makeCache("function-error");
    let runs = 0;
    const wrapped = cache.wrap("fn-error", async (x: number) => {
      runs += 1;
      if (x === 0) throw new Error("computed failure");
      return x;
    });
    await expect(wrapped(0)).rejects.toThrow("computed failure");
    await expect(wrapped(0)).rejects.toThrow("computed failure");
    expect(runs).toBe(2);
    expect(await wrapped(5)).toBe(5);
    expect(runs).toBe(3);
  });

  it("supports cache-wide getSize, vacuum and purge", async () => {
    const scoped = makeCache("maint");
    const wrapped = scoped.wrap("maint", async (x: number) => x);
    await wrapped(1);
    await wrapped(2);
    expect(await scoped.getSize()).toBe(2);
    expect(await scoped.vacuum()).toBe(0);
    expect(await scoped.purge()).toBeGreaterThan(0);
    expect(await scoped.getSize()).toBe(0);
  });

  it("separates multiple-keying pairs per name and purges in batches", async () => {
    const cache = makeCache("multiple", { policy: lruMultiplePolicy });
    const runs = [0, 0];
    const a = cache.wrap("fn:a", async (x: number) => {
      runs[0] = (runs[0] ?? 0) + 1;
      return `a${x}`;
    });
    const b = cache.wrap("fn:b", async (x: number) => {
      runs[1] = (runs[1] ?? 0) + 1;
      return `b${x}`;
    });
    expect(await a(1)).toBe("a1");
    expect(await b(1)).toBe("b1");
    expect(await a(1)).toBe("a1");
    expect(await b(1)).toBe("b1");
    expect(runs).toEqual([1, 1]);
    expect(await cache.getSize()).toBe(2);
    expect(await cache.purge(1)).toBe(4);
    expect(await cache.getSize()).toBe(0);
  });

  it("expires hash fields and vacuum removes ghost index members", async () => {
    const cache = makeCache("field-ttl");
    const [, valueKey] = cache.policy.calcKeyPair(cache.prefix, "field-ttl");
    let runs = 0;
    const wrapped = cache.wrap(
      "field-ttl",
      async (x: number) => {
        runs += 1;
        return x;
      },
      { ttl: 1 },
    );
    expect(await wrapped(1)).toBe(1);
    expect(await cache.getSize()).toBe(1);
    const deadline = Date.now() + 5000;
    while ((await client.hLen(valueKey)) > 0 && Date.now() < deadline) {
      await Bun.sleep(100);
    }
    expect(await client.hLen(valueKey)).toBe(0);
    expect(await cache.getSize()).toBe(1);
    expect(await cache.vacuum()).toBeGreaterThanOrEqual(1);
    expect(await cache.getSize()).toBe(0);
    expect(await wrapped(1)).toBe(1);
    expect(runs).toBe(2);
  });
});
