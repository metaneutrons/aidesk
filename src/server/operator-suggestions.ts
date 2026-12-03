import { operatorWorkspaceEnabled } from "./env";
import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import { permits, type Principal } from "../domain/permissions";
import type { AiDeps } from "./ai-run";
import { assistDraft } from "./assist";
import type { Tx } from "./changes";
import { db } from "./db";
import { jobs, operatorSuggestions, projects, tickets } from "./db/schema";
import { DomainError } from "./errors";
import { operatorProjectSettings } from "./operator-project-settings";

export async function queueInboundSuggestion(
  tx: Tx,
  project: Pick<typeof projects.$inferSelect, "settings" | "color" | "slug"> & { id: string },
  ticketId: string,
) {
  if (!operatorWorkspaceEnabled() || !operatorProjectSettings(project).autoPrepareInbound) return;
  await tx
    .insert(jobs)
    .values({
      projectId: project.id,
      type: "operator.suggestion",
      dedupKey: `operator-suggestion:${ticketId}`,
      payload: { ticketId },
    })
    .onConflictDoNothing();
}

export async function prepareInboundSuggestion(
  projectId: string,
  ticketId: string,
  deps: AiDeps = {},
) {
  if (!operatorWorkspaceEnabled()) return "skipped";
  const [entry] = await db()
    .select({ project: projects, ticket: tickets, prepared: operatorSuggestions.ticketId })
    .from(tickets)
    .innerJoin(projects, eq(projects.id, tickets.projectId))
    .leftJoin(operatorSuggestions, eq(operatorSuggestions.ticketId, tickets.id))
    .where(
      and(eq(tickets.id, ticketId), eq(tickets.projectId, projectId), isNull(tickets.trashedAt)),
    );
  if (
    !entry ||
    entry.prepared ||
    entry.project.archivedAt ||
    entry.ticket.junkAt ||
    entry.ticket.status !== "open" ||
    !entry.ticket.pendingSince ||
    !operatorProjectSettings(entry.project).autoPrepareInbound
  )
    return "skipped";

  const principal: Principal = {
    id: "system",
    kind: "agent",
    active: true,
    owner: false,
    grants: [{ projectId, actions: ["ticket.read", "ticket.reply"] }],
  };
  try {
    const draft = await assistDraft(
      principal,
      ticketId,
      { mode: "reply", draftVersion: 0 },
      deps,
      {},
      "system",
    );
    return await db().transaction(async (tx) => {
      const [current] = await tx
        .select({ version: projects.configVersion })
        .from(projects)
        .where(eq(projects.id, projectId))
        .for("share");
      const [ticket] = await tx
        .select({ revision: tickets.revision, trashedAt: tickets.trashedAt })
        .from(tickets)
        .where(eq(tickets.id, ticketId))
        .for("share");
      if (
        !current ||
        ticket?.trashedAt !== null ||
        current.version !== draft.promptVersion ||
        ticket.revision !== draft.ticketRevision
      )
        return "skipped";
      await tx
        .insert(operatorSuggestions)
        .values({
          ticketId,
          ticketRevision: ticket.revision,
          promptVersion: current.version,
          markdown: draft.text,
          truncated: draft.truncated,
        })
        .onConflictDoNothing();
      return "prepared";
    });
  } catch (error) {
    // Generation is optional, and an uncertain model call must not be retried.
    if (error instanceof DomainError) return "unavailable";
    throw error;
  }
}

export const operatorSuggestionResponse = z
  .object({
    ticketRevision: z.number().int().positive(),
    promptVersion: z.number().int().positive(),
    markdown: z.string(),
    truncated: z.boolean(),
    preparedAt: z.iso.datetime(),
  })
  .nullable();

export async function inboundSuggestion(principal: Principal, rawId: string) {
  if (!principal.active || principal.kind !== "human") throw new DomainError("forbidden", 403);
  const ticketId = z.uuid().parse(rawId);
  const [entry] = await db()
    .select({ ticket: tickets, project: projects, suggestion: operatorSuggestions })
    .from(tickets)
    .innerJoin(projects, eq(projects.id, tickets.projectId))
    .leftJoin(operatorSuggestions, eq(operatorSuggestions.ticketId, tickets.id))
    .where(and(eq(tickets.id, ticketId), isNull(tickets.trashedAt)));
  if (!entry || !permits(principal, entry.ticket.projectId, "ticket.read"))
    throw new DomainError("not_found", 404);
  const { ticket, project, suggestion } = entry;
  if (
    !suggestion ||
    !permits(principal, ticket.projectId, "ticket.reply") ||
    !operatorProjectSettings(project).autoPrepareInbound ||
    ticket.junkAt ||
    ticket.status !== "open" ||
    !ticket.pendingSince ||
    ticket.revision !== suggestion.ticketRevision ||
    project.configVersion !== suggestion.promptVersion
  )
    return null;
  return {
    ticketRevision: suggestion.ticketRevision,
    promptVersion: suggestion.promptVersion,
    markdown: suggestion.markdown,
    truncated: suggestion.truncated,
    preparedAt: suggestion.preparedAt.toISOString(),
  };
}
