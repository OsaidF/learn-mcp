import { describe, expect, it } from "vitest";
import { queueKind } from "../../src/queues";

// Step 18: each environment has its own queues, and the queue() handler routes
// a batch by the end of the queue's name. These pin that routing for every
// environment, and that a dead-letter queue is never consumed.

describe("queueKind: the same code consumes every environment's queues", () => {
  it.each([
    ["learn-mcp-step-18-order-imports", "order-imports"],
    ["learn-mcp-step-18-staging-order-imports", "order-imports"],
    ["learn-mcp-step-18-events", "events"],
    ["learn-mcp-step-18-staging-events", "events"],
  ] as const)("%s -> %s", (name, kind) => {
    expect(queueKind(name)).toBe(kind);
  });

  it("matches no dead-letter queue and no unknown queue", () => {
    for (const name of ["learn-mcp-step-18-order-imports-dlq", "learn-mcp-step-18-staging-events-dlq", "something-else"]) {
      expect(queueKind(name)).toBeUndefined();
    }
  });
});
