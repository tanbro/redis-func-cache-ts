import assert from "node:assert/strict";
import { createClient } from "redis";
import { FuncCache } from "../src/index.ts";
import { createNodeRedisAdapter } from "../src/adapters/node-redis.ts";
import { startRedisServer } from "../tests/_redis_server.ts";

const server = await startRedisServer();
try {
  const client = createClient({ url: server.url });
  client.on("error", () => {});
  await client.connect();
  try {
    const cache = new FuncCache({
      adapter: createNodeRedisAdapter(client),
      prefix: "bun-smoke:",
    });
    let runs = 0;
    const wrapped = cache.wrap("bun-smoke-fn", async (x: number) => {
      runs += 1;
      return { value: x * 2 };
    });
    assert.deepEqual(await wrapped(21), { value: 42 });
    assert.deepEqual(await wrapped(21), { value: 42 });
    assert.equal(runs, 1);
    assert.equal(await cache.getSize(), 1);
    assert.equal(await cache.vacuum(), 0);
    assert.ok((await cache.purge()) > 0);
    console.log("bun smoke ok");
  } finally {
    await client.quit();
  }
} finally {
  await server.stop();
}
