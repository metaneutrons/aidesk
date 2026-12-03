import { and, eq, inArray, isNull } from "drizzle-orm";
import { z } from "zod";
import { draftThresholdAt, type operatorAttention } from "../domain/operator-attention";
import { allowedProjectIds, type Principal } from "../domain/permissions";
import { db } from "./db";
import { operatorDrafts, projects, tickets } from "./db/schema";
import { operatorProjectSettings } from "./operator-project-settings";

type Attention = z.infer<typeof operatorAttention>;

export async function ticketAttention(principal: Principal, ids: string[], now = new Date()) {
  const readable = allowedProjectIds(principal, "ticket.read");
  if (principal.kind !== "human" || !readable.length || !ids.length)
    return new Map<string, Attention>();
  const [rows, drafts] = await Promise.all([
    db()
      .select({
        id: tickets.id,
        status: tickets.status,
        remindAt: tickets.remindAt,
        project: { slug: projects.slug, color: projects.color, settings: projects.settings },
      })
      .from(tickets)
      .innerJoin(projects, eq(projects.id, tickets.projectId))
      .where(
        and(
          inArray(tickets.id, ids),
          inArray(tickets.projectId, readable),
          isNull(tickets.junkAt),
          isNull(tickets.trashedAt),
          isNull(projects.archivedAt),
        ),
      ),
    db()
      .select({
        ticketId: operatorDrafts.ticketId,
        lastEditAt: operatorDrafts.lastHumanEditAt,
        snooze: operatorDrafts.snoozedUntil,
      })
      .from(operatorDrafts)
      .where(
        and(
          inArray(operatorDrafts.ticketId, ids),
          eq(operatorDrafts.operatorId, principal.id),
          isNull(operatorDrafts.discardedAt),
        ),
      ),
  ]);
  const byTicket = new Map<string, typeof drafts>();
  for (const draft of drafts) {
    if (!draft.ticketId) continue;
    const entries = byTicket.get(draft.ticketId) ?? [];
    entries.push(draft);
    byTicket.set(draft.ticketId, entries);
  }
  return new Map(
    rows.flatMap(({ id, project, remindAt, status }) => {
      if (status !== "resolved" && remindAt && remindAt > now) return [];
      const { draftThresholdHours } = operatorProjectSettings(project);
      const entries = (byTicket.get(id) ?? []).filter(({ snooze }) => !snooze || snooze <= now);
      const stale = entries
        .map(({ lastEditAt }) => draftThresholdAt(lastEditAt, draftThresholdHours))
        .filter((when) => when <= now);
      const reminders = [
        status === "resolved" ? null : remindAt,
        ...entries.map(({ snooze }) => snooze),
      ].filter((when): when is Date => when !== null);
      const reasons: Attention["reasons"] = [];
      if (reminders.length) reasons.push("due_snooze");
      if (stale.length) reasons.push("stale_draft");
      if (!reasons.length) return [];
      const due = [...reminders, ...stale].sort((a, b) => a.getTime() - b.getTime())[0];
      return [[id, { reasons, dueAt: due?.toISOString() ?? null }] as const];
    }),
  );
}
