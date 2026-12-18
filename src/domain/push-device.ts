import { z } from "zod";

export const operatorPushDeviceOut = z.object({
  id: z.uuid(),
  platform: z.enum(["webpush", "apns", "android"]),
  label: z.string(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  lastDeliveredAt: z.iso.datetime().nullable(),
  revokedAt: z.iso.datetime().nullable(),
});
