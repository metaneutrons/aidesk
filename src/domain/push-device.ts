import { z } from "zod";

const pushPlatforms = ["webpush", "apns", "android"] as const;

export const operatorPushDeviceOut = z.object({
  id: z.uuid(),
  platform: z.enum(pushPlatforms).meta({
    "x-extensible-enum": pushPlatforms,
    description: "Current delivery platform. Clients should tolerate new values.",
  }),
  label: z.string(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  lastDeliveredAt: z.iso.datetime().nullable(),
  revokedAt: z.iso.datetime().nullable(),
});
