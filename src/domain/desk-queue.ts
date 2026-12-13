import { z } from "zod";
import { ticketSchema } from "./inbox";

export const queueReasons = [
  "due_snooze",
  "stale_draft",
  "unanswered",
  "suggestion",
  "draft_only",
] as const;

export const queueItemSchema = z.object({
  projectId: z.uuid(),
  shortLabel: z.string(),
  color: z.string(),
  assigneeUserId: z.string().nullable().optional(),
  assigneeAgentId: z.string().nullable().optional(),
  ticketId: z.uuid().nullable(),
  ticketNumber: z.number().int().nullable(),
  draftId: z.uuid().nullable(),
  pendingSince: z.iso.datetime({ offset: true }).nullable(),
  dueAt: z.iso.datetime({ offset: true }).nullable(),
  reasons: z.array(z.enum(queueReasons)).min(1),
});
export const queuePageSchema = z.object({
  items: z.array(queueItemSchema),
  snapshotAt: z.iso.datetime({ offset: true }),
  next: z.string().nullable(),
});

export const deskQueuePage = queuePageSchema.extend({
  items: z.array(
    queueItemSchema.extend({
      ticket: ticketSchema
        .extend({ snippet: z.null(), attention: z.undefined().optional() })
        .nullable(),
      draftSubject: z.string().nullable(),
      draftRecipient: z.string().nullable(),
    }),
  ),
});
export type DeskQueueItem = z.infer<typeof deskQueuePage>["items"][number];
