import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { isCompleteArchiveExport } from "../domain/project-exports";
import type { Principal } from "../domain/permissions";
import { db } from "./db";
import { audit, ingress, jobs, projectExports, projects, tickets } from "./db/schema";
import { DomainError } from "./errors";
import { deleteObjects, listObjects, objectExists } from "./storage";
// Deleting a project cannot be undone, so it is hard to do by mistake: only the owner does it, only a project that is
// archived (read-only, nothing arriving) can be deleted, the name of the project has to be typed, and a complete export
// of its current archived generation has to exist. The audit of the project is not
// deleted with it: its entries stay as entries of the installation, and the deletion is written there with the name,
// the digest of the export and what was removed.
export const projectDeleteInput = z
  .object({
    confirmName: z.string().min(1).max(200),
    exportId: z.uuid(),
  })
  .strict();
async function removeObjects(project: string): Promise<number> {
  let removed = 0;
  for (const prefix of [`inbound/${project}/`, `attachments/${project}/`, `branding/${project}/`]) {
    const keys: string[] = [];
    for await (const entry of listObjects(prefix)) keys.push(entry.key);
    const failed = keys.length ? await deleteObjects(keys) : [];
    removed += keys.length - failed.length;
  }
  return removed;
}
export async function deleteProject(principal: Principal, projectId: string, input: unknown) {
  if (principal.kind !== "human" || !principal.active || !principal.owner)
    throw new DomainError("forbidden", 403);
  const project = z.uuid().parse(projectId);
  const values = projectDeleteInput.parse(input);
  const { counts } = await db().transaction(async (tx) => {
    const locked = await tx
      .select({
        archivedAt: projects.archivedAt,
        archiveGeneration: projects.archiveGeneration,
        name: projects.name,
        slug: projects.slug,
      })
      .from(projects)
      .where(eq(projects.id, project))
      .for("update");
    const current = locked[0];
    if (!current) throw new DomainError("not_found", 404);
    // Check the gate only after locking the project. Archiving and restoring take this same lock.
    if (!current.archivedAt) throw new DomainError("conflict", 409);
    if (values.confirmName !== current.name) throw new DomainError("invalid_input", 400);
    const [made] = await tx
      .select()
      .from(projectExports)
      .where(and(eq(projectExports.id, values.exportId), eq(projectExports.projectId, project)));
    if (!made || !isCompleteArchiveExport(made, current.archiveGeneration))
      throw new DomainError("export_required", 409);
    // A complete export is not sufficient if its downloadable ZIP has since disappeared.
    if (!(await objectExists(made.objectKey))) throw new DomainError("export_required", 409);
    const removedTickets = await tx
      .select({ id: tickets.id })
      .from(tickets)
      .where(eq(tickets.projectId, project));
    // The audit stays: its entries become entries of the installation.
    await tx.update(audit).set({ projectId: null }).where(eq(audit.projectId, project));
    await tx.delete(jobs).where(eq(jobs.projectId, project));
    await tx.delete(ingress).where(eq(ingress.projectId, project));
    if (removedTickets.length)
      await tx.delete(tickets).where(
        inArray(
          tickets.id,
          removedTickets.map((entry) => entry.id),
        ),
      );
    await tx.delete(projects).where(eq(projects.id, project));
    const counts = { ...made.counts, tickets: removedTickets.length };
    await tx.insert(audit).values({
      actorId: principal.id,
      action: "project.delete",
      targetId: project,
      detail: {
        name: current.name,
        slug: current.slug,
        exportId: made.id,
        digest: made.digest,
        counts,
      },
    });
    return { counts };
  });
  // The objects go after the rows: an object that is left over is found by the sweep of the storage.
  const objects = await removeObjects(project);
  return { deleted: true, counts, objects };
}
