import { z } from "zod";

export const trashRetentionDays = { min: 1, max: 3650, default: 30 } as const;
export const trashPolicy = z.strictObject({
  days: z.number().int().min(trashRetentionDays.min).max(trashRetentionDays.max),
});
export const trashEntry = z.object({
  id: z.uuid(),
  projectId: z.uuid(),
  number: z.number().int().nullable(),
  subject: z.string(),
  trashedAt: z.iso.datetime(),
  canErase: z.boolean(),
});
