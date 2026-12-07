import type { ImportMessage } from "./message";

// Sending an import's messages. One sendBatch call takes at most 100 messages
// and 256 KB in total (Cloudflare Queues limits), so the messages go in chunks
// that respect both. Each message is far below the 128 KB per-message limit:
// at most 50 lines of fields capped at 300 characters.

const MAX_MESSAGES_PER_SEND = 100;
// A little under 256 KB, leaving room for Cloudflare's own per-message metadata.
const MAX_BYTES_PER_SEND = 240_000;

export async function sendImportMessages(queue: Queue<ImportMessage>, messages: ImportMessage[]): Promise<void> {
  let chunk: MessageSendRequest<ImportMessage>[] = [];
  let bytes = 0;
  for (const body of messages) {
    const size = new TextEncoder().encode(JSON.stringify(body)).length;
    if (chunk.length === MAX_MESSAGES_PER_SEND || (chunk.length > 0 && bytes + size > MAX_BYTES_PER_SEND)) {
      await queue.sendBatch(chunk);
      chunk = [];
      bytes = 0;
    }
    chunk.push({ body, contentType: "json" });
    bytes += size;
  }
  if (chunk.length > 0) await queue.sendBatch(chunk);
}
