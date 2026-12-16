import { describe, expect, it } from "vitest";
import Redis from "ioredis";
import { createAdapter } from "../src/adapters/create.ts";
import { IORedisAdapter, keySlot } from "../src/adapters/ioredis.ts";
import { createValkeyGlideAdapter } from "../src/adapters/valkey-glide.ts";
import { BunRedisAdapter, createBunRedisAdapter } from "../src/adapters/bun-redis.ts";
import { NodeRedisAdapter } from "../src/adapters/node-redis.ts";
import type { ScriptText } from "../src/scripts.ts";
import { FakeAdapter, FakeNodeRedisClient } from "./_fake_adapter.ts";
import { lruPolicy } from "../src/index.ts";

const SCRIPT = "return 1" as ScriptText;
const BINARY = new Uint8Array([0xc3, 0x28, 0xff]);

/** Decodes what a client received back into comparable JS values. */
function plain(value: unknown): unknown {
  if (value instanceof Uint8Array) return [...value];
  if (Array.isArray(value)) return value.map(plain);
  return value;
}

class NOSCRIPT extends Error {
  constructor() {
    super("NOSCRIPT No matching script. Please use EVAL.");
  }
}

describe("ioredis keySlot", () => {
  it("matches the CRC16 check value and known slots", () => {
    expect(keySlot("123456789")).toBe(0x31c3);
    expect(keySlot("foo")).toBe(12182);
    expect(keySlot("bar")).toBe(5061);
  });

  it("hashes the first non-empty tag only", () => {
    expect(keySlot("{user1000}.following")).toBe(keySlot("{user1000}.followers"));
    expect(keySlot("{user1000}.following")).toBe(keySlot("user1000"));
    // An unterminated tag is not a tag.
    expect(keySlot("a{b}c")).toBe(keySlot("b"));
    expect(keySlot("a{b")).toBe(keySlot("a{b"));
  });
});

function fakeIORedis(options: { cluster?: boolean; nodes?: number } = {}) {
  const calls: { command: string; args: unknown[] }[] = [];
  const keysPerNode = new Map<number, string[]>();
  let noscript = true;
  const node = (index: number) => ({
    async callBuffer(command: string, args: unknown[]) {
      calls.push({ command, args });
      if (command === "EVALSHA") {
        if (noscript) {
          noscript = false;
          throw new NOSCRIPT();
        }
        return "sha";
      }
      if (command === "EVAL") return "eval";
      if (command === "SCAN") {
        const all = keysPerNode.get(index) ?? [];
        // Two pages per node, whatever the cursor asked for.
        return args[0] === "0"
          ? [Buffer.from("7"), all.map((k) => Buffer.from(k))]
          : [Buffer.from("0"), []];
      }
      return 1;
    },
  });
  const client = {
    async callBuffer(command: string, args: unknown[]) {
      calls.push({ command, args });
      if (command === "EVALSHA") {
        if (noscript) {
          noscript = false;
          throw new NOSCRIPT();
        }
        return "sha";
      }
      if (command === "EVAL") return "eval";
      if (command === "SCAN") return [Buffer.from("0"), [Buffer.from("s:1")]];
      return 1;
    },
    del: async () => 1,
    unlink: async (keys: string[]) => {
      calls.push({ command: "UNLINK", args: keys });
      return keys.length;
    },
    zcard: async () => 3,
    scard: async () => 2,
    ...(options.cluster
      ? {
          nodes: (role: string) => {
            calls.push({ command: "NODES", args: [role] });
            return Array.from({ length: options.nodes ?? 1 }, (_, i) => node(i));
          },
        }
      : {}),
  };
  return { client, calls, keysPerNode };
}

describe("IORedisAdapter", () => {
  it("retries with EVAL on NOSCRIPT and passes binary arguments as copies", async () => {
    const { client, calls } = fakeIORedis();
    const adapter = new IORedisAdapter(client, false);
    expect(await adapter.runScript(SCRIPT, ["k"], ["a", BINARY])).toBe("eval");
    expect(calls.map((c) => c.command)).toEqual(["EVALSHA", "EVAL"]);
    expect(String(calls[0]!.args[0])).toMatch(/^[0-9a-f]{40}$/);
    expect(calls[1]!.args[0]).toBe(SCRIPT);
    const [, numkeys, key, ...args] = calls[1]!.args as unknown[];
    expect(numkeys).toBe(1);
    expect(key).toBe("k");
    expect(args[0]).toBe("a");
    expect(args[1]).toBeInstanceOf(Buffer);
    expect(args[1]).not.toBe(BINARY);
    expect(plain(args[1])).toEqual([...BINARY]);
  });

  it("propagates other errors without retrying", async () => {
    const { client } = fakeIORedis();
    client.callBuffer = async () => {
      throw new Error("LOADING server is busy");
    };
    const adapter = new IORedisAdapter(client, false);
    await expect(adapter.runScript(SCRIPT, [], [])).rejects.toThrow("LOADING");
  });

  it("scans one standalone node page by page", async () => {
    const { client } = fakeIORedis();
    const keys = [];
    for await (const key of new IORedisAdapter(client, false).scanIter("p:*")) keys.push(key);
    expect(keys).toEqual(["s:1"]);
  });

  it("scans every master node of a cluster", async () => {
    const { client, calls, keysPerNode } = fakeIORedis({ cluster: true, nodes: 2 });
    keysPerNode.set(0, ["a"]);
    keysPerNode.set(1, ["b", "c"]);
    const keys = [];
    for await (const key of new IORedisAdapter(client, true).scanIter("p:*")) keys.push(key);
    expect(keys.sort()).toEqual(["a", "b", "c"]);
    expect(calls.find((c) => c.command === "NODES")!.args).toEqual(["master"]);
  });

  it("sends cluster unlink as one command per hash slot", async () => {
    const { client, calls } = fakeIORedis({ cluster: true });
    const adapter = new IORedisAdapter(client, true);
    expect(await adapter.unlink("foo", "{user1000}.a", "{user1000}.b", "bar")).toBe(4);
    const groups = calls.filter((c) => c.command === "UNLINK").map((c) => c.args as string[]);
    expect(groups.map((g) => g.length).sort()).toEqual([1, 1, 2]);
    expect(groups.find((g) => g.length === 2)).toEqual(["{user1000}.a", "{user1000}.b"]);
    for (const group of groups) {
      expect(new Set(group.map(keySlot)).size).toBe(1);
    }
  });

  it("sends standalone unlink as a single command and forwards the rest", async () => {
    const { client, calls } = fakeIORedis();
    const adapter = new IORedisAdapter(client, false);
    expect(await adapter.unlink("foo", "bar")).toBe(2);
    expect(calls).toEqual([{ command: "UNLINK", args: ["foo", "bar"] }]);
    expect(await adapter.zcard("z")).toBe(3);
    expect(await adapter.scard("s")).toBe(2);
  });

  it("rejects non-object clients", () => {
    expect(() => new IORedisAdapter(null as never, false)).toThrow(TypeError);
  });
});

function fakeGlide(cluster: boolean) {
  const calls: { script: unknown; options: unknown; scan?: [unknown, unknown] }[] = [];
  let finished = false;
  class ClusterScanCursor {
    isFinished() {
      return finished;
    }
  }
  class Script {
    constructor(readonly code: string) {}
  }
  // Shaped like the runtime the client family registry builds: a cursor class
  // only for a cluster client.
  const module = cluster
    ? { Script, Decoder: { Bytes: 0, String: 1 }, ClusterScanCursor }
    : { Script, Decoder: { Bytes: 0, String: 1 } };
  const client = {
    async invokeScript(script: unknown, options: unknown) {
      calls.push({ script, options });
      return Buffer.from([0xc3, 0xff]);
    },
    async scan(cursor: unknown, options: unknown): Promise<[unknown, Buffer[]]> {
      calls.push({ script: null, options, scan: [cursor, [Buffer.from("k")]] });
      // End right after the first page: a finished cluster cursor, or "0".
      finished = true;
      return [cluster ? new ClusterScanCursor() : "0", [Buffer.from("k")]];
    },
    del: async (keys: unknown[]) => keys.length,
    unlink: async (keys: unknown[]) => keys.length,
    zcard: async () => 3,
    scard: async () => 2,
  };
  return { client, module, calls };
}

describe("ValkeyGlideAdapter", () => {
  it("invokes scripts with the bytes decoder and one handle per script text", async () => {
    const a = fakeGlide(false);
    const b = fakeGlide(false);
    // Two clients of one installation share the module, hence the handles.
    b.module = a.module;
    const first = createValkeyGlideAdapter(a.client, a.module);
    const second = createValkeyGlideAdapter(b.client, b.module);
    await first.runScript(SCRIPT, ["k"], [BINARY]);
    await second.runScript(SCRIPT, ["k"], []);
    expect(a.calls[0]!.options).toEqual({
      keys: ["k"],
      args: [Buffer.from(BINARY)],
      decoder: 0,
    });
    expect(a.calls[0]!.script).toBe(b.calls[0]!.script);
    expect(a.calls[0]!.script).toBeInstanceOf(a.module.Script);
    expect(first.binarySafe).toBe(true);
  });

  it("ends a standalone scan at cursor 0", async () => {
    const { client, module, calls } = fakeGlide(false);
    const keys = [];
    for await (const key of createValkeyGlideAdapter(client, module).scanIter("p:*"))
      keys.push(key);
    expect(keys).toEqual(["k"]);
    expect(calls[0]!.scan![0]).toBe("0");
    expect(calls[0]!.options).toEqual({ match: "p:*", decoder: 0 });
  });

  it("walks a cluster scan with cursor objects until finished", async () => {
    const { client, module, calls } = fakeGlide(true);
    const keys = [];
    for await (const key of createValkeyGlideAdapter(client, module).scanIter("p:*"))
      keys.push(key);
    expect(keys).toEqual(["k"]);
    expect(calls[0]!.scan![0]).toBeInstanceOf(module.ClusterScanCursor);
  });

  it("forwards list-taking commands", async () => {
    const { client, module } = fakeGlide(false);
    const adapter = createValkeyGlideAdapter(client, module);
    expect(await adapter.unlink("a", "b")).toBe(2);
    expect(await adapter.delete("a")).toBe(1);
    expect(await adapter.zcard("z")).toBe(3);
    expect(await adapter.scard("s")).toBe(2);
  });

  it("rejects non-object clients", () => {
    expect(() => createValkeyGlideAdapter(undefined as never, fakeGlide(false).module)).toThrow(
      TypeError,
    );
  });
});

function fakeBun() {
  const calls: { command: string; args: unknown[]; options: unknown }[] = [];
  let noscript = true;
  const client = {
    async send(command: string, args: unknown[], options: unknown) {
      calls.push({ command, args, options });
      if (command === "EVALSHA") {
        if (noscript) {
          noscript = false;
          throw new NOSCRIPT();
        }
        return "sha";
      }
      if (command === "EVAL") return "eval";
      return 5;
    },
  };
  return { client, calls };
}

describe("BunRedisAdapter", () => {
  it("is not binary-safe and asks for buffer replies anyway", async () => {
    const { client, calls } = fakeBun();
    const adapter = createBunRedisAdapter(client);
    expect(adapter.binarySafe).toBe(false);
    await adapter.runScript(SCRIPT, ["k"], [BINARY]);
    expect(calls[0]).toEqual({
      command: "EVALSHA",
      args: [expect.stringMatching(/^[0-9a-f]{40}$/), 1, "k", Buffer.from(BINARY)],
      options: { buffer: true },
    });
  });

  it("retries with EVAL on NOSCRIPT", async () => {
    const { client, calls } = fakeBun();
    expect(await createBunRedisAdapter(client).runScript(SCRIPT, [], [])).toBe("eval");
    expect(calls.map((c) => c.command)).toEqual(["EVALSHA", "EVAL"]);
    expect(calls[1]!.args.slice(0, 2)).toEqual([SCRIPT, 0]);
  });

  it("runs every plain command through send", async () => {
    const { client, calls } = fakeBun();
    client.send = (async (command: string, args: unknown[]) => {
      calls.push({ command, args, options: { buffer: true } });
      if (command === "SCAN") return args[0] === "0" ? ["9", ["a"]] : ["0", [Buffer.from("b")]];
      return 5;
    }) as never;
    const adapter = createBunRedisAdapter(client);
    const keys = [];
    for await (const key of adapter.scanIter("p:*")) keys.push(key);
    expect(keys).toEqual(["a", "b"]);
    expect(calls[0]!.args).toEqual(["0", "MATCH", "p:*"]);
    expect(await adapter.unlink("a")).toBe(5);
    expect(await adapter.delete("a")).toBe(5);
    expect(await adapter.zcard("z")).toBe(5);
    expect(await adapter.scard("s")).toBe(5);
    expect(calls.slice(-4).map((c) => [c.command, c.args])).toEqual([
      ["UNLINK", ["a"]],
      ["DEL", ["a"]],
      ["ZCARD", ["z"]],
      ["SCARD", ["s"]],
    ]);
  });

  it("rejects non-object clients", () => {
    expect(() => createBunRedisAdapter("redis://x" as never)).toThrow(TypeError);
  });
});

describe("createAdapter", () => {
  it("rejects an unknown family", async () => {
    await expect(createAdapter(new FakeNodeRedisClient(), "acme" as never)).rejects.toThrow(
      "Unknown client family",
    );
  });

  it("detects node-redis without confusing it with the other families", async () => {
    expect(await createAdapter(new FakeNodeRedisClient())).toBeInstanceOf(NodeRedisAdapter);
  });

  it("detects real ioredis clients by class, standalone and cluster", async () => {
    const standalone = new Redis({ lazyConnect: true });
    const cluster = new Redis.Cluster([{ host: "127.0.0.1", port: 6379 }], { lazyConnect: true });
    standalone.on("error", () => {});
    cluster.on("error", () => {});
    try {
      expect(await createAdapter(standalone)).toBeInstanceOf(IORedisAdapter);
      expect(await createAdapter(cluster)).toBeInstanceOf(IORedisAdapter);
      expect(await createAdapter(cluster, "ioredis")).toBeInstanceOf(IORedisAdapter);
    } finally {
      standalone.disconnect();
      cluster.disconnect();
    }
  });

  it("detects an ioredis-shaped client without the class", async () => {
    const { client } = fakeIORedis({ cluster: true });
    expect(await createAdapter(client)).toBeInstanceOf(IORedisAdapter);
  });

  it("rejects a client that contradicts the declared family", async () => {
    await expect(createAdapter(new FakeNodeRedisClient(), "ioredis")).rejects.toThrow(
      'Client does not match the declared family "ioredis"',
    );
    await expect(createAdapter(new Redis({ lazyConnect: true }), "valkey-glide")).rejects.toThrow(
      'Client does not match the declared family "valkey-glide"',
    );
  });

  it("reports the bun family as unavailable outside Bun", async () => {
    await expect(createAdapter({ send() {}, close() {}, onclose: null }, "bun")).rejects.toThrow(
      'requires the "bun" module',
    );
  });

  it("lists the installed families for an unsupported client", async () => {
    await expect(createAdapter({ unrelated: true })).rejects.toThrow(
      /Unsupported client type: object\. Supported client families: node-redis, ioredis, valkey-glide\./,
    );
    await expect(createAdapter(null)).rejects.toThrow(TypeError);
  });
});

describe("binary-safety boundary", () => {
  const putOptions = { maxsize: 100, updateTtl: true, ttl: 600 };

  it("refuses a binary cache value through a text-only adapter", async () => {
    const backend = new FakeAdapter();
    backend.binarySafe = false;
    await expect(
      lruPolicy.put(backend, "p:", "blob", [], {
        ...putOptions,
        value: new Uint8Array([0xc3, 0xff]),
      }),
    ).rejects.toThrow(
      "The client adapter cannot carry binary cache values; use a text serializer such as json",
    );
    expect(backend.calls).toEqual([]);
    // The same adapter still stores text.
    await lruPolicy.put(backend, "p:", "text", [], { ...putOptions, value: '{"n":1}' });
    expect(backend.entries.size).toBe(1);
  });

  it("stores binary through a byte-safe adapter", async () => {
    const backend = new FakeAdapter();
    await lruPolicy.put(backend, "p:", "blob", [], {
      ...putOptions,
      value: new Uint8Array([0xc3, 0xff]),
    });
    expect([...backend.entries.values()]).toEqual([new Uint8Array([0xc3, 0xff])]);
  });
});
