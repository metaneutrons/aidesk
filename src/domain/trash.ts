import { z } from "zod";

export const trashRetentionDays = { min: 1, max: 3650, default: 30 } as const;
const retentionDays = z.number().int().min(trashRetentionDays.min).max(trashRetentionDays.max);
export const trashPolicy = z.strictObject({
  days: retentionDays,
});
export const projectTrashPolicyWrite = trashPolicy.extend({
  expectedDays: retentionDays,
  confirmShorten: z.boolean().optional(),
});
export const trashEntry = z.object({
  id: z.uuid(),
  projectId: z.uuid(),
  number: z.number().int().nullable(),
  subject: z.string(),
  trashedAt: z.iso.datetime(),
  canErase: z.boolean(),
});
