import { composeFiles } from "../domain/compose-attachments";
import { z } from "zod";
import { outboundMailLimits } from "./outbound-mail";

const revision = z.number().int().min(1).max(2_147_483_647);
const timestamp = z.iso.datetime({ offset: true });
const draftContent = {
  attachments: composeFiles,
  contentMarkdown: z.string().max(outboundMailLimits.markdown),
  snoozedUntil: timestamp.nullable(),
};
const ticketDraft = {
  ...draftContent,
  kind: z.enum(["reply", "note"]),
  ticketId: z.uuid(),
  baseTicketRevision: revision,
};
const firstEmail = {
  ...draftContent,
  kind: z.literal("firstEmail"),
  subject: z.string().max(outboundMailLimits.subject),
  recipientEmail: z.union([z.email().max(254), z.literal("")]),
  recipientName: z.string().max(outboundMailLimits.name),
};
const writeFields = { projectId: z.uuid(), expectedVersion: revision.nullable() };
export const operatorDraftWrite = z.discriminatedUnion("kind", [
  z.strictObject({ ...writeFields, ...ticketDraft }),
  z.strictObject({ ...writeFields, ...firstEmail }),
]);
export const operatorDraftDiscard = z.strictObject({ expectedVersion: revision });
export const operatorDraftSend = z.strictObject({
  expectedVersion: revision,
  // Null for a first email. Ticket drafts must name the revision the client
  // observed as well as the version of the draft it is sending.
  expectedTicketRevision: revision.nullable(),
  idempotencyKey: z.uuid(),
  language: z.string().min(2).max(35).optional(),
  resolve: z.boolean().default(false),
});
export const operatorDraftResponse = z.object({
  id: z.uuid(),
  projectId: z.uuid(),
  kind: z.enum(["reply", "note", "firstEmail"]),
  ticketId: z.uuid().nullable(),
  baseTicketRevision: revision.nullable(),
  attachments: composeFiles,
  contentMarkdown: draftContent.contentMarkdown,
  subject: firstEmail.subject.nullable(),
  recipientEmail: firstEmail.recipientEmail.nullable(),
  recipientName: firstEmail.recipientName.nullable(),
  snoozedUntil: timestamp.nullable(),
  version: revision,
  createdAt: timestamp,
  lastHumanEditAt: timestamp,
  discardedAt: timestamp.nullable(),
});
export const operatorDraftSendResponse = z.object({
  id: z.uuid(),
  ticketId: z.uuid(),
  duplicate: z.boolean(),
});

export const operatorDraftSyncQuery = z.object({
  cursor: z
    .string()
    .regex(/^[a-zA-Z0-9_-]{43}\.[0-9]{1,16}$/)
    .optional(),
});

export const operatorDraftSyncResponse = z.object({
  cursor: z.string(),
  reset: z.boolean(),
  activeIds: z.array(z.uuid()),
  changes: z.array(operatorDraftResponse),
});

export type OperatorDraft = z.infer<typeof operatorDraftResponse>;
export type OperatorDraftWrite = z.infer<typeof operatorDraftWrite>;
