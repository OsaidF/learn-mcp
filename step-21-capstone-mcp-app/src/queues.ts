// Which consumer a queue batch belongs to (step 18), and what every consumer
// shares.
//
// Every environment has its own queues (wrangler.jsonc): a queue has exactly
// one consumer, so staging and production can't share one. Their names differ
// only at the start (learn-mcp-step-21-staging-events, learn-mcp-step-21-events),
// so the queue() handler routes by the END of the name. Adding an environment
// then needs no code change. A dead-letter queue ("...-dlq") matches nothing on
// purpose: it has no consumer, its messages wait for a person.
//
//   imports  CSV imports of supplier price lists and stock counts (the Queues
//            extra, src/import/consumer.ts)
//   events   stock.low, po.approved and delivery.received fan-outs and deliveries

export type QueueKind = "imports" | "events";

export function queueKind(queueName: string): QueueKind | undefined {
  if (queueName.endsWith("-imports")) return "imports";
  if (queueName.endsWith("-events")) return "events";
  return undefined;
}

/** What a consumer needs from a queue message: a structural type, so tests can pass their own. */
export type QueueMessage = {
  readonly id: string;
  readonly body: unknown;
  readonly attempts: number;
  ack(): void;
  retry(options?: { delaySeconds?: number }): void;
};

/** 30 s, 60 s, 120 s ... at most 10 minutes: a database that is waking up gets time to do so. */
export function retryDelaySeconds(attempts: number): number {
  return Math.min(30 * 2 ** Math.max(0, attempts - 1), 600);
}
