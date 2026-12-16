import { z } from "zod";
import { MiB } from "./limits";

export const composeFileBytes = 10 * MiB;
export const composeFileCount = 10;
export const composeFiles = z
  .array(
    z.strictObject({
      filename: z.string().min(1).max(255),
      contentType: z
        .string()
        .max(127)
        .regex(/^[\w.+-]+\/[\w.+-]+$/),
      base64: z
        .base64()
        .min(4)
        .max(4 * Math.ceil(composeFileBytes / 3)),
    }),
  )
  .max(composeFileCount)
  .describe(
    "Up to 10 files, 10 MiB combined before Base64 encoding. Project and installation limits apply.",
  )
  .optional();
export type ComposeFile = NonNullable<z.infer<typeof composeFiles>>[number];
