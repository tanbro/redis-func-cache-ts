import { describe, expect, it, vi } from "vitest";
import { FakeAdapter, FakeNodeRedisClient } from "./_fake_adapter.ts";
import { FuncCache, Mode, Stats, type ModeToken } from "../src/cache.ts";
import { CacheMissError } from "../src/exceptions.ts";
import { lruPolicy } from "../src/policies/index.ts";

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe("Mode and Stats values", () => {
  it("defaults every flag to true and replaces flags via with()", () => {
    const mode = new Mode();
    expect(mode).toEqual({ read: true, write: true, exec: true });
    const patched = mode.with({ write: false });
    expect(patched).toEqual({ read: true, write: false, exec: true });
    expect(mode.write).toBe(true);
  });

  it("rejects non-boolean flags", () => {
    expect(() => new Mode({ read: 1 as never })).toThrow(TypeError);
    expect(() => new Mode({ write: "no" as never })).toThrow(TypeError);
    expect(() => new Mode(null as never)).toThrow(TypeError);
  });

  it("starts every counter at zero", () => {
    expect(new Stats()).toEqual({ count: 0, read: 0, write: 0, exec: 0, miss: 0, hit: 0, err: 0 });
  });
});

describe("cache modes", () => {
  async function setup() {
    const adapter = new FakeAdapter();
    const cache = await FuncCache.create({
      client: new FakeNodeRedisClient(adapter),
      policy: lruPolicy,
    });
    const fn = vi.fn(async (key: string) => `result:${key}`);
    const wrapped = cache.wrap("fn", fn);
    return { adapter, cache, fn, wrapped };
  }

  it("getMode returns a copy that cannot affect the cache", async () => {
    const { cache, fn, wrapped } = await setup();
    const mode = cache.getMode();
    mode.read = false;
    expect(cache.getMode().read).toBe(true);
    await wrapped("a");
    await wrapped("a");
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("noCache executes the function and touches neither read nor write", async () => {
    const { cache, fn, wrapped } = await setup();
    expect(await cache.noCache(() => wrapped("a"))).toBe("result:a");
    expect(await cache.noCache(() => wrapped("a"))).toBe("result:a");
    expect(fn).toHaveBeenCalledTimes(2);
    await expect(cache.readOnly(() => wrapped("a"))).rejects.toBeInstanceOf(CacheMissError);
  });

  it("writeOnly skips reads but still stores the result", async () => {
    const { adapter, cache, fn, wrapped } = await setup();
    await wrapped("a"); // stored, so a read would hit if one were attempted
    expect(await cache.writeOnly(() => wrapped("a"))).toBe("result:a");
    expect(fn).toHaveBeenCalledTimes(2);
    expect(adapter.entries.size).toBe(1);
    expect(await cache.readOnly(() => wrapped("a"))).toBe("result:a");
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("readOnly serves hits and rejects a miss with CacheMissError without executing", async () => {
    const { cache, fn, wrapped } = await setup();
    await wrapped("a");
    fn.mockClear();
    expect(await cache.readOnly(() => wrapped("a"))).toBe("result:a");
    expect(cache.getMode()).toEqual({ read: true, write: true, exec: true });
    await expect(cache.readOnly(() => wrapped("b"))).rejects.toBeInstanceOf(CacheMissError);
    expect(fn).not.toHaveBeenCalled();
  });

  it("modeContext installs an explicit mode and restores the previous one", async () => {
    const { cache, fn, wrapped } = await setup();
    const maintenance = cache.getMode();
    maintenance.write = false; // e.g. a job that must not repopulate the cache
    await cache.modeContext(maintenance, async () => {
      expect(cache.getMode()).toEqual({ read: true, write: false, exec: true });
      await wrapped("a"); // executed, result not stored
    });
    expect(fn).toHaveBeenCalledTimes(1);
    expect(cache.getMode()).toEqual({ read: true, write: true, exec: true });
    await expect(cache.readOnly(() => wrapped("a"))).rejects.toBeInstanceOf(CacheMissError);
  });

  it("restores the mode when the scoped function rejects", async () => {
    const { cache } = await setup();
    await expect(cache.noCache(() => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    expect(cache.getMode()).toEqual({ read: true, write: true, exec: true });
  });

  it("nests: the innermost mode wins and each layer restores its own", async () => {
    const { cache, wrapped } = await setup();
    await wrapped("a");
    await cache.readOnly(() =>
      cache.writeOnly(async () => {
        expect(cache.getMode()).toEqual({ read: false, write: true, exec: false });
        await cache.readOnly(async () => {
          expect(cache.getMode()).toEqual({ read: true, write: false, exec: false });
          expect(await wrapped("a")).toBe("result:a");
        });
        expect(cache.getMode()).toEqual({ read: false, write: true, exec: false });
      }),
    );
    expect(cache.getMode()).toEqual({ read: true, write: true, exec: true });
  });

  it("noCache and writeOnly keep the exec flag of the enclosing mode", async () => {
    const { cache, fn, wrapped } = await setup();
    await wrapped("a");
    await cache.modeContext(new Mode({ exec: false }), async () => {
      await expect(cache.noCache(() => wrapped("a"))).rejects.toBeInstanceOf(CacheMissError);
      await expect(cache.writeOnly(() => wrapped("a"))).rejects.toBeInstanceOf(CacheMissError);
    });
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("validates arguments eagerly", async () => {
    const { cache } = await setup();
    expect(() => cache.setMode({} as never)).toThrow(TypeError);
    expect(() => cache.resetMode({} as never)).toThrow(TypeError);
    await expect(cache.modeContext(null as never, () => 1)).rejects.toThrow(TypeError);
    await expect(cache.modeContext(new Mode(), null as never)).rejects.toThrow(TypeError);
    await expect(cache.statsContext(1 as never)).rejects.toThrow(TypeError);
    await expect(cache.statsContext({} as Stats, () => 1)).rejects.toThrow(TypeError);
  });

  it("setMode/resetMode change the current scope and reject tokens from another scope", async () => {
    const { cache, wrapped } = await setup();
    let foreign: ModeToken | undefined;
    await cache.noCache(async () => {
      expect(cache.getMode().read).toBe(false);
      foreign = cache.setMode(new Mode());
      // setMode replaces the whole mode of the scope it runs in.
      expect(cache.getMode()).toEqual({ read: true, write: true, exec: true });
    });
    // The enclosing scope's mode is untouched by the inner scope's setMode.
    expect(cache.getMode()).toEqual({ read: true, write: true, exec: true });
    expect(() => cache.resetMode(foreign!)).toThrow(Error);

    const token = cache.setMode(new Mode({ write: false }));
    await wrapped("a");
    cache.resetMode(token);
    expect(cache.getMode()).toEqual({ read: true, write: true, exec: true });
    await expect(cache.readOnly(() => wrapped("a"))).rejects.toBeInstanceOf(CacheMissError);
  });

  it("scopes are isolated between concurrent async branches", async () => {
    const { cache, fn, wrapped } = await setup();
    const gate = deferred();
    const slow = cache.statsContext(async () => {
      await gate.promise;
      return wrapped("slow");
    });
    await cache.noCache(() => wrapped("fast"));
    gate.resolve();
    const { stats, result } = await slow;
    expect(result).toBe("result:slow");
    expect(fn).toHaveBeenCalledTimes(2);
    expect(stats).toMatchObject({ count: 1, read: 1, write: 1, exec: 1, miss: 1, hit: 0, err: 0 });
  });
});

describe("statistics", () => {
  async function setup() {
    const adapter = new FakeAdapter();
    const cache = await FuncCache.create({
      client: new FakeNodeRedisClient(adapter),
      policy: lruPolicy,
    });
    const getUserData = cache.wrap("get_user_data", async (id: number) => ({ id }));
    return { adapter, cache, getUserData };
  }

  function counters(stats: Stats) {
    const { count, read, write, exec, miss, hit, err } = stats;
    return { count, read, write, exec, miss, hit, err };
  }

  it("counts reads, writes, hits, misses and executions", async () => {
    const { cache, getUserData } = await setup();
    const { stats } = await cache.statsContext(async () => {
      await getUserData(1);
      await getUserData(1);
      await getUserData(2);
    });
    expect(counters(stats)).toEqual({
      count: 3,
      read: 3,
      write: 2,
      exec: 2,
      miss: 2,
      hit: 1,
      err: 0,
    });
  });

  it("follows the active mode", async () => {
    const { cache, getUserData } = await setup();
    await getUserData(1);
    const { stats } = await cache.statsContext(() =>
      cache.readOnly(async () => {
        await getUserData(1);
        await expect(getUserData(2)).rejects.toBeInstanceOf(CacheMissError);
      }),
    );
    expect(counters(stats)).toEqual({
      count: 2,
      read: 2,
      write: 0,
      exec: 0,
      miss: 1,
      hit: 1,
      err: 0,
    });

    const { stats: bypassed } = await cache.statsContext(() => cache.noCache(() => getUserData(1)));
    expect(counters(bypassed)).toEqual({
      count: 1,
      read: 0,
      write: 0,
      exec: 1,
      miss: 0,
      hit: 0,
      err: 0,
    });
  });

  it("does not count a user function that rejects", async () => {
    const { cache } = await setup();
    const failing = cache.wrap("failing", () => Promise.reject(new Error("boom")));
    const { stats } = await cache.statsContext(() =>
      failing().catch((error: Error) => error.message),
    );
    expect(counters(stats)).toEqual({
      count: 1,
      read: 1,
      write: 0,
      exec: 0,
      miss: 1,
      hit: 0,
      err: 0,
    });
  });

  it("accumulates into an existing Stats across scopes, innermost stats only", async () => {
    const { cache, getUserData } = await setup();
    const stats = new Stats();
    await cache.statsContext(stats, () => getUserData(1));
    const { stats: inner } = await cache.statsContext(stats, () =>
      cache.statsContext(async () => getUserData(1)),
    );
    expect(counters(inner)).toEqual({
      count: 1,
      read: 1,
      write: 0,
      exec: 0,
      miss: 0,
      hit: 1,
      err: 0,
    });
    expect(counters(stats)).toEqual({
      count: 1,
      read: 1,
      write: 1,
      exec: 1,
      miss: 1,
      hit: 0,
      err: 0,
    });
  });

  it("counts swallowed and propagated backend errors in err", async () => {
    const adapter = new FakeAdapter();
    const cache = await FuncCache.create({
      client: new FakeNodeRedisClient(adapter),
      policy: lruPolicy,
      ignoreBackendErrors: true,
    });
    const wrapped = cache.wrap("fn", (n: number) => n);
    adapter.failRead = true;
    adapter.failWrite = true;
    vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { stats } = await cache.statsContext(() => wrapped(1));
      expect(counters(stats)).toEqual({
        count: 1,
        read: 0,
        write: 0,
        exec: 1,
        miss: 0,
        hit: 0,
        err: 2,
      });
    } finally {
      vi.restoreAllMocks();
    }

    cache.ignoreBackendErrors = false;
    const stats = new Stats();
    await expect(cache.statsContext(stats, () => wrapped(1))).rejects.toThrow("read boom");
    expect(stats.err).toBe(1);
  });

  it("propagates into work spawned inside the scope", async () => {
    const { cache, getUserData } = await setup();
    const gate = deferred();
    let background!: Promise<unknown>;
    const { stats } = await cache.statsContext(async () => {
      background = gate.promise.then(() => getUserData(1));
    });
    gate.resolve();
    await background;
    expect(counters(stats)).toEqual({
      count: 1,
      read: 1,
      write: 1,
      exec: 1,
      miss: 1,
      hit: 0,
      err: 0,
    });
  });
});
