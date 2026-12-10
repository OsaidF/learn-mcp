// Which consumer a queue batch belongs to (step 18).
//
// Every environment has its own queues (wrangler.jsonc): a queue has exactly
// one consumer, so staging and production can't share one. Their names differ
// only at the start (learn-mcp-step-18-staging-events, learn-mcp-step-18-events),
// so the queue() handler routes by the END of the name. Adding an environment
// then needs no code change. A dead-letter queue ("...-dlq") matches nothing on
// purpose: it has no consumer, its messages wait for a person.

export type QueueKind = "order-imports" | "events";

export function queueKind(queueName: string): QueueKind | undefined {
  if (queueName.endsWith("-order-imports")) return "order-imports";
  if (queueName.endsWith("-events")) return "events";
  return undefined;
}
