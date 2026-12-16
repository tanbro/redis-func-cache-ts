import { describe, expect, it } from "vitest";
import {
  encodedToBytes,
  isSerializerName,
  jsonSerializer,
  resolveSerializer,
  SERIALIZER_NAMES,
} from "../src/serializers.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

describe("jsonSerializer", () => {
  it("round-trips JSON values", () => {
    const value = { a: 1, b: [true, null, "text"], c: { nested: -2.5 } };
    const encoded = jsonSerializer.serialize(value);
    expect(typeof encoded).toBe("string");
    const bytes = encodedToBytes(encoded);
    expect(jsonSerializer.deserialize(bytes)).toEqual(value);
  });

  it("handles top-level null and empty string", () => {
    expect(jsonSerializer.serialize(null)).toBe("null");
    expect(jsonSerializer.deserialize(encoder.encode("null"))).toBeNull();
    expect(jsonSerializer.deserialize(encoder.encode('""'))).toBe("");
  });

  it("throws for values JSON cannot produce text for", () => {
    expect(() => jsonSerializer.serialize(undefined)).toThrow(TypeError);
    expect(() => jsonSerializer.serialize(() => {})).toThrow(TypeError);
    expect(() => jsonSerializer.serialize(Symbol("x"))).toThrow(TypeError);
    expect(() => jsonSerializer.serialize(1n)).toThrow(TypeError);
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() => jsonSerializer.serialize(circular)).toThrow(TypeError);
  });

  it("propagates invalid JSON decode errors", () => {
    expect(() => jsonSerializer.deserialize(encoder.encode("{bad"))).toThrow(SyntaxError);
  });

  it("deserializes UTF-8 text from bytes", () => {
    const bytes = encoder.encode(JSON.stringify({ text: "缓存" }));
    expect(jsonSerializer.deserialize(bytes)).toEqual({ text: "缓存" });
    expect(decoder.decode(encodedToBytes(jsonSerializer.serialize("值")))).toBe('"值"');
  });
});
describe("serializer registry", () => {
  it("lists the built-in names", () => {
    expect(SERIALIZER_NAMES).toEqual(["json", "superjson", "msgpack", "cbor"]);
    expect(isSerializerName("json")).toBe(true);
    expect(isSerializerName("pickle")).toBe(false);
    expect(isSerializerName(42)).toBe(false);
  });

  it("resolves json to the built-in serializer", async () => {
    expect(await resolveSerializer("json")).toBe(jsonSerializer);
  });

  it("rejects unknown names with a TypeError listing the registry", () => {
    expect(() => resolveSerializer("pickle" as never)).toThrow(TypeError);
    expect(() => resolveSerializer("pickle" as never)).toThrow(/json, superjson, msgpack, cbor/);
    expect(() => resolveSerializer(42 as never)).toThrow(TypeError);
  });

  it("memoizes each name", async () => {
    expect(await resolveSerializer("msgpack")).toBe(await resolveSerializer("msgpack"));
    expect(await resolveSerializer("cbor")).toBe(await resolveSerializer("cbor"));
    expect(await resolveSerializer("superjson")).toBe(await resolveSerializer("superjson"));
  });
});

describe("superjsonSerializer", () => {
  const resolve = () => resolveSerializer("superjson");

  it("round-trips JSON values as text", async () => {
    const serializer = await resolve();
    const value = { a: 1, b: "文本" };
    const encoded = serializer.serialize(value);
    expect(typeof encoded).toBe("string");
    expect(serializer.deserialize(encodedToBytes(encoded))).toEqual(value);
  });

  it("preserves JS types JSON silently loses", async () => {
    const serializer = await resolve();
    const value = {
      date: new Date(Date.UTC(2026, 0, 2, 3, 4, 5)),
      map: new Map([["k", 1]]),
      set: new Set([1, 2]),
      big: 123n,
      re: /ab+c/gi,
      nan: Number.NaN,
      inf: Number.POSITIVE_INFINITY,
    };
    const restored = serializer.deserialize(
      encodedToBytes(serializer.serialize(value)),
    ) as typeof value;
    expect(restored.date).toBeInstanceOf(Date);
    expect(restored.date.getTime()).toBe(value.date.getTime());
    expect(restored.map).toBeInstanceOf(Map);
    expect(restored.map.get("k")).toBe(1);
    expect(restored.set).toBeInstanceOf(Set);
    expect([...restored.set]).toEqual([1, 2]);
    expect(restored.big).toBe(123n);
    expect(restored.re).toBeInstanceOf(RegExp);
    expect(restored.re.source).toBe("ab+c");
    expect(Number.isNaN(restored.nan)).toBe(true);
    expect(restored.inf).toBe(Number.POSITIVE_INFINITY);
  });
});

describe("msgpackSerializer", () => {
  const resolve = () => resolveSerializer("msgpack");

  it("round-trips plain values as bytes", async () => {
    const serializer = await resolve();
    const value = { a: 1, b: [true, null, "文本"], c: { nested: -2.5 } };
    const encoded = serializer.serialize(value);
    expect(encoded).toBeInstanceOf(Uint8Array);
    expect(serializer.deserialize(encodedToBytes(encoded))).toEqual(value);
  });

  it("preserves Date", async () => {
    const serializer = await resolve();
    const date = new Date(Date.UTC(2026, 0, 2, 3, 4, 5));
    const restored = serializer.deserialize(encodedToBytes(serializer.serialize(date))) as Date;
    expect(restored).toBeInstanceOf(Date);
    expect(restored.getTime()).toBe(date.getTime());
  });

  it("round-trips top-level primitives", async () => {
    const serializer = await resolve();
    expect(serializer.deserialize(encodedToBytes(serializer.serialize(42)))).toBe(42);
    expect(serializer.deserialize(encodedToBytes(serializer.serialize("x")))).toBe("x");
    expect(serializer.deserialize(encodedToBytes(serializer.serialize(null)))).toBeNull();
  });
});

describe("cborSerializer", () => {
  const resolve = () => resolveSerializer("cbor");

  it("round-trips plain values as bytes", async () => {
    const serializer = await resolve();
    const value = { a: 1, b: [true, null, "文本"], c: { nested: -2.5 } };
    const encoded = serializer.serialize(value);
    expect(encoded).toBeInstanceOf(Uint8Array);
    expect(serializer.deserialize(encodedToBytes(encoded))).toEqual(value);
  });

  it("preserves JS types", async () => {
    const serializer = await resolve();
    const value = {
      date: new Date(Date.UTC(2026, 0, 2, 3, 4, 5)),
      map: new Map([["k", 1]]),
      set: new Set([1, 2]),
      big: 123n,
    };
    const restored = serializer.deserialize(
      encodedToBytes(serializer.serialize(value)),
    ) as typeof value;
    expect(restored.date).toBeInstanceOf(Date);
    expect(restored.date.getTime()).toBe(value.date.getTime());
    expect(restored.map).toBeInstanceOf(Map);
    expect(restored.map.get("k")).toBe(1);
    expect(restored.set).toBeInstanceOf(Set);
    expect([...restored.set]).toEqual([1, 2]);
    expect(restored.big).toBe(123n);
  });
});

describe("defineSerializer", () => {
  it("builds a Serializer from a function pair", async () => {
    const { defineSerializer } = await import("../src/serializers.ts");
    const serializer = defineSerializer(
      (value) => JSON.stringify(value),
      (data) => JSON.parse(new TextDecoder().decode(data)),
    );
    expect(serializer.serialize({ a: 1 })).toBe('{"a":1}');
    expect(serializer.deserialize(new TextEncoder().encode('{"a":1}'))).toEqual({ a: 1 });
    const cache = await import("../src/cache.ts");
    const instance = await cache.FuncCache.create({
      client: new (await import("./_fake_adapter.ts")).FakeNodeRedisClient(),
      policy: (await import("../src/policies/index.ts")).lruPolicy,
    });
    const wrapped = instance.wrap("custom", (n: number) => ({ n }), { serializer });
    await wrapped(1);
    expect(await wrapped(1)).toEqual({ n: 1 });
  });

  it("rejects non-function members", async () => {
    const { defineSerializer } = await import("../src/serializers.ts");
    expect(() => defineSerializer("nope" as never, (d) => d)).toThrow(TypeError);
    expect(() => defineSerializer(() => "x", undefined as never)).toThrow(TypeError);
  });
});
