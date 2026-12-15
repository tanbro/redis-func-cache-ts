import { describe, expect, it } from "bun:test";
import * as entry from "../src/index.ts";

describe("scaffold", () => {
  it("typechecks, compiles, and imports the source tree", () => {
    // Placeholder until the first module is ported; replace with real
    // unit tests, then integration tests against testcontainers
    // (standalone + 3-node cluster per client family — see AGENTS.md).
    expect(Object.keys(entry)).toBeInstanceOf(Array);
  });
});
