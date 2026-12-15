import { describe, expect, it } from "bun:test";
import { encodedToBytes, jsonSerializer } from "../src/serializers.ts";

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
    expect(() => jsonSerializer.deserialize(encoder.encode("{bad"))).toThrow(
      SyntaxError,
    );
  });

  it("deserializes UTF-8 text from bytes", () => {
    const bytes = encoder.encode(JSON.stringify({ text: "缓存" }));
    expect(jsonSerializer.deserialize(bytes)).toEqual({ text: "缓存" });
    expect(decoder.decode(encodedToBytes(jsonSerializer.serialize("值")))).toBe(
      '"值"',
    );
  });
});
