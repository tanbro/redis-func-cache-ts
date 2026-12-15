/**
 * Serialization formats — port of Python `serializers.py`.
 *
 * JSON is the built-in default. A serializer only maps values to/from bytes;
 * cache misses are detected from the raw Redis reply before deserialization,
 * so no reserved sentinel value is needed. Serializer errors propagate to the
 * caller.
 */

export type Encoded = string | Uint8Array;

export interface Serializer {
  serialize(value: unknown): Encoded;
  deserialize(data: Uint8Array): unknown;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function encodedToBytes(value: Encoded): Uint8Array {
  return typeof value === "string" ? textEncoder.encode(value) : value;
}

export const jsonSerializer: Serializer = {
  serialize(value: unknown): string {
    const text = JSON.stringify(value);
    if (text === undefined) {
      throw new TypeError("JSON serializer cannot encode this value");
    }
    return text;
  },

  deserialize(data: Uint8Array): unknown {
    return JSON.parse(textDecoder.decode(data));
  },
};
