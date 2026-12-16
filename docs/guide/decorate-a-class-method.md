# Decorate a class method

Use `@cache.decorate(name, options?)` on an async class method. The wrapper preserves the method's `this` binding.

```ts
import { randomUUID } from "node:crypto";
import { createClient } from "redis";
import { FuncCache } from "redis-func-cache";

const client = createClient({ url: process.env.REDIS_URL ?? "redis://127.0.0.1:6379" });
client.on("error", console.error);
await client.connect();

try {
  const cache = await FuncCache.create({
    client,
    prefix: `decorator-example:${randomUUID()}:`,
    ttl: 60,
  });

  class Catalog {
    constructor(private readonly productName: string) {}

    @cache.decorate("catalog:get-product:v1")
    async getProduct(id: string) {
      console.log(`Loading ${id}`);
      return { id, name: this.productName };
    }
  }

  const catalog = new Catalog("Coffee mug");
  console.log(await catalog.getProduct("p-1"));
  console.log(await catalog.getProduct("p-1"));
} finally {
  await client.quit();
}
```

Save this as `decorate.mts` in the project from the [Quickstart](./quickstart). Run it with a tool that transforms standard ECMAScript decorators:

```sh
npx tsx decorate.mts
```

Node's built-in type stripping cannot transform decorator syntax. If you compile with TypeScript, leave `experimentalDecorators` disabled so the compiler uses standard decorator semantics. For a plain JavaScript entry point, use [`cache.wrap()`](./quickstart).

Cache identity uses the explicit name and method arguments. Instance state such as `productName` is outside the cache key. If instances can return different results for the same arguments, include the distinguishing value in the arguments to the cached function or give them distinct cache namespaces. See [Name and invalidate cached functions](./naming-and-invalidation).
