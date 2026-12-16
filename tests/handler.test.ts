import { describe, expect, it } from "vitest";
import { FakeAdapter, FakeNodeRedisClient } from "./_fake_adapter.ts";
import { BaseHandler, type Handler, type HandlerContext } from "../src/handler.ts";
import { FuncCache } from "../src/cache.ts";
import { lruPolicy } from "../src/policies/index.ts";
import type { Encoded } from "../src/serializers.ts";

interface Call {
  hook: string;
  value: unknown;
  ctx: HandlerContext;
}

class RecordingHandler extends BaseHandler {
  readonly calls: Call[] = [];

  private record(hook: string, value: unknown, ctx: HandlerContext): void {
    this.calls.push({ hook, value, ctx });
  }

  override beforeSerialize(value: unknown, ctx: HandlerContext): [boolean, unknown] {
    this.record("beforeSerialize", value, ctx);
    return super.beforeSerialize(value, ctx) as [boolean, unknown];
  }

  override afterSerialize(value: Encoded, ctx: HandlerContext): Encoded {
    this.record("afterSerialize", value, ctx);
    return super.afterSerialize(value, ctx) as Encoded;
  }

  override beforeDeserialize(value: Uint8Array, ctx: HandlerContext): [boolean, unknown] {
    this.record("beforeDeserialize", value, ctx);
    return super.beforeDeserialize(value, ctx) as [boolean, unknown];
  }

  override afterDeserialize(value: unknown, ctx: HandlerContext): unknown {
    this.record("afterDeserialize", value, ctx);
    return super.afterDeserialize(value, ctx);
  }
}

async function makeCache(options: { handler?: Handler } = {}): Promise<{
  cache: FuncCache;
  adapter: FakeAdapter;
}> {
  const adapter = new FakeAdapter();
  const cache = await FuncCache.create({
    client: new FakeNodeRedisClient(adapter),
    policy: lruPolicy,
    ...options,
  });
  return { cache, adapter };
}

describe("handler system", () => {
  it("leaves behavior unchanged without a handler", async () => {
    const { cache } = await makeCache();
    const wrapped = cache.wrap("none", async (x: number) => x + 1);
    expect(await wrapped(1)).toBe(2);
    expect(await wrapped(1)).toBe(2);
  });

  it("beforeSerialize handled=false continues with the returned value", async () => {
    class Double extends BaseHandler {
      override beforeSerialize(value: unknown): [boolean, unknown] {
        return [false, { n: (value as { n: number }).n * 2 }];
      }
    }
    const { cache, adapter } = await makeCache({ handler: new Double() });
    const wrapped = cache.wrap("bs-false", async () => ({ n: 1 }));
    await wrapped();
    const stored = new TextDecoder().decode([...adapter.entries.values()][0]!);
    expect(JSON.parse(stored)).toEqual({ n: 2 });
  });

  it("beforeSerialize handled=true skips serialization and afterSerialize", async () => {
    class Takeover extends BaseHandler {
      override beforeSerialize(): [boolean, unknown] {
        return [true, new TextEncoder().encode("raw-bytes")];
      }
    }
    const { cache, adapter } = await makeCache({ handler: new Takeover() });
    const wrapped = cache.wrap("bs-true", async () => ({ big: true }));
    expect(await wrapped()).toEqual({ big: true });
    const stored = new TextDecoder().decode([...adapter.entries.values()][0]!);
    expect(stored).toBe("raw-bytes");
  });

  it("afterSerialize replaces the stored bytes but the caller gets the original value", async () => {
    class Suffix extends BaseHandler {
      override afterSerialize(value: Encoded): Encoded {
        const text = typeof value === "string" ? value : new TextDecoder().decode(value);
        return `${text}|suffix`;
      }
    }
    const { cache, adapter } = await makeCache({ handler: new Suffix() });
    const wrapped = cache.wrap("as", async () => ({ a: 1 }));
    expect(await wrapped()).toEqual({ a: 1 });
    const stored = new TextDecoder().decode([...adapter.entries.values()][0]!);
    expect(stored).toBe('{"a":1}|suffix');
  });

  it("beforeDeserialize handled=true returns the final value", async () => {
    class Takeover extends BaseHandler {
      override beforeDeserialize(): [boolean, unknown] {
        return [true, { fromStorage: true }];
      }
    }
    const { cache } = await makeCache({ handler: new Takeover() });
    let calls = 0;
    const wrapped = cache.wrap("bd-true", async () => {
      calls += 1;
      return { original: true };
    });
    await wrapped();
    expect(await wrapped()).toEqual({ fromStorage: true });
    expect(calls).toBe(1);
  });

  it("beforeDeserialize handled=false replaces the bytes to deserialize", async () => {
    class Swap extends BaseHandler {
      override beforeDeserialize(_value: Uint8Array): [boolean, unknown] {
        return [false, new TextEncoder().encode('{"swapped":1}')];
      }
    }
    const { cache } = await makeCache({ handler: new Swap() });
    let calls = 0;
    const wrapped = cache.wrap("bd-false", async () => {
      calls += 1;
      return { original: true };
    });
    await wrapped();
    expect(await wrapped()).toEqual({ swapped: 1 });
    expect(calls).toBe(1);
  });

  it("afterDeserialize replaces the result", async () => {
    class Enrich extends BaseHandler {
      override afterDeserialize(value: unknown): unknown {
        return { ...(value as object), enriched: true };
      }
    }
    const { cache } = await makeCache({ handler: new Enrich() });
    const wrapped = cache.wrap("ad", async () => ({ a: 1 }));
    await wrapped();
    expect(await wrapped()).toEqual({ a: 1, enriched: true });
  });

  it("does not call read hooks on a miss and write hooks still store", async () => {
    const handler = new RecordingHandler();
    const { cache } = await makeCache({ handler });
    const wrapped = cache.wrap("miss", async () => 1);
    expect(await wrapped()).toBe(1);
    expect(handler.calls.map((c) => c.hook)).toEqual(["beforeSerialize", "afterSerialize"]);
  });

  it("writeOnly mode runs write hooks only", async () => {
    const handler = new RecordingHandler();
    const { cache } = await makeCache({ handler });
    const wrapped = cache.wrap("wo", async () => 1, { writeOnly: true });
    expect(await wrapped()).toBe(1);
    expect(await wrapped()).toBe(1);
    expect(handler.calls.map((c) => c.hook)).toEqual([
      "beforeSerialize",
      "afterSerialize",
      "beforeSerialize",
      "afterSerialize",
    ]);
  });

  it("passes a correct context built from the located entry", async () => {
    const handler = new RecordingHandler();
    const { cache } = await makeCache({ handler });
    const fn = async (x: number) => x;
    const wrapped = cache.wrap("ctx", fn);
    await wrapped(7);
    const ctx = handler.calls[0]!.ctx;
    expect(ctx.keys).toHaveLength(2);
    expect(ctx.keys[0]).toMatch(/:0$/);
    expect(ctx.keys[1]).toMatch(/:1$/);
    expect(ctx.hashValue).toBeTruthy();
    expect(ctx.func).toBe(fn);
    expect(ctx.args).toEqual([7]);
  });

  it("context args are the excludes-filtered effective arguments", async () => {
    const handler = new RecordingHandler();
    const { cache } = await makeCache({ handler });
    const wrapped = cache.wrap("ctx-excludes", async (_id: number, _token: string) => 1, {
      excludes: [[1]],
    });
    await wrapped(7, "secret");
    expect(handler.calls[0]!.ctx.args).toEqual([7]);
  });

  it("wrap-level handler overrides the cache-level handler", async () => {
    const cacheLevel = new RecordingHandler();
    const wrapLevel = new RecordingHandler();
    const { cache } = await makeCache({ handler: cacheLevel });
    const wrapped = cache.wrap("override", async () => 1, { handler: wrapLevel });
    await wrapped();
    await wrapped();
    expect(cacheLevel.calls).toEqual([]);
    expect(wrapLevel.calls.length).toBeGreaterThan(0);
  });

  it("falls back to the cache-level handler set via the setter", async () => {
    const handler = new RecordingHandler();
    const { cache } = await makeCache();
    cache.handler = handler;
    const wrapped = cache.wrap("fallback", async () => 1);
    await wrapped();
    expect(handler.calls.length).toBe(2);
  });

  it("supports async hooks", async () => {
    class AsyncHandler extends BaseHandler {
      override async afterSerialize(value: Encoded): Promise<Encoded> {
        const text = typeof value === "string" ? value : new TextDecoder().decode(value);
        return `${text}!`;
      }
      override async beforeDeserialize(): Promise<[boolean, unknown]> {
        return [true, "from-async"];
      }
    }
    const { cache, adapter } = await makeCache({ handler: new AsyncHandler() });
    const wrapped = cache.wrap("async-hooks", async () => 1);
    await wrapped();
    const stored = new TextDecoder().decode([...adapter.entries.values()][0]!);
    expect(stored).toBe("1!");
    expect(await wrapped()).toBe("from-async");
  });

  it("bare BaseHandler is a no-op across a full cycle", async () => {
    const { cache } = await makeCache({ handler: new BaseHandler() });
    let calls = 0;
    const wrapped = cache.wrap("noop", async () => {
      calls += 1;
      return { v: 1 };
    });
    expect(await wrapped()).toEqual({ v: 1 });
    expect(await wrapped()).toEqual({ v: 1 });
    expect(calls).toBe(1);
  });

  it("accepts a structural single-method handler without BaseHandler", async () => {
    const { cache } = await makeCache({
      handler: {
        beforeSerialize: (value) => [false, value],
        afterSerialize: (value) => value,
        beforeDeserialize: () => [true, "duck-typed"],
        afterDeserialize: (value) => value,
      },
    });
    const wrapped = cache.wrap("duck", async () => 1);
    await wrapped();
    expect(await wrapped()).toBe("duck-typed");
  });
});
