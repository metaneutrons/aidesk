import { operatorSettingsInput, operatorSettingsWrite } from "../domain/operator-project-settings";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { permits, type Principal } from "../domain/permissions";
import { db } from "./db";
import { audit, projects } from "./db/schema";
import { DomainError } from "./errors";

type Project = Pick<typeof projects.$inferSelect, "slug" | "color" | "settings">;

export function operatorProjectSettings(project: Project) {
  const current = operatorSettingsInput
    .omit({ color: true })
    .safeParse(project.settings.operatorWorkspace);
  return {
    ...(current.success
      ? current.data
      : {
          shortLabel: Array.from(project.slug).slice(0, 16).join(""),
          attachmentLimitMiB: 10,
          draftThresholdHours: 24,
          autoPrepareInbound: false,
          prompts: { firstEmail: null, reply: null, rewrite: null },
        }),
    color: project.color,
  };
}

export async function getOperatorSettings(principal: Principal, rawId: string) {
  const id = z.uuid().parse(rawId);
  if (principal.kind !== "human" || !permits(principal, id, "config.read"))
    throw new DomainError("forbidden", 403);
  const [project] = await db().select().from(projects).where(eq(projects.id, id));
  if (!project) throw new DomainError("not_found", 404);
  return { ...operatorProjectSettings(project), version: project.configVersion };
}

export async function putOperatorSettings(principal: Principal, rawId: string, input: unknown) {
  const id = z.uuid().parse(rawId);
  if (principal.kind !== "human" || principal.deviceId || !permits(principal, id, "config.write"))
    throw new DomainError("forbidden", 403);
  const { expectedVersion, color, ...workspace } = operatorSettingsWrite.parse(input);

  return db().transaction(async (tx) => {
    const [project] = await tx.select().from(projects).where(eq(projects.id, id)).for("update");
    if (!project) throw new DomainError("not_found", 404);
    if (project.archivedAt) throw new DomainError("project_archived", 409);
    workspace.attachmentLimitMiB ??= operatorProjectSettings(project).attachmentLimitMiB ?? 10;
    if (project.configVersion !== expectedVersion) throw new DomainError("stale_version", 409);
    if (
      workspace.autoPrepareInbound !== operatorProjectSettings(project).autoPrepareInbound &&
      !permits(principal, id, "config.approve")
    )
      throw new DomainError("forbidden", 403);

    const version = expectedVersion + 1;
    await tx
      .update(projects)
      .set({
        settings: { ...project.settings, operatorWorkspace: workspace },
        color,
        configVersion: version,
      })
      .where(eq(projects.id, id));
    await tx.insert(audit).values({
      actorId: principal.id,
      projectId: id,
      action: "operator_workspace.configure",
      targetId: id,
      detail: { version, autoPrepareInbound: workspace.autoPrepareInbound },
    });
    return { ...workspace, color, version };
  });
}
