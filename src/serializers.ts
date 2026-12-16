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

export type SerializerName = "json" | "superjson" | "msgpack" | "cbor";

/**
 * A serializer selection: an instance, or the name of one in the registry.
 * Named selection mirrors the Python `SerializerSetterValueT` (name | pair);
 * `json` is always available, the others require the matching optional
 * peer dependency to be installed.
 */
export type SerializerSelection = SerializerName | Serializer;

export const SERIALIZER_NAMES: readonly SerializerName[] = ["json", "superjson", "msgpack", "cbor"];

const INSTALL_HINTS: Record<Exclude<SerializerName, "json">, string> = {
  superjson: "superjson",
  msgpack: "@msgpack/msgpack",
  cbor: "cbor-x",
};

export function isSerializerName(value: unknown): value is SerializerName {
  return typeof value === "string" && (SERIALIZER_NAMES as readonly string[]).includes(value);
}

/**
 * Build a custom {@link Serializer} from a pair of functions, mirroring the
 * Python `SerializerPairT` ergonomics. The object form stays the canonical
 * interface; this is a convenience for function-pair authors.
 */
export function defineSerializer(
  serialize: (value: unknown) => Encoded,
  deserialize: (data: Uint8Array) => unknown,
): Serializer {
  if (typeof serialize !== "function" || typeof deserialize !== "function") {
    throw new TypeError("serializer must provide serialize() and deserialize()");
  }
  return { serialize, deserialize };
}

const serializerLoaders: Record<SerializerName, () => Promise<Serializer>> = {
  json: async () => jsonSerializer,
  superjson: async () => {
    const { default: superjson } = await import("superjson");
    return {
      serialize: (value) => superjson.stringify(value),
      deserialize: (data) => superjson.parse(textDecoder.decode(data)),
    };
  },
  msgpack: async () => {
    const { encode, decode } = await import("@msgpack/msgpack");
    return {
      serialize: (value) => encode(value),
      deserialize: (data) => decode(data),
    };
  },
  cbor: async () => {
    const { encode, decode } = await import("cbor-x");
    return {
      serialize: (value) => encode(value),
      deserialize: (data) => decode(data),
    };
  },
};

const serializerPromises = new Map<SerializerName, Promise<Serializer>>();

/**
 * Lazy loaders for the named serializers. Binary formats return
 * `Uint8Array`; `superjson` returns text, like `json`.
 */

/**
 * Resolve a serializer name to an instance, memoized per name. Unknown
 * names fail fast with a `TypeError`; known names whose optional package
 * is missing fail with an `Error` carrying an install hint.
 */
export function resolveSerializer(name: SerializerName): Promise<Serializer> {
  if (!isSerializerName(name)) {
    throw new TypeError(
      `unknown serializer ${JSON.stringify(String(name))}, expected one of: ${SERIALIZER_NAMES.join(", ")}`,
    );
  }
  let promise = serializerPromises.get(name);
  if (promise === undefined) {
    promise = serializerLoaders[name]().catch((cause) => {
      serializerPromises.delete(name);
      const hint = INSTALL_HINTS[name as Exclude<SerializerName, "json">];
      throw new Error(
        `serializer "${name}" requires the optional dependency "${hint}" — install it to use it`,
        { cause },
      );
    });
    serializerPromises.set(name, promise);
  }
  return promise;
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
