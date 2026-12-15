import type { FuncCache } from "../src/index.ts";

export function decoratorSyntaxCheck(cache: FuncCache) {
  class Service {
    base = 1;

    @cache.decorate("service:load", { ttl: 60 })
    async load(id: string): Promise<number> {
      return this.base + id.length;
    }

    @cache.decorate("service:static", { excludes: [[0, "session"]] })
    static async loadStatic(input: { id: string; session: string }): Promise<string> {
      return `${input.id}:${input.session}`;
    }
  }
  return Service;
}
