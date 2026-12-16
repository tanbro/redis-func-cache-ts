import { describe, expect, it } from "vitest";
import { FakeAdapter, FakeNodeRedisClient } from "./_fake_adapter.ts";
import { FuncCache, type WrapOptions } from "../src/cache.ts";
import { lruPolicy } from "../src/policies/index.ts";

async function makeCache() {
  return FuncCache.create({
    client: new FakeNodeRedisClient(new FakeAdapter()),
    policy: lruPolicy,
    prefix: "dec:",
  });
}

function methodContext<This, F extends (this: This, ...args: any[]) => any>(
  name: string,
  fn: F,
): ClassMethodDecoratorContext<This, F> {
  return {
    kind: "method",
    name,
    static: false,
    private: false,
    access: { get: () => fn, set: () => {} },
    addInitializer: () => {},
    metadata: {},
  } as unknown as ClassMethodDecoratorContext<This, F>;
}

function decorateMethod<This, Args extends unknown[], R>(
  cache: FuncCache,
  name: string,
  value: (this: This, ...args: Args) => Promise<R>,
  options?: WrapOptions,
): (this: This, ...args: Args) => Promise<R> {
  return cache.decorate<This, Args, R>(name, options)(
    value,
    methodContext<This, typeof value>("method", value),
  );
}

describe("FuncCache.decorate", () => {
  it("caches async class methods and preserves the receiver", async () => {
    const cache = await makeCache();
    async function add(this: { base: number; hits: number }, x: number): Promise<number> {
      this.hits += 1;
      return this.base + x;
    }
    const decorated = decorateMethod(cache, "dec:add", add);
    const receiver = { base: 10, hits: 0 };
    expect(await decorated.call(receiver, 5)).toBe(15);
    expect(await decorated.call(receiver, 5)).toBe(15);
    expect(receiver.hits).toBe(1);
    expect(await decorated.call(receiver, 6)).toBe(16);
    expect(receiver.hits).toBe(2);
  });

  it("passes wrapper options through to the decorated method", async () => {
    const cache = await makeCache();
    let runs = 0;
    async function load(input: { id: string; session: string }): Promise<string> {
      runs += 1;
      return `${input.id}:${input.session}`;
    }
    const decorated = decorateMethod(cache, "dec:with-options", load, {
      excludes: [[0, "session"]],
    });
    expect(await decorated({ id: "u1", session: "s1" })).toBe("u1:s1");
    expect(await decorated({ id: "u1", session: "s2" })).toBe("u1:s1");
    expect(runs).toBe(1);
  });

  it("validates the name early and rejects non-method contexts", async () => {
    const cache = await makeCache();
    expect(() => cache.decorate("")).toThrow(Error);
    const decorator = cache.decorate<unknown, [], number>("dec:x");
    const method = async () => 1;
    expect(() => decorator(method, { kind: "getter" } as never)).toThrow(TypeError);
  });
});
