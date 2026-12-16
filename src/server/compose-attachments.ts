import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { attachmentRefusal, safeFilename } from "../domain/attachments";
import { composeFileBytes, type ComposeFile } from "../domain/compose-attachments";
import { operatorProjectSettings } from "./operator-project-settings";
import { fileRules, MiB } from "../domain/limits";
import { attachmentObjectKey } from "./attachment-objects";
import type { Tx } from "./changes";
import { db } from "./db";
import { attachments, projects } from "./db/schema";
import { env } from "./env";
import { DomainError } from "./errors";
import { getLimits } from "./limits";
import { scanContent } from "./malware-scan";
import { getObject, putObject } from "./storage";

const digest = (data: Buffer) => createHash("sha256").update(data).digest("hex");

export function decodeFiles(
  files: ComposeFile[],
  limits: ReturnType<typeof fileRules>,
  maxTotal = composeFileBytes,
) {
  let total = 0;
  return files.map(({ filename: name, contentType, base64 }, position) => {
    const filename = safeFilename(name, position);
    const content = Buffer.from(base64, "base64");
    const size = content.length;
    total += size;
    if (total > maxTotal) throw new DomainError("attachment_too_large", 422);
    contentType = contentType.toLowerCase();
    const reason = attachmentRefusal({ filename, contentType, size }, position, limits);
    if (reason) throw new DomainError(reason, 422);
    return { filename, contentType, content, position, size, checksum: digest(content) };
  });
}

export async function checkedFiles(files: ComposeFile[] | undefined, tx: Tx, projectId: string) {
  if (!files?.length) return [];
  const [project] = await tx
    .select({ slug: projects.slug, color: projects.color, settings: projects.settings })
    .from(projects)
    .where(eq(projects.id, projectId));
  if (!project) throw new DomainError("not_found", 404);
  const maxTotal = (operatorProjectSettings(project).attachmentLimitMiB ?? 10) * MiB;
  const decoded = decodeFiles(files, fileRules(await getLimits(tx)), maxTotal);
  if (env().MALWARE_SCAN_URL) {
    for (const file of decoded) {
      if (await scanContent(file.content)) throw new DomainError("attachment_type_blocked", 422);
    }
  }
  return decoded;
}

// File objects use the same project-local content address and orphan sweep as incoming mail.
// Only the message transaction makes them visible. Never include bytes in jobs or audits.
export async function saveMessageFiles(
  tx: Tx,
  projectId: string,
  messageId: string,
  files?: ComposeFile[],
) {
  const decoded = await checkedFiles(files, tx, projectId);
  for (const { content, ...meta } of decoded) {
    const objectKey = attachmentObjectKey(projectId, meta.checksum);
    await putObject(objectKey, content, "application/octet-stream");
    await tx.insert(attachments).values({ ...meta, projectId, messageId, objectKey });
  }
}

export async function deliveryFiles(projectId: string, messageId: string) {
  const rows = await db()
    .select()
    .from(attachments)
    .where(and(eq(attachments.projectId, projectId), eq(attachments.messageId, messageId)))
    .orderBy(attachments.position);
  return Promise.all(
    rows.map(async (row) => {
      if (!row.objectKey || row.refusal) throw new Error("attachment_unavailable");
      const content = await getObject(row.objectKey);
      if (digest(content) !== row.checksum) throw new Error("attachment_unavailable");
      return { filename: row.filename, contentType: row.contentType, content };
    }),
  );
}
