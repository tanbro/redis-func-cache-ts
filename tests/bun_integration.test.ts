/// <reference types="bun-types" />
/**
 * Bun's built-in Redis client as a client family. Skipped outside Bun, where
 * the `bun` module — and so the whole family — does not exist.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FuncCache } from "../src/index.ts";
import { startRedisServer, type RedisServer } from "./_redis_server.ts";

const onBun = typeof Bun !== "undefined";

describe.runIf(onBun)("integration: Bun built-in RedisClient", () => {
  let server: RedisServer;
  let client: import("bun").RedisClient;

  beforeAll(async () => {
    // Imported here, not at the top: under Node the module does not exist and
    // a static import would fail the file before the guard could skip it.
    const { RedisClient } = await import("bun");
    server = await startRedisServer();
    client = new RedisClient(server.url);
  });

  afterAll(async () => {
    client?.close();
    if (server) await server.stop();
  });

  it("is detected without a family option and runs the whole flow", async () => {
    const cache = await FuncCache.create({ client, prefix: "bun-it:" });
    let runs = 0;
    const wrapped = cache.wrap("fn", async (x: number) => {
      runs += 1;
      return { value: x * 2 };
    });
    expect(await wrapped(21)).toEqual({ value: 42 });
    expect(await wrapped(21)).toEqual({ value: 42 });
    expect(runs).toBe(1);
    expect(await cache.getSize()).toBe(1);
    expect(await cache.vacuum()).toBe(0);
    expect(await cache.purge()).toBeGreaterThan(0);
  });

  it("round-trips non-ASCII text", async () => {
    const cache = await FuncCache.create({ client, prefix: "bun-it:text:" });
    const wrapped = cache.wrap("text", async () => "héllo → 世界");
    expect(await wrapped()).toBe("héllo → 世界");
    expect(await wrapped()).toBe("héllo → 世界");
  });

  it("refuses a binary cache value instead of storing it corrupted", async () => {
    const cache = await FuncCache.create({
      client,
      prefix: "bun-it:binary:",
      serializer: "msgpack",
    });
    const wrapped = cache.wrap("blob", async () => new Uint8Array([0xc3, 0xff, 0x00]));
    await expect(wrapped()).rejects.toThrow(/cannot carry binary cache values/);
  });
});
