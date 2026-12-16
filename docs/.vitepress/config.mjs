import { defineConfig } from "vitepress";

export default defineConfig({
  title: "redis-func-cache",
  description: "Cache function results in Redis or Valkey from Node.js and Bun.",
  themeConfig: {
    nav: [
      { text: "Guide", link: "/guide/quickstart" },
      { text: "API", link: "/api/" },
    ],
    sidebar: [
      {
        text: "Guide",
        items: [
          { text: "Quickstart", link: "/guide/quickstart" },
          { text: "Decorate a class method", link: "/guide/decorate-a-class-method" },
          { text: "Choose a Redis client", link: "/guide/choose-a-redis-client" },
          { text: "Name and invalidate cached functions", link: "/guide/naming-and-invalidation" },
          { text: "Configure expiration and eviction", link: "/guide/expiration-and-eviction" },
        ],
      },
      {
        text: "API",
        items: [
          { text: "API overview", link: "/api/" },
          { text: "API reference", link: "/api/reference/" },
        ],
      },
    ],
    socialLinks: [{ icon: "github", link: "https://github.com/tanbro/redis-func-cache-ts" }],
  },
});
