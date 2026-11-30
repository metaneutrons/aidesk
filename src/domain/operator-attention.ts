import { z } from "zod";

export const attentionReasons = ["due_snooze", "stale_draft"] as const;
export const operatorAttention = z.object({
  reasons: z.array(z.enum(attentionReasons)),
  dueAt: z.iso.datetime({ offset: true }).nullable(),
});

export function draftThresholdAt(lastEdit: Date, thresholdHours: number): Date {
  return new Date(lastEdit.getTime() + thresholdHours * 3_600_000);
}
