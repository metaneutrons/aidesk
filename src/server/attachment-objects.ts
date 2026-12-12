import { sql } from "drizzle-orm";
import { attachments } from "./db/schema";
import { scanPendingRefusal } from "../domain/inbound-protection";

// A received file is stored under its checksum, per project; storing the same file again is harmless.
export const attachmentObjectKey = (projectId: string, checksum: string) =>
  `attachments/${projectId}/${checksum}`;
// A file that waits for the malware scan is stored but named by no objectKey, so nothing that reads files
// can reach it before the scan releases it. Its object is still in use: the sweep and the erasure find it
// by this key.
export const pendingObjectKey = sql<string>`'attachments/' || ${attachments.projectId} || '/' || ${attachments.checksum}`;
export const isPending = sql`${attachments.refusal} = ${scanPendingRefusal}`;
// The object a row of a file holds, whether it can be read or waits for the scan.
export function heldObjectKey(row: {
  projectId: string;
  checksum: string;
  objectKey: string | null;
  refusal: string | null;
}): string | null {
  if (row.objectKey) return row.objectKey;
  return row.refusal === scanPendingRefusal
    ? attachmentObjectKey(row.projectId, row.checksum)
    : null;
}
