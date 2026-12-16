# Quickstart

Use Node.js 22.18 or later, or Bun 1.2 or later, and a running Redis or Valkey server. This example connects to `redis://127.0.0.1:6379` by default. Set `REDIS_URL` to connect elsewhere.

The npm `alpha` tag currently points to `0.0.1-alpha.1`, which predates the cache API. From a checkout of this repository, create a package with:

```sh
npm ci
npm pack
```

In your app directory, install the generated tarball and the Redis client. Replace the path with the location of your tarball.

```sh
npm install /path/to/redis-func-cache-0.1.0-alpha.3.tgz redis
```

Save this as `quickstart.mjs`.

<<< ../examples/quickstart.mjs{js}

Run it with `node quickstart.mjs` or `bun quickstart.mjs`. Expect this output:

```text
Loading p-1
{ id: 'p-1', name: 'Coffee mug' }
{ id: 'p-1', name: 'Coffee mug' }
hits=1, executions=0
```

The first call runs the function and stores its result. The second call uses the same cache name and arguments. It retrieves the result from Redis, so `Loading p-1` appears once. Each run uses a fresh prefix, and its keys expire after 60 seconds of inactivity.

For class methods, see [Decorate a class method](./decorate-a-class-method). For other clients, see [Choose a Redis client](./choose-a-redis-client).
