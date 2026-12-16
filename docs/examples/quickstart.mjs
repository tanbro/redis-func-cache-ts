import { randomUUID } from "node:crypto";
import { createClient } from "redis";
import { FuncCache } from "redis-func-cache";

const client = createClient({ url: process.env.REDIS_URL ?? "redis://127.0.0.1:6379" });
client.on("error", console.error);
await client.connect();

try {
  const cache = await FuncCache.create({
    client,
    prefix: `quickstart:${randomUUID()}:`,
    ttl: 60,
  });

  const getProduct = cache.wrap("catalog:get-product:v1", async (id) => {
    console.log(`Loading ${id}`);
    return { id, name: "Coffee mug" };
  });

  console.log(await getProduct("p-1"));
  const { result, stats } = await cache.statsContext(() => getProduct("p-1"));
  console.log(result);
  console.log(`hits=${stats.hit}, executions=${stats.exec}`);
} finally {
  await client.quit();
}
