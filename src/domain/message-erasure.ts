import { z } from "zod";

// A message can be removed on its own while its ticket stays. The preview
// counts everything that will be removed with it; the same snapshot is sent
// back so changes to queued work or to what has already left the system make
// the confirmation stale.
const count = z.number().int().min(0);
export const messageErasureCounts = z.object({
  attachments: count,
  originals: count,
  translations: count,
  ingress: count,
  jobs: count,
});
export const messageErasureOutOfReach = z.object({
  // A sent message, or a mail job whose handoff began and whose result is not
  // known, cannot be recalled from the mail provider.
  mail: z.enum(["not_sent", "sent", "unknown"]),
  // Delivered webhook events and project exports may still contain references
  // to the ticket or message.
  webhooks: count,
  projectExports: count,
});
export const messageErasureSnapshot = z.object({
  counts: messageErasureCounts,
  outOfReach: messageErasureOutOfReach,
  // Other queued replies on the same ticket will see its new revision and be
  // held for review by the normal outbound worker check.
  pendingReplies: count,
});
export const messageErasureConfirm = z.object({ expected: messageErasureSnapshot }).strict();
export const messageErasurePreview = z.object({
  ticket: z.object({ id: z.uuid(), number: z.number().nullable(), subject: z.string() }),
  message: z.object({
    id: z.uuid(),
    internal: z.boolean(),
    deliveryState: z.string(),
    createdAt: z.iso.datetime(),
  }),
  counts: messageErasureCounts,
  outOfReach: messageErasureOutOfReach,
  pendingReplies: count,
});
export const messageErasureResult = z.object({
  counts: messageErasureCounts,
  objects: z.object({
    removed: count,
    shared: count,
    failed: count,
  }),
  outOfReach: messageErasureOutOfReach,
  pendingReplies: count,
});
