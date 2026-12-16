import { describe, expect, it } from "vitest";
import { FakeAdapter, FakeNodeRedisClient } from "./_fake_adapter.ts";
import { FuncCache, type FuncCacheOptions } from "../src/cache.ts";
import { jsonSerializer, type Serializer } from "../src/serializers.ts";
import { DEFAULT_MAXSIZE, DEFAULT_PREFIX, DEFAULT_TTL } from "../src/constants.ts";
import { lruPolicy, lruTPolicy } from "../src/policies/index.ts";

async function makeCache(
  adapter = new FakeAdapter(),
  options: Partial<FuncCacheOptions> = {},
): Promise<FuncCache> {
  return FuncCache.create({
    client: new FakeNodeRedisClient(adapter),
    policy: lruPolicy,
    ...options,
  });
}

describe("FuncCache construction and validation", () => {
  it("applies defaults and keeps fields mutable", async () => {
    const cache = await makeCache();
    expect(cache.prefix).toBe(DEFAULT_PREFIX);
    expect(cache.maxsize).toBe(DEFAULT_MAXSIZE);
    expect(cache.ttl).toBe(DEFAULT_TTL);
    expect(cache.updateTtl).toBe(true);
    expect(cache.ignoreBackendErrors).toBe(false);
    expect(cache.serializer).toBe(jsonSerializer);
    expect((await FuncCache.create({ client: new FakeNodeRedisClient() })).policy).toBe(lruTPolicy);
    cache.maxsize = 5;
    cache.ttl = 10;
    cache.updateTtl = false;
    cache.ignoreBackendErrors = true;
    cache.prefix = "custom:";
    expect(cache.maxsize).toBe(5);
    expect(cache.ttl).toBe(10);
    expect(cache.updateTtl).toBe(false);
    expect(cache.ignoreBackendErrors).toBe(true);
    expect(cache.prefix).toBe("custom:");
  });

  it("validates constructor options", async () => {
    await expect(FuncCache.create(undefined as never)).rejects.toThrow(TypeError);
    await expect(FuncCache.create({ client: null as never })).rejects.toThrow(TypeError);
    await expect(FuncCache.create({})).rejects.toThrow(TypeError);
    await expect(FuncCache.create({ client: {} as never })).rejects.toThrow(TypeError);
    await expect(
      FuncCache.create({
        client: new FakeNodeRedisClient(),
        factory: () => new FakeNodeRedisClient(),
      }),
    ).rejects.toThrow(TypeError);
    await expect(FuncCache.create({ factory: "no" as never })).rejects.toThrow(TypeError);
    await expect(makeCache(undefined, { maxsize: 0 })).rejects.toThrow(Error);
    await expect(makeCache(undefined, { maxsize: -1 })).rejects.toThrow(Error);
    await expect(makeCache(undefined, { ttl: 0 })).rejects.toThrow(Error);
    await expect(makeCache(undefined, { ttl: "60" as never })).rejects.toThrow(TypeError);
    await expect(makeCache(undefined, { updateTtl: "yes" as never })).rejects.toThrow(TypeError);
    await expect(makeCache(undefined, { ignoreBackendErrors: 1 as never })).rejects.toThrow(
      TypeError,
    );
    await expect(makeCache(undefined, { prefix: "bad*" })).rejects.toThrow(Error);
    await expect(makeCache(undefined, { policy: {} as never })).rejects.toThrow(TypeError);
    await expect(makeCache(undefined, { serializer: {} as never })).rejects.toThrow(TypeError);
  });

  it("rejects wrong family declarations loudly", async () => {
    await expect(
      FuncCache.create({ client: new FakeNodeRedisClient(), family: "ioredis" as never }),
    ).rejects.toThrow(TypeError);
    await expect(FuncCache.create({ client: {} as never, family: "node-redis" })).rejects.toThrow(
      TypeError,
    );
  });

  it("validates wrap arguments at wrap time", async () => {
    const cache = await makeCache();
    const fn = () => 1;
    expect(() => cache.wrap("", fn)).toThrow(Error);
    expect(() => cache.wrap("bad{name}", fn)).toThrow(Error);
    expect(() => cache.wrap("ok", null as never)).toThrow(TypeError);
    expect(() => cache.wrap("ok", fn, null as never)).toThrow(TypeError);
    expect(() => cache.wrap("ok", fn, { excludes: [[]] as never })).toThrow(TypeError);
    expect(() => cache.wrap("ok", fn, { ttl: -1 })).toThrow(Error);
    expect(() => cache.wrap("ok", fn, { ttl: 1.5 })).toThrow(Error);
    expect(() => cache.wrap("ok", fn, { updateTtl: "x" as never })).toThrow(TypeError);
    expect(() => cache.wrap("ok", fn, { writeOnly: 1 as never })).toThrow(TypeError);
    expect(() => cache.wrap("ok", fn, { serializer: {} as never })).toThrow(TypeError);
  });
});

describe("FuncCache.wrap", () => {
  it("resolves factory once per wrapped call and reuses it for read and write", async () => {
    const adapters: FakeAdapter[] = [];
    let factoryCalls = 0;
    const cache = await FuncCache.create({
      policy: lruPolicy,
      factory: async () => {
        factoryCalls += 1;
        const adapter = new FakeAdapter();
        adapters.push(adapter);
        return new FakeNodeRedisClient(adapter);
      },
    });
    const wrapped = cache.wrap("factory", async (x: number) => x * 2);
    expect(await wrapped(5)).toBe(10);
    expect(factoryCalls).toBe(1);
    expect(adapters[0]!.calls.length).toBe(2);

    await cache.getSize();
    await cache.purge();
    await cache.vacuum();
    expect(factoryCalls).toBe(4);

    const bad = await FuncCache.create({ factory: () => null as never });
    const badWrapped = bad.wrap("bad-factory", async () => 1);
    await expect(badWrapped()).rejects.toThrow(TypeError);
  });

  it("caches sync and async function results by name and args", async () => {
    const adapter = new FakeAdapter();
    const cache = await makeCache(adapter);
    let calls = 0;
    const wrapped = cache.wrap("catalog:add", async (a: number, b: number) => {
      calls += 1;
      return a + b;
    });
    expect(await wrapped(1, 2)).toBe(3);
    expect(await wrapped(1, 2)).toBe(3);
    expect(calls).toBe(1);
    expect(await wrapped(2, 2)).toBe(4);
    expect(calls).toBe(2);

    let syncCalls = 0;
    const syncWrapped = cache.wrap("catalog:sync", (x: number) => {
      syncCalls += 1;
      return x * 2;
    });
    const result = syncWrapped(4);
    expect(result).toBeInstanceOf(Promise);
    expect(await result).toBe(8);
    expect(await syncWrapped(4)).toBe(8);
    expect(syncCalls).toBe(1);
  });

  it("keeps entries separate for different names even with identical function source", async () => {
    const cache = await makeCache();
    const makeFn = () => async (x: number) => x + 1;
    const a = cache.wrap("same-source:a", makeFn());
    const b = cache.wrap("same-source:b", makeFn());
    expect(await a(1)).toBe(2);
    expect(await b(1)).toBe(2);
    expect(await a(1)).toBe(2);
    expect(await b(1)).toBe(2);
  });

  it("preserves the receiver on a cache miss", async () => {
    const cache = await makeCache();
    const wrapped = cache.wrap("receiver", function (this: { factor: number }, x: number) {
      return this.factor * x;
    });
    const receiver = { factor: 3 };
    expect(await wrapped.call(receiver, 4)).toBe(12);
  });

  it("does not write when the function throws or rejects, and propagates the error", async () => {
    const adapter = new FakeAdapter();
    const cache = await makeCache(adapter);
    let attempts = 0;
    const wrapped = cache.wrap("errors", async (x: number) => {
      attempts += 1;
      if (x === 0) throw new Error("nope");
      return x;
    });
    await expect(wrapped(0)).rejects.toThrow("nope");
    expect(adapter.entries.size).toBe(0);
    expect(await wrapped(1)).toBe(1);
    expect(attempts).toBe(2);
  });

  it("applies exclude paths to keying without touching the original args", async () => {
    let calls = 0;
    const cache = await makeCache();
    const wrapped = cache.wrap(
      "excludes",
      async (input: { id: string; session: string }) => {
        calls += 1;
        return `${input.id}:${input.session}`;
      },
      { excludes: [[0, "session"]] },
    );
    const first = { id: "u1", session: "s1" };
    expect(await wrapped(first)).toBe("u1:s1");
    expect(await wrapped({ id: "u1", session: "s2" })).toBe("u1:s1");
    expect(calls).toBe(1);
    expect(first).toEqual({ id: "u1", session: "s1" });
  });

  it("skips reads in writeOnly mode but still writes the entry", async () => {
    const adapter = new FakeAdapter();
    const cache = await makeCache(adapter);
    let calls = 0;
    const writeOnly = cache.wrap(
      "write-only",
      async (x: number) => {
        calls += 1;
        return x * 10;
      },
      { writeOnly: true },
    );
    expect(await writeOnly(2)).toBe(20);
    expect(await writeOnly(2)).toBe(20);
    expect(calls).toBe(2);

    let readerCalls = 0;
    const reader = cache.wrap("write-only", async (x: number) => {
      readerCalls += 1;
      return -1;
    });
    expect(await reader(2)).toBe(20);
    expect(readerCalls).toBe(0);
  });

  it("passes extra options as reserved options JSON and overrides per wrapper", async () => {
    const adapter = new FakeAdapter();
    const cache = await makeCache(adapter, { ttl: 60, updateTtl: true });
    const wrapped = cache.wrap("opts", async (x: number) => x, {
      cost: 2.5,
      ttl: 30,
      updateTtl: false,
    });
    await wrapped(1);
    const putCall = adapter.calls[1]!;
    expect(putCall.args[1]).toBe("0");
    expect(putCall.args[2]).toBe("60");
    expect(putCall.args[5]).toBe("30");
    expect(putCall.args[putCall.args.length - 1]).toBe('{"cost":2.5}');
    const getCall = adapter.calls[0]!;
    expect(getCall.args[0]).toBe("0");
    expect(getCall.args[3]).toBe('{"cost":2.5}');
  });

  it("uses the wrapper serializer and propagates serializer errors", async () => {
    const adapter = new FakeAdapter();
    const cache = await makeCache(adapter);
    const serializer: Serializer = {
      serialize(value) {
        return `v:${String(value)}`;
      },
      deserialize(data) {
        return Number(new TextDecoder().decode(data).slice(2));
      },
    };
    const wrapped = cache.wrap("custom-ser", async (x: number) => x, {
      serializer,
    });
    expect(await wrapped(3)).toBe(3);
    expect(await wrapped(3)).toBe(3);

    let calls = 0;
    const bad = cache.wrap(
      "bad-ser",
      async () => {
        calls += 1;
        return 1n;
      },
      { writeOnly: true },
    );
    await expect(bad()).rejects.toThrow(TypeError);
    expect(adapter.entries.size).toBe(1);
    expect(calls).toBe(1);
  });

  it("propagates decode errors even when ignoreBackendErrors is on", async () => {
    const adapter = new FakeAdapter();
    const cache = await makeCache(adapter, { ignoreBackendErrors: true });
    const wrapped = cache.wrap("bad-decode", async () => 1);
    await wrapped();
    // Corrupt the stored JSON bytes.
    for (const key of adapter.entries.keys())
      adapter.entries.set(key, new TextEncoder().encode("{oops"));
    await expect(wrapped()).rejects.toThrow(SyntaxError);
  });

  it("handles backend errors according to ignoreBackendErrors", async () => {
    const adapter = new FakeAdapter();
    const cache = await makeCache(adapter);
    let calls = 0;
    const wrapped = cache.wrap("backend", async (x: number) => {
      calls += 1;
      return x;
    });
    adapter.failRead = true;
    await expect(wrapped(1)).rejects.toThrow("read boom");
    adapter.failRead = false;
    adapter.failWrite = true;
    await expect(wrapped(1)).rejects.toThrow("write boom");
    expect(calls).toBe(1);

    const errors: unknown[] = [];
    const originalError = console.error;
    console.error = (error: unknown) => {
      errors.push(error);
    };
    try {
      adapter.failRead = true;
      adapter.failWrite = true;
      const ignoring = await makeCache(adapter, { ignoreBackendErrors: true });
      const wrappedIgnoring = ignoring.wrap("backend-ignore", async (x: number) => {
        calls += 1;
        return x + 100;
      });
      expect(await wrappedIgnoring(1)).toBe(101);
      expect(errors.length).toBe(2);
    } finally {
      console.error = originalError;
    }
  });

  it("validates non-JSON extra options before running the function on the read path", async () => {
    const adapter = new FakeAdapter();
    const cache = await makeCache(adapter);
    let calls = 0;
    const wrapped = cache.wrap(
      "bad-options",
      async () => {
        calls += 1;
        return 1;
      },
      { cost: 1n },
    );
    await expect(wrapped()).rejects.toThrow(TypeError);
    expect(calls).toBe(0);
  });

  it("exposes cache-wide purge, vacuum and getSize", async () => {
    const adapter = new FakeAdapter();
    const cache = await makeCache(adapter);
    const wrapped = cache.wrap("maint", async (x: number) => x);
    await wrapped(1);
    await wrapped(2);
    expect(await cache.getSize()).toBe(2);
    expect(await cache.vacuum()).toBe(0);
    expect(await cache.purge()).toBe(2);
    expect(await cache.getSize()).toBe(0);
  });
});
