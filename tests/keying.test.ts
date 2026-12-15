import { describe, expect, it } from "bun:test";
import {
  ClusterMultipleKeying,
  ClusterSingleKeying,
  MultipleKeying,
  SingleKeying,
  validateKeyFragment,
} from "../src/keying.ts";
import { FakeAdapter } from "./_fake_adapter.ts";

describe("SingleKeying", () => {
  it("uses prefix + key for the shared pair and ignores the call name", () => {
    const keying = new SingleKeying("lru");
    expect(keying.calcKeyPair("func-cache:", "catalog:get-product:v1")).toEqual(
      ["func-cache:lru:0", "func-cache:lru:1"],
    );
    expect(keying.calcKeyPair("func-cache:", "other")).toEqual([
      "func-cache:lru:0",
      "func-cache:lru:1",
    ]);
  });

  it("rejects forbidden characters in key", () => {
    for (const ch of ["*", "?", "[", "]", "\\", "{", "}"]) {
      expect(() => new SingleKeying(`a${ch}b`)).toThrow(Error);
    }
    expect(() => new SingleKeying("lru_t-1")).not.toThrow();
  });
});

describe("other keying variants", () => {
  it("cluster variants put a hash tag around the variable part", () => {
    expect(
      new ClusterSingleKeying("lru-c").calcKeyPair("func-cache:", "any"),
    ).toEqual(["func-cache:{lru-c}:0", "func-cache:{lru-c}:1"]);
    expect(
      new ClusterMultipleKeying("lru-cm").calcKeyPair(
        "func-cache:",
        "catalog:get:v1",
      ),
    ).toEqual([
      "func-cache:lru-cm:{catalog:get:v1}:0",
      "func-cache:lru-cm:{catalog:get:v1}:1",
    ]);
  });

  it("multiple keying derives one pair per name", () => {
    const keying = new MultipleKeying("lru-m");
    expect(keying.calcKeyPair("func-cache:", "fn:a")).toEqual([
      "func-cache:lru-m:fn:a:0",
      "func-cache:lru-m:fn:a:1",
    ]);
    expect(keying.calcKeyPair("func-cache:", "fn:b")).toEqual([
      "func-cache:lru-m:fn:b:0",
      "func-cache:lru-m:fn:b:1",
    ]);
  });

  it("multiple keying scans and purges all owned keys in batches", async () => {
    const adapter = new FakeAdapter();
    adapter.scannedKeys.push(
      "func-cache:lru-m:a:0",
      "func-cache:lru-m:a:1",
      "func-cache:lru-m:b:0",
      "func-cache:lru-m:b:1",
    );
    const keying = new MultipleKeying("lru-m");
    const pairs = [];
    for await (const pair of keying.iterateKeyPairs(adapter, "func-cache:")) {
      pairs.push(pair);
    }
    expect(pairs).toEqual([
      ["func-cache:lru-m:a:0", "func-cache:lru-m:a:1"],
      ["func-cache:lru-m:b:0", "func-cache:lru-m:b:1"],
    ]);
    const deleted: string[] = [];
    adapter.unlink = async (...keys: string[]) => {
      deleted.push(...keys);
      return keys.length;
    };
    expect(await keying.purgeAllPairs(adapter, "func-cache:", 2)).toBe(4);
    expect(deleted).toEqual([
      "func-cache:lru-m:a:0",
      "func-cache:lru-m:a:1",
      "func-cache:lru-m:b:0",
      "func-cache:lru-m:b:1",
    ]);
  });
});

describe("validateKeyFragment", () => {
  it("checks name non-empty and forbidden characters", () => {
    expect(() => validateKeyFragment("name", "")).toThrow(Error);
    expect(() => validateKeyFragment("name", "valid:name-v1")).not.toThrow();
    expect(() => validateKeyFragment("prefix", "func-cache:")).not.toThrow();
    for (const ch of ["*", "?", "[", "]", "\\", "{", "}"]) {
      expect(() => validateKeyFragment("name", `bad${ch}`)).toThrow(Error);
      expect(() => validateKeyFragment("prefix", `bad${ch}`)).toThrow(Error);
    }
  });

  it("rejects non-string values", () => {
    expect(() => validateKeyFragment("name", 1 as never)).toThrow(TypeError);
  });
});
