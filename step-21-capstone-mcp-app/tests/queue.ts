import type { QueueMessage } from "../src/queues";

// A stand-in for a Cloudflare Queues message, so a test can hand the consumer
// exactly the delivery it wants (the same message twice, a third attempt...)
// and see whether it was acked or retried.

export type FakeMessage = QueueMessage & { acked: boolean; retried: { delaySeconds?: number } | null };

export function fakeMessage(body: unknown, attempts = 1): FakeMessage {
  const message: FakeMessage = {
    id: crypto.randomUUID(),
    body,
    attempts,
    acked: false,
    retried: null,
    ack() {
      message.acked = true;
    },
    retry(options = {}) {
      message.retried = options;
    },
  };
  return message;
}
