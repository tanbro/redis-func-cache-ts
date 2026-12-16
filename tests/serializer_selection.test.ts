import { describe, expect, it } from "vitest";
import { FakeAdapter, FakeNodeRedisClient } from "./_fake_adapter.ts";
import { FuncCache } from "../src/cache.ts";
import { lruPolicy } from "../src/policies/index.ts";
import { jsonSerializer, resolveSerializer } from "../src/serializers.ts";

function makeCache(
  adapter = new FakeAdapter(),
  serializer?: Parameters<typeof FuncCache.create>[0]["serializer"],
) {
  return FuncCache.create({
    client: new FakeNodeRedisClient(adapter),
    policy: lruPolicy,
    ...(serializer === undefined ? {} : { serializer }),
  });
}

describe("named serializer selection", () => {
  it("resolves a cache-level name eagerly", async () => {
    const cache = await makeCache(new FakeAdapter(), "superjson");
    const superjson = await resolveSerializer("superjson");
    expect(cache.serializer).toBe(superjson);
  });

  it("rejects an unknown cache-level name at creation", async () => {
    await expect(makeCache(new FakeAdapter(), "pickle" as never)).rejects.toThrow(TypeError);
    await expect(makeCache(new FakeAdapter(), "pickle" as never)).rejects.toThrow(
      /json, superjson, msgpack, cbor/,
    );
  });

  it("round-trips rich values end to end with superjson", async () => {
    const cache = await makeCache(new FakeAdapter(), "superjson");
    const wrapped = cache.wrap("rich", () => ({
      date: new Date(Date.UTC(2026, 0, 2)),
      map: new Map([["k", 1]]),
      big: 7n,
    }));
    const first = await wrapped();
    const second = await wrapped();
    expect(second).not.toBe(first);
    expect(second.date).toBeInstanceOf(Date);
    expect(second.date.getTime()).toBe(first.date.getTime());
    expect(second.map).toBeInstanceOf(Map);
    expect(second.map.get("k")).toBe(1);
    expect(second.big).toBe(7n);
  });

  it("accepts a per-wrap serializer name", async () => {
    const cache = await makeCache(new FakeAdapter());
    const wrapped = cache.wrap("packed", (n: number) => ({ n, at: new Date(0) }), {
      serializer: "msgpack",
    });
    await wrapped(1);
    const hit = await wrapped(1);
    expect(hit).toBeInstanceOf(Object);
    expect(hit.n).toBe(1);
    expect(hit.at).toBeInstanceOf(Date);
  });

  it("rejects an unknown per-wrap name synchronously", async () => {
    const cache = await makeCache(new FakeAdapter());
    expect(() => cache.wrap("bad", () => 1, { serializer: "yaml" as never })).toThrow(TypeError);
    expect(() => cache.wrap("bad", () => 1, { serializer: "yaml" as never })).toThrow(
      /json, superjson, msgpack, cbor/,
    );
  });

  it("an instance still takes precedence at wrap level", async () => {
    const cache = await makeCache(new FakeAdapter(), "superjson");
    const wrapped = cache.wrap("override", () => 42, { serializer: "msgpack" });
    await wrapped();
    expect(await wrapped()).toBe(42);
  });

  it("applies a named assignment to existing wrappers that use the default", async () => {
    const cache = await makeCache();
    const wrapped = cache.wrap("default", (id: number) => ({ id, date: new Date(0) }));
    const overridden = cache.wrap("override", () => new Date(0), { serializer: jsonSerializer });

    cache.serializer = "superjson";
    expect(cache.serializer).toBe(jsonSerializer);
    await overridden();
    expect(cache.serializer).toBe(jsonSerializer);
    await wrapped(1);
    expect((await wrapped(1)).date).toEqual(new Date(0));
    expect(cache.serializer).toBe(await resolveSerializer("superjson"));
    expect(() => (cache.serializer = "yaml" as never)).toThrow(TypeError);
    expect(cache.serializer).toBe(await resolveSerializer("superjson"));

    cache.serializer = "json";
    expect(cache.serializer).toBe(jsonSerializer);
    await wrapped(2);
    expect((await wrapped(2)).date).toBe(new Date(0).toISOString());
  });

  it("keeps a newer assignment when an in-flight call resolves an older name", async () => {
    const cache = await makeCache();
    const wrapped = cache.wrap("concurrent", (id: number) => ({ id, date: new Date(0) }));

    cache.serializer = "superjson";
    const inFlight = wrapped(1);
    cache.serializer = jsonSerializer;
    const first = await inFlight;

    expect(cache.serializer).toBe(jsonSerializer);
    await wrapped(2);
    expect((await wrapped(2)).date).toBe(new Date(0).toISOString());
    cache.serializer = "superjson";
    const cached = await wrapped(1);
    expect(cached).not.toBe(first);
    expect(cached.date).toEqual(new Date(0));
  });
});
