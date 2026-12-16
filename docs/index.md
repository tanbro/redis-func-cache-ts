---
layout: home
hero:
  name: redis-func-cache
  text: Cache function results in Redis
  tagline: Wrap functions and decorate class methods on Node.js and Bun.
  actions:
    - theme: brand
      text: Quickstart
      link: /guide/quickstart
---

## Install

Pack the current checkout with `npm ci` and `npm pack`. Then install the tarball in your app.

```sh
npm install /path/to/redis-func-cache-0.1.0-alpha.3.tgz redis
```

The published npm `alpha` tag still points to the scaffold release.

## Wrap a function

Given a connected Redis client:

```js
import { FuncCache } from "redis-func-cache";

const cache = await FuncCache.create({ client });
const getProduct = cache.wrap("catalog:get-product:v1", async (id) => ({ id }));
console.log(await getProduct("p-1"));
```

The [Quickstart](/guide/quickstart) includes the connection setup and shows how to verify a cache hit.
