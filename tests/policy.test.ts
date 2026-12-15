import { describe, expect, it } from "bun:test";
import { FakeAdapter } from "./_fake_adapter.ts";
import { LRU_GET_SCRIPT } from "../src/lua/lru_get.ts";
import { VACUUM_SCRIPT } from "../src/lua/vacuum.ts";
import { JsonHasher } from "../src/hashing.ts";
import { SingleKeying } from "../src/keying.ts";
import { Policy, lruPolicy } from "../src/policies/index.ts";
import { LruScripts, type ScriptArgument } from "../src/scripts.ts";

describe("Policy", () => {
  it("locates key pair and hash once from prefix, name and args", () => {
    const policy = lruPolicy;
    const located = policy.locate("func-cache:", "catalog:get:v1", [
      1,
      { a: 2 },
    ]);
    expect(located.keys).toEqual(["func-cache:lru:0", "func-cache:lru:1"]);
    expect(located.hashValue).toBe(
      new JsonHasher().calcHash("catalog:get:v1", [1, { a: 2 }]),
    );
  });

  it("puts and gets through the adapter with the expected ARGV layout", async () => {
    const adapter = new FakeAdapter();
    const policy = lruPolicy;
    const args = [42];
    const located = policy.locate("p:", "fn", args);
    await policy.put(adapter, "p:", "fn", args, {
      value: '{"answer":42}',
      maxsize: 10,
      updateTtl: true,
      ttl: 60,
      fieldTtl: 30,
      options: { cost: 2 },
      located,
    });
    expect(adapter.calls[0]!.args).toEqual([
      "10",
      "1",
      "60",
      located.hashValue,
      '{"answer":42}',
      "30",
      '{"cost":2}',
    ]);
    const hit = await policy.get(adapter, "p:", "fn", args, {
      updateTtl: false,
      ttl: 60,
      options: { cost: 2 },
      located,
    });
    expect(hit).not.toBeNull();
    expect(new TextDecoder().decode(hit!)).toBe('{"answer":42}');
    expect(adapter.calls[1]!.args).toEqual([
      "0",
      "60",
      located.hashValue,
      '{"cost":2}',
    ]);
    const miss = await policy.get(adapter, "p:", "fn", [43], {
      updateTtl: true,
      ttl: 60,
    });
    expect(miss).toBeNull();
  });

  it("passes script ext args starting at ARGV[7]", async () => {
    class ExtScripts extends LruScripts {
      override calcExtArgs(): ScriptArgument[] {
        return ["mru"];
      }
    }
    const adapter = new FakeAdapter();
    const policy = new Policy(
      new SingleKeying("x"),
      new JsonHasher(),
      new ExtScripts(),
    );
    await policy.put(adapter, "p:", "fn", [1], {
      value: "v",
      maxsize: 5,
      updateTtl: true,
      ttl: 0,
      fieldTtl: 0,
      options: { cost: 2 },
    });
    expect(adapter.calls[0]!.args).toEqual([
      "5",
      "1",
      "0",
      policy.calcHash("fn", [1]),
      "v",
      "0",
      "mru",
      '{"cost":2}',
    ]);
  });

  it("reports size, purges and vacuums the shared single key pair", async () => {
    const adapter = new FakeAdapter();
    const policy = lruPolicy;
    await policy.put(adapter, "p:", "a", [1], {
      value: "v",
      maxsize: 10,
      updateTtl: true,
      ttl: 60,
    });
    expect(await policy.getSize(adapter, "p:")).toBe(1);
    adapter.vacuumReplies = [
      ["7", 1],
      ["0", 2],
    ];
    const vacuumCallsBefore = adapter.calls.filter(
      (c) => c.script === VACUUM_SCRIPT,
    ).length;
    expect(await policy.vacuum(adapter, "p:")).toBe(3);
    const vacuumCalls = adapter.calls
      .filter((c) => c.script === VACUUM_SCRIPT)
      .slice(vacuumCallsBefore);
    expect(vacuumCalls.map((c) => c.args)).toEqual([
      ["0", "500"],
      ["7", "500"],
    ]);
    expect(await policy.purge(adapter, "p:")).toBe(1);
    expect(await policy.getSize(adapter, "p:")).toBe(0);
  });

  it("uses the get script from the scripts declaration", async () => {
    const adapter = new FakeAdapter();
    await lruPolicy.get(adapter, "p:", "fn", [1], { updateTtl: true, ttl: 60 });
    expect(adapter.calls[0]!.script).toBe(LRU_GET_SCRIPT);
  });
});
