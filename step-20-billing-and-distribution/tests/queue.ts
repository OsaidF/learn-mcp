import type { QueueMessage } from "../src/import/consumer";
import type { ImportMessage } from "../src/import/message";

// A stand-in for a Cloudflare Queues message, so a test can hand the consumer
// exactly the delivery it wants (the same message twice, a third attempt...)
// and see whether it was acked or retried.

export type FakeMessage = QueueMessage & { acked: boolean; retried: { delaySeconds?: number } | null };

export function fakeMessage(body: ImportMessage | unknown, attempts = 1): FakeMessage {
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
