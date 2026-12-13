import { assignmentWhere } from "./assignment-filter";
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, ne, sql } from "drizzle-orm";
import { z } from "zod";
import type { Principal } from "../domain/permissions";
import { calendarOf, clockMillis, type BusinessCalendar } from "../domain/business-hours";
import { limitsOf } from "../domain/response-clock";
import { priorities, priorityOf } from "../domain/triage";
import { clampLimit, listStep } from "../domain/paging";
import { activeProjectIds } from "./archive";
import { db } from "./db";
import { ingress, messages, projects, tickets } from "./db/schema";
import { overdueLimit } from "./response-clock";
import { type InboxQueryInput } from "../domain/inbox";

const id = z.uuid();
const visibleTicket = and(isNull(tickets.junkAt), isNull(tickets.trashedAt));
const ticketScope = (ids: string[]) => and(inArray(tickets.projectId, ids), visibleTicket);
const overdueCandidate = (now: Date) =>
  sql`${tickets.pendingSince} <= ${now.toISOString()}::timestamptz - make_interval(hours => ${overdueLimit})`;
const waiting = eq(tickets.status, "waiting");
const activeReminder = and(isNotNull(tickets.remindAt), ne(tickets.status, "resolved"));
const unassigned = and(
  eq(tickets.status, "open"),
  isNull(tickets.assigneeUserId),
  isNull(tickets.assigneeAgentId),
);
const dueReminder = (now: Date) =>
  and(activeReminder, sql`${tickets.remindAt} <= ${now.toISOString()}::timestamptz`);
function isOverdue(
  ticket: Pick<typeof tickets.$inferSelect, "pendingSince" | "priority">,
  now: Date,
  settings: Record<string, unknown>,
  calendar: BusinessCalendar | null,
) {
  return (
    ticket.pendingSince !== null &&
    clockMillis(ticket.pendingSince, now, calendar) >=
      limitsOf(settings, priorityOf(ticket.priority)).overdueHours * 3_600_000
  );
}
// The list is loaded in steps: 250 conversations, oldest unanswered first, and
// more on request up to a fixed ceiling. The overview below does not depend on
// how much of the list was loaded.
export async function listTickets(
  principal: Principal,
  requested: string[] = [],
  limit: number = listStep,
  // Only the tickets of a priority or a category; the category is matched in any case.
  only: {
    priority?: string | undefined;
    category?: string | undefined;
    reminders?: boolean;
    afterReminderId?: string | undefined;
  } = {},
) {
  const filtered = await activeProjectIds(
    principal,
    "ticket.read",
    requested.length ? requested.map((value) => id.parse(value)) : undefined,
  );
  if (filtered.length === 0) return [];
  return db()
    .select()
    .from(tickets)
    .where(
      and(
        inArray(tickets.projectId, filtered),
        isNull(tickets.junkAt),
        isNull(tickets.trashedAt),
        only.reminders
          ? and(isNotNull(tickets.remindAt), ne(tickets.status, "resolved"))
          : undefined,
        only.reminders && only.afterReminderId
          ? gt(tickets.id, id.parse(only.afterReminderId))
          : undefined,
        only.priority === undefined
          ? undefined
          : eq(tickets.priority, z.enum(priorities).parse(only.priority)),
        only.category === undefined
          ? undefined
          : sql`lower(${tickets.category}) = lower(${only.category})`,
      ),
    )
    .orderBy(
      ...(only.reminders
        ? [asc(tickets.id)]
        : [sql`${tickets.pendingSince} asc nulls last`, desc(tickets.updatedAt)]),
    )
    .limit(clampLimit(limit));
}
// What needs attention, counted in the database over every ticket of the
// authorized projects and not over the loaded part of the list: per project the
// total, the tickets unanswered for more than a day, the open ones nobody
// handles, the due reminders and the ones waiting for the customer, plus the
// oldest unanswered tickets of each project. Junk is not counted.
const oldestPerProject = 8;
export async function getOverview(
  principal: Principal,
  requested: string[] = [],
  now: Date = new Date(),
) {
  const filtered = await activeProjectIds(
    principal,
    "ticket.read",
    requested.length ? requested.map((value) => id.parse(value)) : undefined,
  );
  if (filtered.length === 0) return { projects: [], oldest: [] };
  const counted = (condition: ReturnType<typeof and>) =>
    sql<number>`(count(*) filter (where ${condition}))::int`;
  const [projectRows, oldest] = await Promise.all([
    db()
      .select({
        projectId: tickets.projectId,
        total: sql<number>`count(*)::int`,
        // The limit is the project's own, 24 hours unless it set another.
        overdue: counted(overdueCandidate(now)),
        unassigned: counted(unassigned),
        remindersDue: counted(dueReminder(now)),
        waiting: counted(waiting),
        // A customer message is waiting for an answer of the team.
        needsReply: counted(isNotNull(tickets.pendingSince)),
      })
      .from(tickets)
      .innerJoin(projects, eq(projects.id, tickets.projectId))
      .where(ticketScope(filtered))
      .groupBy(tickets.projectId),
    Promise.all(
      filtered.map((projectId) =>
        db()
          .select()
          .from(tickets)
          .where(
            and(
              eq(tickets.projectId, projectId),
              isNull(tickets.junkAt),
              isNull(tickets.trashedAt),
              isNotNull(tickets.pendingSince),
            ),
          )
          .orderBy(sql`${tickets.pendingSince} asc`)
          .limit(oldestPerProject),
      ),
    ),
  ]);
  // A project with business hours counts its overdue tickets in business time, which the database does not know.
  const clocks = await db()
    .select({ id: projects.id, settings: projects.settings })
    .from(projects)
    .where(inArray(projects.id, filtered));
  const counted_ = new Map<string, number>();
  for (const { id: projectId, settings } of clocks) {
    const calendar = calendarOf(settings);
    if (!calendar) continue;
    // Business time is never longer than calendar time, so what is not overdue by the calendar is not at all.
    const waiting = await db()
      .select({ pendingSince: tickets.pendingSince, priority: tickets.priority })
      .from(tickets)
      .innerJoin(projects, eq(projects.id, tickets.projectId))
      .where(
        and(
          eq(tickets.projectId, projectId),
          isNull(tickets.junkAt),
          isNull(tickets.trashedAt),
          overdueCandidate(now),
        ),
      );
    counted_.set(
      projectId,
      waiting.filter((ticket) => isOverdue(ticket, now, settings, calendar)).length,
    );
  }
  return {
    projects: projectRows.map((row) => ({
      ...row,
      overdue: counted_.get(row.projectId) ?? row.overdue,
    })),
    oldest: oldest.flat(),
  };
}
// Search across the authorized projects, decided in the database: a ticket
// matches when the text is in its subject, the requester's name or address, or
// any of its messages (private notes included, as for anyone who may read the
// ticket). Junk is not searched. The authorization is part of the query, so no
// ticket of another project is ever matched or counted.
const searchLimit = 50;
const escapeLike = (value: string) => value.replace(/[\\%_]/g, (char) => `\\${char}`);
const matchingText = (
  pattern: string,
  full: boolean,
) => sql`(${tickets.subject} ilike ${pattern} escape '\\'
          or ${tickets.requesterName} ilike ${pattern} escape '\\'
          or ${tickets.requesterEmail} ilike ${pattern} escape '\\'
          ${
            full
              ? sql`or exists (select 1 from jsonb_array_elements_text(${tickets.tags}) as tag
            where tag ilike ${pattern} escape '\\')
          or exists (select 1 from ${messages} where ${messages.ticketId} = ${tickets.id}
            and ${messages.markdown} ilike ${pattern} escape '\\')`
              : sql``
          })`;
function snippetAround(text: string, query: string): string {
  const at = text.toLowerCase().indexOf(query.toLowerCase());
  const from = Math.max(0, at - 60);
  const piece = text
    .slice(from, from + 160)
    .replace(/\s+/g, " ")
    .trim();
  return `${from > 0 ? "…" : ""}${piece}${text.length > from + 160 ? "…" : ""}`;
}
export async function searchTickets(
  principal: Principal,
  text: unknown,
  requested: string[] = [],
  assignment?: string,
) {
  const query = z.string().trim().min(2).max(100).parse(text);
  const filtered = await activeProjectIds(
    principal,
    "ticket.read",
    requested.length ? requested.map((value) => id.parse(value)) : undefined,
  );
  if (filtered.length === 0) return [];
  const pattern = `%${escapeLike(query)}%`;
  const found = await db()
    .select({
      assigneeUserId: tickets.assigneeUserId,
      assigneeAgentId: tickets.assigneeAgentId,
      id: tickets.id,
      number: tickets.number,
      projectId: tickets.projectId,
      subject: tickets.subject,
      status: tickets.status,
      requesterName: tickets.requesterName,
      requesterEmail: tickets.requesterEmail,
      pendingSince: tickets.pendingSince,
      updatedAt: tickets.updatedAt,
    })
    .from(tickets)
    .where(
      and(
        inArray(tickets.projectId, filtered),
        isNull(tickets.junkAt),
        isNull(tickets.trashedAt),
        matchingText(pattern, true),
        assignmentWhere(principal, assignment),
      ),
    )
    .orderBy(desc(tickets.updatedAt))
    .limit(searchLimit);
  if (found.length === 0) return [];
  // The first message that contains the text, for the context of a hit.
  const hits = await db()
    .select({ ticketId: messages.ticketId, markdown: messages.markdown })
    .from(messages)
    .where(
      and(
        inArray(
          messages.ticketId,
          found.map((ticket) => ticket.id),
        ),
        sql`${messages.markdown} ilike ${pattern} escape '\\'`,
      ),
    )
    .orderBy(messages.createdAt);
  const first = new Map<string, string>();
  for (const hit of hits) if (!first.has(hit.ticketId)) first.set(hit.ticketId, hit.markdown);
  return found.map((ticket) => {
    const inMessage = first.get(ticket.id);
    return { ...ticket, snippet: inMessage ? snippetAround(inMessage, query) : null };
  });
}

export async function readInbox(principal: Principal, query: InboxQueryInput, now = new Date()) {
  const newest = query.sort === "newest";
  const accessible = await activeProjectIds(principal, "ticket.read");
  const ids = query.projects.length
    ? accessible.filter((project) => query.projects.includes(project))
    : accessible;
  if (!ids.length) return { rows: [], cursor: null, tags: [], categories: [] };

  // Keep the time-based filter fixed while paging, even when the next request comes much later.
  const asOf = query.cursor ? new Date(query.cursor.asOf) : now;
  const viewCondition = {
    inbox: ne(tickets.status, "resolved"),
    overdue: overdueCandidate(asOf),
    reminders: activeReminder,
    remindersDue: dueReminder(asOf),
    waiting,
    resolved: eq(tickets.status, "resolved"),
    unassigned,
  }[query.view];
  const search = query.text ?? "";
  const pattern = `%${escapeLike(search)}%`;
  const sortDate =
    query.view === "reminders" || query.view === "remindersDue"
      ? tickets.remindAt
      : tickets.pendingSince;
  // Waiting longest first puts the tickets without a clock last (infinity); newest first puts them last too (-infinity).
  const first = newest
    ? sql`coalesce(${sortDate}, '-infinity'::timestamptz)`
    : sql`coalesce(${sortDate}, 'infinity'::timestamptz)`;
  const dateKey = (date: ReturnType<typeof sql> | typeof tickets.updatedAt) =>
    sql<string>`case when ${date} = 'infinity'::timestamptz then 'infinity'
      when ${date} = '-infinity'::timestamptz then '-infinity'
      else to_char(${date} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') end`;
  const matchingMessage =
    search.length >= 2
      ? sql<string | null>`(select ${messages.markdown} from ${messages}
        where ${messages.ticketId} = ${tickets.id}
          and ${messages.markdown} ilike ${pattern} escape '\\'
        order by ${messages.createdAt}, ${messages.id} limit 1)`
      : sql<null>`null`;
  const size = 50;
  const rows = [];
  let after = query.cursor;
  const calendars = new Map<string, BusinessCalendar | null>();

  // The SQL cutoff is exact without business hours. With business hours it
  // bounds the candidates, then the same clock as the overview selects the rows.
  while (rows.length <= size) {
    const candidates = await db()
      .select({
        ticket: tickets,
        settings: projects.settings,
        first: dateKey(first),
        updated: dateKey(tickets.updatedAt),
        snippet: matchingMessage,
      })
      .from(tickets)
      .innerJoin(projects, eq(tickets.projectId, projects.id))
      .where(
        and(
          ticketScope(ids),
          isNull(projects.archivedAt),
          viewCondition,
          assignmentWhere(principal, query.assignment),
          query.tag ? sql`${tickets.tags} ? ${query.tag}` : undefined,
          query.priority ? eq(tickets.priority, query.priority) : undefined,
          query.category ? sql`lower(${tickets.category}) = lower(${query.category})` : undefined,
          search ? matchingText(pattern, search.length >= 2) : undefined,
          after
            ? sql`(
          ${first} ${newest ? sql`<` : sql`>`} ${after.first}::timestamptz or
          (${first} = ${after.first}::timestamptz and
            (${tickets.updatedAt}, ${tickets.id}) < (${after.updated}::timestamptz, ${after.id}::uuid))
        )`
            : undefined,
        ),
      )
      .orderBy(newest ? desc(first) : asc(first), desc(tickets.updatedAt), desc(tickets.id))
      .limit(size + 1);

    for (const { ticket, settings, first, updated, snippet } of candidates) {
      after = { first, updated, id: ticket.id, asOf: asOf.toISOString() };
      if (query.view === "overdue") {
        if (!calendars.has(ticket.projectId)) calendars.set(ticket.projectId, calendarOf(settings));
        if (!isOverdue(ticket, asOf, settings, calendars.get(ticket.projectId) ?? null)) continue;
      }
      rows.push({
        ticket: { ...ticket, snippet: snippet ? snippetAround(snippet, search) : null },
        after,
      });
      if (rows.length > size) break;
    }
    if (candidates.length <= size) break;
  }
  const page = rows.slice(0, size);
  const [tags, categories] = query.cursor
    ? [[], []]
    : await Promise.all([
        db()
          .select({ tag: sql<string>`tag.value`, count: sql<number>`count(*)::int` })
          .from(tickets)
          .crossJoin(sql`lateral jsonb_array_elements_text(${tickets.tags}) as tag(value)`)
          .where(ticketScope(ids))
          .groupBy(sql`tag.value`)
          .orderBy(sql`count(*) desc, tag.value`)
          .limit(20),
        db()
          .selectDistinct({ category: tickets.category })
          .from(tickets)
          .where(and(ticketScope(ids), isNotNull(tickets.category)))
          .orderBy(asc(tickets.category)),
      ]);
  return {
    rows: page.map((row) => row.ticket),
    cursor: rows.length > size ? (page.at(-1)?.after ?? null) : null,
    tags,
    categories: categories.flatMap(({ category }) => (category === null ? [] : [category])),
  };
}

// How many entries each folder of the desk holds, per project, counted with the
// conditions of the lists themselves: the inbox and resolved views, the active
// reminders, junk (tickets and held mail) and the recycle bin. Drafts belong to
// one person and are counted by the client that syncs them.
export async function getFolderCounts(principal: Principal, requested: string[] = []) {
  const filtered = await activeProjectIds(
    principal,
    "ticket.read",
    requested.length ? requested.map((value) => id.parse(value)) : undefined,
  );
  if (filtered.length === 0) return { projects: [] };
  const counted = (condition: ReturnType<typeof and>) =>
    sql<number>`(count(*) filter (where ${condition}))::int`;
  const [ticketRows, heldMail] = await Promise.all([
    db()
      .select({
        projectId: tickets.projectId,
        inbox: counted(and(visibleTicket, ne(tickets.status, "resolved"))),
        reminders: counted(and(visibleTicket, activeReminder)),
        resolved: counted(and(visibleTicket, eq(tickets.status, "resolved"))),
        junk: counted(and(isNotNull(tickets.junkAt), isNull(tickets.trashedAt))),
        trash: counted(isNotNull(tickets.trashedAt)),
      })
      .from(tickets)
      .where(inArray(tickets.projectId, filtered))
      .groupBy(tickets.projectId),
    db()
      .select({ projectId: ingress.projectId, count: sql<number>`count(*)::int` })
      .from(ingress)
      .where(and(inArray(ingress.projectId, filtered), eq(ingress.state, "junk")))
      .groupBy(ingress.projectId),
  ]);
  const byProject = new Map(ticketRows.map((row) => [row.projectId, row]));
  const held = new Map(heldMail.map((row) => [row.projectId, row.count]));
  return {
    projects: filtered.map((projectId) => {
      const row = byProject.get(projectId);
      return {
        projectId,
        inbox: row?.inbox ?? 0,
        reminders: row?.reminders ?? 0,
        resolved: row?.resolved ?? 0,
        spam: (row?.junk ?? 0) + (held.get(projectId) ?? 0),
        trash: row?.trash ?? 0,
      };
    }),
  };
}
