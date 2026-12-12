import { z } from "zod";
import { TenantEnvelope } from "../tenant/names";
import { EventName } from "./catalog";

// The messages on the events queue (learn-mcp-step-21-events): what the
// producers (the tools that record an event, the fan-out step) send and the
// consumer (src/events/consumer.ts) reads, checked by the same schema on both
// sides.
//
// Every message carries the step 7 tenant envelope: the company, the user it
// is for, and the request that started it. The consumer never trusts it as
// proof: it re-checks the company (and, before a delivery, the user's
// membership) in D1 when the message runs.
//
// Messages carry IDs, never payloads or callback URLs: the event is read back
// from Neon under the envelope's company, and the URL and secret stay in the
// subscriber's UserState object. So a message on its own can't send anything
// anywhere, and an event can only ever be read inside its own company.

/** Find the company's subscribers to this event and queue one delivery each. */
const EventFanout = z.object({
  v: z.literal(1),
  kind: z.literal("event.fanout"),
  envelope: TenantEnvelope,
  eventId: z.string().regex(/^evt_[0-9a-f]{32}$/),
});

/** Send one event to one subscriber. The envelope's user is the subscriber. */
const EventDeliver = z.object({
  v: z.literal(1),
  kind: z.literal("event.deliver"),
  envelope: TenantEnvelope,
  subscriptionId: z.string().regex(/^sub_[0-9a-f]{32}$/),
  eventId: z.string().regex(/^evt_[0-9a-f]{32}$/),
  name: EventName,
});

export const EventsMessage = z.discriminatedUnion("kind", [EventFanout, EventDeliver]);
export type EventsMessage = z.infer<typeof EventsMessage>;
export type EventFanout = z.infer<typeof EventFanout>;
export type EventDeliver = z.infer<typeof EventDeliver>;
