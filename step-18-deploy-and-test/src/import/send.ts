import { withSpan } from "../observability/spans";
import type { ImportMessage } from "./message";

// Sending an import's messages. One sendBatch call takes at most 100 messages
// and 256 KB in total (Cloudflare Queues limits), so the messages go in chunks
// that respect both. Each message is far below the 128 KB per-message limit:
// at most 50 lines of fields capped at 300 characters.

const MAX_MESSAGES_PER_SEND = 100;
// A little under 256 KB, leaving room for Cloudflare's own per-message metadata.
const MAX_BYTES_PER_SEND = 240_000;

/** Each sendBatch is a "queue.send" trace span with the queue's name and the message count. */
function sendChunk(queue: Queue<ImportMessage>, chunk: MessageSendRequest<ImportMessage>[]): Promise<void> {
  return withSpan("queue.send", { "messaging.destination.name": "order-imports", "messaging.batch.message_count": chunk.length }, async () => {
    await queue.sendBatch(chunk);
  });
}

export async function sendImportMessages(queue: Queue<ImportMessage>, messages: ImportMessage[]): Promise<void> {
  let chunk: MessageSendRequest<ImportMessage>[] = [];
  let bytes = 0;
  for (const body of messages) {
    const size = new TextEncoder().encode(JSON.stringify(body)).length;
    if (chunk.length === MAX_MESSAGES_PER_SEND || (chunk.length > 0 && bytes + size > MAX_BYTES_PER_SEND)) {
      await sendChunk(queue, chunk);
      chunk = [];
      bytes = 0;
    }
    chunk.push({ body, contentType: "json" });
    bytes += size;
  }
  if (chunk.length > 0) await sendChunk(queue, chunk);
}
