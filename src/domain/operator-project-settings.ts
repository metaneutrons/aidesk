import { z } from "zod";

const prompt = z.string().trim().min(1).max(8_000).nullable();

export const operatorSettingsInput = z.strictObject({
  shortLabel: z.string().trim().min(1).max(16),
  color: z.string().regex(/^#[0-9a-f]{6}$/i),
  attachmentLimitMiB: z.number().int().min(1).max(10).optional(),
  draftThresholdHours: z.number().int().min(1).max(720),
  autoPrepareInbound: z.boolean(),
  prompts: z.strictObject({ firstEmail: prompt, reply: prompt, rewrite: prompt }),
});

export const operatorSettingsWrite = operatorSettingsInput.extend({
  expectedVersion: z.number().int().positive(),
});

export const operatorSettingsOutput = operatorSettingsInput.extend({
  version: z.number().int().positive(),
});
