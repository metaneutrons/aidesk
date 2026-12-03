import { and, asc, inArray, isNull } from "drizzle-orm";
import { z } from "zod";
import type { Tx } from "./changes";
import { db } from "./db";
import { erasureJournal } from "./db/schema";
import { getObject, listObjects, putObject } from "./storage";

// A backup holds what people erased after it was taken; a restore would bring it back. Every erasure that a person
// asks for therefore writes an entry, in the transaction of the erasure, that names what went: the ids of the
// tickets, of a message or of a project, and for a requester the SHA-256 of the address, never content. The worker
// copies each entry to the storage under `erasure-journal/` and marks it exported; the storage is not replaced by a
// restore of the database, and the sweep of the storage leaves the prefix alone. After a restore,
// `scripts/reapply-erasures.ts` reads the entries and erases again what the restored database still holds.
//
// Limits: an entry that has not been exported when the storage is lost as well is gone with it; the copy of the
// objects in a backup holds the entries up to the backup, which are the ones it does not need. The retention of a
// project writes no entry, because it finds what is due again by itself.
export const journalPrefix = "erasure-journal/";
export const journalKinds = ["tickets", "requester", "message", "project", "junk-ingress"] as const;
export const journalEntry = z
  .object({
    id: z.uuid(),
    projectId: z.uuid(),
    kind: z.enum(journalKinds),
    at: z.iso.datetime(),
    // Version 1 entries kept requester digests only. Version 2 also records the exact related row ids, so replay can
    // restore only what the original erasure covered.
    scopeVersion: z.number().int().min(1).default(1),
    ticketIds: z.array(z.uuid()).default([]),
    ingressIds: z.array(z.uuid()).default([]),
    draftIds: z.array(z.uuid()).default([]),
    participantIds: z.array(z.uuid()).default([]),
    messageId: z.uuid().optional(),
    requester: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
  })
  .superRefine((entry, context) => {
    if (entry.kind === "junk-ingress" && entry.ingressIds.length !== 1)
      context.addIssue({
        code: "custom",
        path: ["ingressIds"],
        message: "expected one ingress id",
      });
  });
export type JournalEntry = z.infer<typeof journalEntry>;

export async function journalErasure(
  tx: Pick<Tx, "insert">,
  projectId: string,
  kind: (typeof journalKinds)[number],
  entry: {
    ticketIds?: readonly string[];
    ingressIds?: readonly string[];
    draftIds?: readonly string[];
    participantIds?: readonly string[];
    messageId?: string;
    requester?: string;
  },
): Promise<void> {
  await tx.insert(erasureJournal).values({
    projectId,
    kind,
    entry: {
      scopeVersion: 2,
      ticketIds: [...(entry.ticketIds ?? [])],
      ingressIds: [...(entry.ingressIds ?? [])],
      draftIds: [...(entry.draftIds ?? [])],
      participantIds: [...(entry.participantIds ?? [])],
      ...(entry.messageId ? { messageId: entry.messageId } : {}),
      ...(entry.requester ? { requester: entry.requester } : {}),
    },
  });
}

// The key sorts by time, so the entries are read back in the order they were made.
const keyOf = (row: { id: string; createdAt: Date }) =>
  `${journalPrefix}${row.createdAt.toISOString()}-${row.id}.json`;

// Copies the entries that are not in the storage yet; run by every pass of the worker and right after an erasure.
export async function exportErasureJournal(limit = 100): Promise<number> {
  const pending = await db()
    .select()
    .from(erasureJournal)
    .where(isNull(erasureJournal.exportedAt))
    .orderBy(asc(erasureJournal.createdAt))
    .limit(limit);
  for (const row of pending) {
    const entry = journalEntry.parse({
      id: row.id,
      projectId: row.projectId,
      kind: row.kind,
      at: row.createdAt.toISOString(),
      ...row.entry,
    });
    await putObject(keyOf(row), Buffer.from(JSON.stringify(entry)), "application/json");
  }
  if (pending.length)
    await db()
      .update(erasureJournal)
      .set({ exportedAt: new Date() })
      .where(
        and(
          inArray(
            erasureJournal.id,
            pending.map((row) => row.id),
          ),
          isNull(erasureJournal.exportedAt),
        ),
      );
  return pending.length;
}
// After an erasure: the entry should be outside the database at once, but the erasure is done and the worker will
// copy it on its next pass if this fails.
export async function exportJournalSoon(): Promise<void> {
  try {
    await exportErasureJournal();
  } catch {
    console.log(JSON.stringify({ event: "erasure.journal_export_failed" }));
  }
}

export async function readErasureJournal(since?: Date): Promise<JournalEntry[]> {
  const keys: string[] = [];
  for await (const object of listObjects(journalPrefix)) keys.push(object.key);
  keys.sort();
  const entries: JournalEntry[] = [];
  for (const key of keys) {
    const entry = journalEntry.parse(JSON.parse((await getObject(key)).toString("utf8")));
    if (!since || new Date(entry.at) >= since) entries.push(entry);
  }
  return entries;
}
