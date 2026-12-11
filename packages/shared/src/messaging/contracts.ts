import { randomUUID } from "node:crypto";
import { z } from "zod";

/**
 * Message contracts: the ONLY way services talk to each other.
 * Every message is an envelope (who/when/trace id) around a typed payload.
 * Changing a payload shape incompatibly means a new `version`, not an edit.
 */

const uuid = z.string().uuid();
const sourceId = z.string().regex(/^[a-z0-9_-]+$/);
/** Database ids are bigints; they travel as digit strings to avoid precision loss. */
const dbId = z.string().regex(/^\d+$/);

function envelopeSchema<T extends string, P extends z.ZodTypeAny>(type: T, payload: P) {
  return z.object({
    id: uuid,
    type: z.literal(type),
    version: z.literal(1),
    occurredAt: z.string().datetime(),
    /** Follows one unit of work across every service it touches (use it in logs). */
    correlationId: uuid,
    payload,
  });
}

/** Scheduler -> collector: "go fetch this source". */
export const CollectRequested = envelopeSchema(
  "collect.requested",
  z.object({
    runId: uuid,
    sourceId,
    requestedBy: z.enum(["scheduler", "manual"]),
  }),
);

/**
 * Collector -> normalizer: "a raw listing is stored and ready".
 * The listing itself stays in the database (raw_events); the message only
 * carries its id. Messages stay small and the DB stays the source of truth.
 */
export const RawEventCollected = envelopeSchema(
  "raw.collected",
  z.object({
    runId: uuid,
    sourceId,
    rawEventId: dbId,
    externalId: z.string().min(1),
  }),
);

/** Normalizer -> everyone interested: "a canonical event was created or updated". */
export const EventNormalized = envelopeSchema(
  "event.normalized",
  z.object({
    eventId: dbId,
    offerId: dbId,
    sourceId,
    created: z.boolean(),
  }),
);

export type CollectRequestedMessage = z.infer<typeof CollectRequested>;
export type RawEventCollectedMessage = z.infer<typeof RawEventCollected>;
export type EventNormalizedMessage = z.infer<typeof EventNormalized>;

/** Minimum every message has; used to type the publisher and consumer. */
export interface EnvelopeBase {
  id: string;
  type: string;
  correlationId: string;
}

export const RoutingKeys = {
  collectRequested: (source: string) => `collect.requested.${source}`,
  rawCollected: "raw.collected",
  eventNormalized: "event.normalized",
} as const;

/** Builds an envelope. Pass the incoming message's correlationId to keep the trace going. */
export function envelope<T extends string, P>(type: T, payload: P, correlationId: string = randomUUID()) {
  return {
    id: randomUUID(),
    type,
    version: 1 as const,
    occurredAt: new Date().toISOString(),
    correlationId,
    payload,
  };
}
