import { describe, expect, it } from "bun:test";
import {
  GdsfScripts,
  LruScripts,
  LruTrScripts,
  MruScripts,
  RrScripts,
  buildGetArgs,
  buildPutArgs,
  encodeOptions,
} from "../src/scripts.ts";
import { LRU_GET_SCRIPT } from "../src/lua/lru_get.ts";
import { LRU_PUT_SCRIPT } from "../src/lua/lru_put.ts";
import { VACUUM_SCRIPT } from "../src/lua/vacuum.ts";

describe("ARGV builders", () => {
  it("lays out get args", () => {
    expect(buildGetArgs(false, 3600, "abc")).toEqual([
      "0",
      "3600",
      "abc",
      "{}",
    ]);
    expect(buildGetArgs(true, 60, "abc", { cost: 2 })).toEqual([
      "1",
      "60",
      "abc",
      '{"cost":2}',
    ]);
  });

  it("puts ext args at ARGV[7] and reserved options last", () => {
    expect(
      buildPutArgs(1024, true, 3600, "h", "v", 0, ["mru"], { cost: 2 }),
    ).toEqual(["1024", "1", "3600", "h", "v", "0", "mru", '{"cost":2}']);
    expect(buildPutArgs(1024, false, 0, "h", "v", 30)).toEqual([
      "1024",
      "0",
      "0",
      "h",
      "v",
      "30",
      "{}",
    ]);
  });

  it("encodes options and rejects non-JSON values", () => {
    expect(encodeOptions()).toBe("{}");
    expect(encodeOptions({ a: 1 })).toBe('{"a":1}');
    expect(() => encodeOptions({ bad: 1n })).toThrow(TypeError);
  });
});

describe("LruScripts", () => {
  it("declares the LRU scripts and zset index", () => {
    const scripts = new LruScripts();
    expect(scripts.getScriptText).toBe(LRU_GET_SCRIPT);
    expect(scripts.putScriptText).toBe(LRU_PUT_SCRIPT);
    expect(scripts.vacuumScriptText).toBe(VACUUM_SCRIPT);
    expect(scripts.indexStructure).toBe("zset");
    expect(scripts.calcExtArgs()).toBeUndefined();
  });

  it("computes GDSF cost and LRU-TR reject_p extra args with validation", () => {
    const gdsf = new GdsfScripts();
    expect(gdsf.calcExtArgs()).toEqual(["1"]);
    expect(gdsf.calcExtArgs({ cost: 2.5 })).toEqual(["2.5"]);
    expect(gdsf.calcExtArgs({ cost: "3" })).toEqual(["3"]);
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, "abc"]) {
      expect(() => gdsf.calcExtArgs({ cost: bad })).toThrow(Error);
    }

    const lruTr = new LruTrScripts();
    expect(lruTr.calcExtArgs()).toEqual(["0.5"]);
    expect(lruTr.calcExtArgs({ reject_p: 0.25 })).toEqual(["0.25"]);
    expect(new LruTrScripts(1).calcExtArgs()).toEqual(["1"]);
    for (const bad of [-0.1, 1.1, Number.NaN, "abc"]) {
      expect(() => lruTr.calcExtArgs({ reject_p: bad })).toThrow(Error);
    }
    expect(() => new LruTrScripts(2)).toThrow(Error);
  });

  it("declares MRU and RR specifics", () => {
    expect(new MruScripts().calcExtArgs()).toEqual(["mru"]);
    expect(new RrScripts().indexStructure).toBe("set");
  });
});
