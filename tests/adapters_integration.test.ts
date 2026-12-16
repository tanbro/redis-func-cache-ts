/**
 * The same end-to-end scenarios over the ioredis and valkey-glide client
 * families, standalone and on a three-node cluster. Each family is driven by
 * the client a user would hand over with its default options, so the binary
 * scenarios prove the adapters read bytes whatever the client's defaults say.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import Redis, { type Cluster } from "ioredis";
import { Decoder, GlideClient, GlideClusterClient } from "@valkey/valkey-glide";
import {
  FuncCache,
  lruClusterMultiplePolicy,
  lruClusterPolicy,
  lruMultiplePolicy,
  lruPolicy,
  type Client,
  type FuncCacheOptions,
  type Policy,
} from "../src/index.ts";
import { keySlot } from "../src/adapters/ioredis.ts";
import { startRedisCluster, startRedisServer } from "./_redis_server.ts";
import { sleep } from "./_process.ts";

interface Handle {
  client: Client;
  /** Raw read of one hash field, as the server stores it. */
  hashGet(key: string, field: string): Promise<Uint8Array | null>;
  hashLength(key: string): Promise<number>;
  serverKeySlot(key: string): Promise<number>;
  dispose(): Promise<void>;
}

interface Topology {
  /** Policies whose key pairs share one hash slot (required on a cluster). */
  single: Policy;
  multiple: Policy;
}

const STANDALONE: Topology = { single: lruPolicy, multiple: lruMultiplePolicy };
const CLUSTER: Topology = { single: lruClusterPolicy, multiple: lruClusterMultiplePolicy };

function addresses(urls: string[]): { host: string; port: number }[] {
  return urls.map((url) => {
    const parsed = new URL(url);
    return { host: parsed.hostname, port: Number(parsed.port) };
  });
}

/** One ioredis raw command, replies undecoded. */
function sendRaw(client: Redis | Cluster, command: string, args: string[]): Promise<unknown> {
  return client.callBuffer(command as never, args as never);
}

function ioredisHandle(client: Redis | Cluster, dispose: () => Promise<void>): Handle {
  client.on("error", () => {});
  return {
    client,
    async hashGet(key, field) {
      const value = await sendRaw(client, "HGET", [key, field]);
      return value === null ? null : new Uint8Array(value as ArrayBuffer);
    },
    hashLength: async (key) => await client.hlen(key),
    serverKeySlot: async (key) => (await sendRaw(client, "CLUSTER", ["KEYSLOT", key])) as number,
    dispose,
  };
}

function glideHandle(
  client: GlideClient | GlideClusterClient,
  dispose: () => Promise<void>,
): Handle {
  return {
    client,
    // The bytes decoder makes every reply a Buffer whatever the type union says.
    hashGet: async (key, field) =>
      (await client.hget(key, field, { decoder: Decoder.Bytes })) as Uint8Array | null,
    hashLength: async (key) => await client.hlen(key),
    serverKeySlot: async (key) =>
      (await client.customCommand(["CLUSTER", "KEYSLOT", key])) as number,
    dispose,
  };
}

const BINARY_VALUE = () => ({
  blob: new Uint8Array([0xc3, 0x28, 0xff, 0xfe, 0x00, 0x80, 0x41, 0xf0, 0x9f]),
  text: "héllo → 世界",
  list: [1, 2.5, true, null, false],
  nested: { deep: { deeper: ["x", "y"] } },
});

const SLOT_SAMPLES = [
  "foo",
  "123456789",
  "{user1000}.following",
  "{user1000}.followers",
  "a{b}c",
  "{}a",
  "a{b",
  "héllo",
  "fam:alpha:1",
];

function scenarios(title: string, topology: Topology, open: () => Promise<Handle>): void {
  describe(`integration: ${title}`, () => {
    let handle: Handle;
    let rootPrefix: string;

    const makeCache = async (
      suffix: string,
      options: Pick<FuncCacheOptions, "policy" | "serializer" | "factory"> = {},
    ) =>
      await FuncCache.create({
        client: handle.client,
        prefix: `${rootPrefix}${suffix}:`,
        policy: topology.single,
        serializer: "msgpack",
        ...options,
      });

    beforeAll(async () => {
      handle = await open();
      rootPrefix = `fam:${Date.now()}:${Math.random().toString(36).slice(2)}:`;
    });

    afterAll(async () => {
      if (handle) await handle.dispose();
    });

    it("caches binary values and stores them as raw bytes", async () => {
      const cache = await makeCache("single");
      const wrapped = cache.wrap("single", async (id: number) => ({ id, ...BINARY_VALUE() }));
      let runs = 0;
      const counting = cache.wrap("counted", async (id: number) => {
        runs += 1;
        return { id, ...BINARY_VALUE() };
      });
      const asJson = (value: typeof first) => ({ ...value, blob: [...value.blob] });
      const expected = asJson({ id: 7, ...BINARY_VALUE() });
      const first = await wrapped(7);
      expect(asJson(first)).toEqual(expected);
      expect(asJson(await wrapped(7))).toEqual(expected);
      expect(asJson(await counting(1))).toEqual(asJson(await counting(1)));
      expect(runs).toBe(1);

      // The stored field is binary, so the hits above cannot have come from text.
      const located = cache.policy.locate(cache.prefix, "single", [7]);
      const stored = await handle.hashGet(located.keys[1], located.hashValue);
      expect(stored).not.toBeNull();
      expect(() => new TextDecoder("utf-8", { fatal: true }).decode(stored!)).toThrow();
      expect(await cache.getSize()).toBe(2);
    });

    it("runs maintenance over multiple-keying pairs", async () => {
      const cache = await makeCache("multiple", { policy: topology.multiple });
      const names = ["alpha", "beta", "gamma", "delta"];
      for (const name of names) {
        const wrapped = cache.wrap(name, async (x: number) => `${name}:${x}`);
        expect(await wrapped(1)).toBe(`${name}:1`);
        expect(await wrapped(1)).toBe(`${name}:1`);
        expect(await wrapped(2)).toBe(`${name}:2`);
      }
      expect(await cache.getSize()).toBe(names.length * 2);
      expect(await cache.vacuum()).toBe(0);
      // Pairs of different names sit in different hash slots: a cluster
      // client has to split this batch to delete it at all.
      expect(await cache.purge()).toBe(names.length * 2);
      expect(await cache.getSize()).toBe(0);
    });

    it("vacuums index members whose hash fields expired", async () => {
      const cache = await makeCache("ghost");
      const wrapped = cache.wrap("ghost", async (x: number) => x, { ttl: 1 });
      expect(await wrapped(5)).toBe(5);
      const [, valueKey] = cache.policy.calcKeyPair(cache.prefix, "ghost");
      const deadline = Date.now() + 5000;
      while ((await handle.hashLength(valueKey)) > 0 && Date.now() < deadline) {
        await sleep(100);
      }
      expect(await handle.hashLength(valueKey)).toBe(0);
      expect(await cache.vacuum()).toBeGreaterThanOrEqual(1);
      expect(await cache.getSize()).toBe(0);
    });

    it("resolves a per-call client through a factory", async () => {
      const cache = await FuncCache.create({
        factory: () => handle.client,
        prefix: `${rootPrefix}factory:`,
        policy: topology.single,
      });
      const wrapped = cache.wrap("factory", async (x: number) => x * 3);
      expect(await wrapped(2)).toBe(6);
      expect(await wrapped(2)).toBe(6);
      expect(await cache.getSize()).toBe(1);
    });

    // Only a cluster-enabled server answers CLUSTER KEYSLOT.
    it.runIf(topology === CLUSTER)("computes hash slots the way the server does", async () => {
      for (const key of SLOT_SAMPLES) {
        expect(keySlot(key), key).toBe(await handle.serverKeySlot(key));
      }
    });
  });
}

scenarios("ioredis standalone", STANDALONE, async () => {
  const server = await startRedisServer();
  return ioredisHandle(new Redis(server.url), async () => {
    await server.stop();
  });
});

scenarios("ioredis cluster", CLUSTER, async () => {
  const server = await startRedisCluster();
  const handle = ioredisHandle(new Redis.Cluster(addresses(server.nodeUrls)), async () => {
    await server.stop();
  });
  await (handle.client as Cluster).ping();
  return handle;
});

scenarios("valkey-glide standalone", STANDALONE, async () => {
  const server = await startRedisServer();
  const client = await GlideClient.createClient({ addresses: addresses([server.url]) });
  return glideHandle(client, async () => {
    await client.close();
    await server.stop();
  });
});

scenarios("valkey-glide cluster", CLUSTER, async () => {
  const server = await startRedisCluster();
  const client = await GlideClusterClient.createClient({
    addresses: addresses(server.nodeUrls),
  });
  return glideHandle(client, async () => {
    await client.close();
    await server.stop();
  });
});
