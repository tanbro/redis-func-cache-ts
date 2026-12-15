import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import {
  JsonHasher,
  applyExcludes,
  encodeJsonArgs,
  validateExcludes,
  type Excludes,
} from "../src/hashing.ts";

describe("JsonHasher", () => {
  it("defaults to SHA-256 hex over name and JSON args", () => {
    const hasher = new JsonHasher();
    const expected = createHash("sha256")
      .update('catalog:get\0[1,"a"]')
      .digest("hex");
    expect(hasher.calcHash("catalog:get", [1, "a"])).toBe(expected);
  });

  it("separates different names and different arguments", () => {
    const hasher = new JsonHasher();
    expect(hasher.calcHash("fn:a", [1])).not.toBe(hasher.calcHash("fn:b", [1]));
    expect(hasher.calcHash("fn", [1])).not.toBe(hasher.calcHash("fn", [2]));
    expect(hasher.calcHash("fn", [1])).toBe(hasher.calcHash("fn", [1]));
  });

  it("supports configurable algorithms and digest encodings", () => {
    const md5Hex = new JsonHasher({ algorithm: "md5" });
    const md5Base64 = new JsonHasher({ algorithm: "md5", digest: "base64" });
    expect(md5Hex.calcHash("n", [1])).toMatch(/^[0-9a-f]{32}$/);
    expect(md5Base64.calcHash("n", [1])).not.toContain("=");
    expect(md5Base64.calcHash("n", [1])).not.toBe(md5Hex.calcHash("n", [1]));
    expect(new JsonHasher({ algorithm: "sha512" }).calcHash("n", [])).toMatch(
      /^[0-9a-f]{128}$/,
    );
  });

  it("rejects unknown options", () => {
    expect(() => new JsonHasher({ algorithm: "nope" as never })).toThrow(
      TypeError,
    );
    expect(() => new JsonHasher({ digest: "hex2" as never })).toThrow(
      TypeError,
    );
  });

  it("documents JSON encoding collisions and failures", () => {
    const hasher = new JsonHasher();
    expect(hasher.calcHash("n", [undefined])).toBe(
      hasher.calcHash("n", [null]),
    );
    expect(hasher.calcHash("n", [-0])).toBe(hasher.calcHash("n", [0]));
    expect(hasher.calcHash("n", [Number.NaN])).toBe(
      hasher.calcHash("n", [null]),
    );
    expect(hasher.calcHash("n", [{ a: 1, b: 2 }])).not.toBe(
      hasher.calcHash("n", [{ b: 2, a: 1 }]),
    );
    expect(() => hasher.calcHash("n", [1n])).toThrow(TypeError);
    const circular: unknown[] = [];
    circular.push(circular);
    expect(() => hasher.calcHash("n", circular)).toThrow(TypeError);
  });
});

describe("excludes", () => {
  it("removes whole arguments by position", () => {
    const filtered = applyExcludes([1, "x", 3], [[1]]);
    expect(filtered).toEqual([1, 3]);
    expect(applyExcludes([1, "y", 3], [[1]])).toEqual([1, 3]);
    const hasher = new JsonHasher();
    expect(hasher.calcHash("n", filtered)).toBe(
      hasher.calcHash("n", applyExcludes([1, "other", 3], [[1]])),
    );
  });

  it("removes object fields and nested paths without mutating input", () => {
    const args = [
      { id: 1, session: { token: "t" }, opts: { token: "a", keep: true } },
      "tail",
    ];
    const filtered = applyExcludes(args, [
      [0, "session"],
      [0, "opts", "token"],
    ]);
    expect(filtered).toEqual([{ id: 1, opts: { keep: true } }, "tail"]);
    expect(args).toEqual([
      { id: 1, session: { token: "t" }, opts: { token: "a", keep: true } },
      "tail",
    ]);
  });

  it("handles multiple paths on the same array with original indices", () => {
    expect(applyExcludes(["a", "b", "c", "d"], [[1], [2]])).toEqual(["a", "d"]);
    expect(applyExcludes([[1, 2, 3], 9], [[0, 1]])).toEqual([[1, 3], 9]);
  });

  it("skips missing paths and paths into primitives", () => {
    expect(applyExcludes([1, 2], [[5]])).toEqual([1, 2]);
    expect(applyExcludes([1, { a: 1 }], [[0, "x"]])).toEqual([1, { a: 1 }]);
    expect(applyExcludes([{ a: 1 }], [[0, "missing"]])).toEqual([{ a: 1 }]);
  });

  it("validates path shape", () => {
    expect(() => validateExcludes("nope" as never)).toThrow(TypeError);
    expect(() => validateExcludes([[]] as unknown as Excludes)).toThrow(
      TypeError,
    );
    expect(() => validateExcludes([[-1]] as unknown as Excludes)).toThrow(
      TypeError,
    );
    expect(() => validateExcludes([[1.5]] as unknown as Excludes)).toThrow(
      TypeError,
    );
    expect(() => validateExcludes([[true]] as unknown as Excludes)).toThrow(
      TypeError,
    );
    expect(() => validateExcludes([[0, "ok"], [1]])).not.toThrow();
  });

  it("encodes args as a JSON array", () => {
    expect(encodeJsonArgs([1, "a", null])).toBe('[1,"a",null]');
  });
});
