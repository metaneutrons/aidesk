"use client";
import { z } from "zod";
import { readPreference, writePreference } from "./ticket-draft";

const record = z.object({
  fingerprint: z.string(),
  idempotencyKey: z.uuid(),
  expectedRevision: z.number().int().positive().optional(),
});
type Attempt = z.infer<typeof record>;
const memory = new Map<string, Attempt>();

export async function beginDelivery(
  scope: string,
  content: object,
  expectedRevision?: number,
): Promise<Attempt> {
  const name = `aidesk:${scope}:delivery`;
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify(content)),
  );
  const fingerprint = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  let previous = memory.get(name);
  if (!previous) {
    try {
      const parsed = record.safeParse(JSON.parse(readPreference(name) ?? "null"));
      if (parsed.success) previous = parsed.data;
    } catch {
      /* Treat corrupt browser data as unavailable. */
    }
  }
  if (previous?.fingerprint === fingerprint) return previous;
  const attempt = { fingerprint, idempotencyKey: crypto.randomUUID(), expectedRevision };
  memory.set(name, attempt);
  writePreference(name, JSON.stringify(attempt));
  return attempt;
}

export function forgetDelivery(scope: string) {
  const name = `aidesk:${scope}:delivery`;
  memory.delete(name);
  writePreference(name, null);
}
