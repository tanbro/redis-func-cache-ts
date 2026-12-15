import { createClient } from "redis";
import { FuncCache } from "../../src/index.ts";
import { createNodeRedisAdapter } from "../../src/adapters/node-redis.ts";

const [url, prefix, name, argText] = process.argv.slice(2);
if (!url || !prefix || !name || argText === undefined) {
  throw new Error(
    "usage: cross_process_child.ts <url> <prefix> <name> <arg-json>",
  );
}

const client = createClient({ url });
client.on("error", () => {});
await client.connect();
const cache = new FuncCache({
  adapter: createNodeRedisAdapter(client),
  prefix,
});
let executed = false;
const wrapped = cache.wrap(name, async (arg: unknown) => {
  executed = true;
  return { from: "child", arg };
});
const result = await wrapped(JSON.parse(argText));
await client.quit();
console.log(JSON.stringify({ result, executed }));
