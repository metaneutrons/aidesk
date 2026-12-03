import { z } from "zod";

export const operatorPushSetupMode = z.enum(["off", "hosted", "custom", "environment"]);
export const operatorPushSetupOut = z.object({
  mode: operatorPushSetupMode,
  source: z.enum(["stored", "environment", "default"]),
  relayUrl: z.string().nullable(),
  relayApp: z.string().nullable(),
  secretConfigured: z.boolean(),
  updatedAt: z.iso.datetime().nullable(),
  ready: z.boolean(),
});

export type OperatorPushSetupOut = z.infer<typeof operatorPushSetupOut>;
