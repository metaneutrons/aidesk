import { assignmentWhere } from "./assignment-filter";
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lte, ne, or, sql } from "drizzle-orm";
import { z, ZodError } from "zod";
import type { Principal } from "../domain/permissions";
import { allowedProjectIds } from "../domain/permissions";
import { activeProjectIds } from "./archive";
import { db } from "./db";
import { env } from "./env";
import { DomainError } from "./errors";
import type { Tx } from "./changes";
import { operatorQueueSnapshotItems, operatorQueueSnapshots } from "./db/operator-queue-schema";
import { messages, operatorDrafts, operatorSuggestions, projects, tickets } from "./db/schema";
import { operatorProjectSettings } from "./operator-project-settings";
import {
  queueItemSchema as operatorQueueItem,
  queuePageSchema as operatorQueuePage,
  queueReasons as reasons,
} from "../domain/desk-queue";
import { draftThresholdAt as thresholdAt } from "../domain/operator-attention";
import { requireOperator } from "./operator-drafts";

const id = z.uuid();
export { operatorQueueItem, operatorQueuePage };

import { assignmentFilter } from "../domain/inbox";
const queueInput = z.strictObject({
  assignment: assignmentFilter.optional(),
  projects: z.array(id).max(100).optional(),
  cursor: z.string().min(1).max(256).optional(),
  limit: z.number().int().min(1).max(100).default(50),
  // `urgent` (default): due snoozes and stale drafts first, then the tickets that wait longest. `newest`: strictly by
  // arrival, the item that came in last first.
  sort: z.enum(["urgent", "newest"]).default("urgent"),
});
type QueueInput = z.input<typeof queueInput>;
type Reason = (typeof reasons)[number];
type QueueItem = z.infer<typeof operatorQueueItem>;
const snapshotPayload = z.object({
  item: operatorQueueItem,
  meta: z.object({
    draftIds: z.array(id),
    staleDraftIds: z.array(id),
    dueDraftIds: z.array(id),
    ticketReminder: z.boolean(),
    suggestion: z.boolean(),
    draftOnly: z.boolean(),
    draftThresholdHours: z.number().int().min(1).max(720),
  }),
});
type SnapshotPayload = z.infer<typeof snapshotPayload>;
interface SortableItem {
  value: SnapshotPayload;
  workId: string;
  stablePendingAt: Date;
  queueClass: 0 | 1 | 2;
  dueAt: Date | null;
}

const snapshotLifetimeMs = 15 * 60_000;
const maxQueueItems = 10_000;
const maxActiveSnapshots = 5;
const insertBatchSize = 500;
const pageReadBatchSize = 200;

function cursorMac(snapshotId: string, offset: number, operatorId: string): Buffer {
  return createHmac("sha256", env().BETTER_AUTH_SECRET)
    .update(`operator queue cursor v1\n${snapshotId}\n${String(offset)}\n${operatorId}`)
    .digest();
}

function makeCursor(snapshotId: string, offset: number, operatorId: string): string {
  const mac = cursorMac(snapshotId, offset, operatorId).toString("base64url");
  return `v1.${snapshotId}.${String(offset)}.${mac}`;
}

function readCursor(raw: string, operatorId: string): { snapshotId: string; offset: number } {
  const match = /^v1\.([0-9a-f-]{36})\.(0|[1-9]\d*)\.([A-Za-z0-9_-]{43})$/.exec(raw);
  if (!match) throw new DomainError("invalid_input", 400);
  const snapshotId = id.parse(match[1]);
  const offset = Number(match[2]);
  if (!Number.isSafeInteger(offset) || offset < 1) throw new DomainError("invalid_input", 400);
  const provided = Buffer.from(match[3] ?? "", "base64url");
  const expected = cursorMac(snapshotId, offset, operatorId);
  if (
    provided.length !== expected.length ||
    provided.toString("base64url") !== match[3] ||
    !timingSafeEqual(provided, expected)
  )
    throw new DomainError("invalid_input", 400);
  return { snapshotId, offset };
}

function date(value: Date | null | undefined): string | null {
  return value?.toISOString() ?? null;
}

function time(value: Date | null | undefined): number | null {
  return value?.getTime() ?? null;
}

function minTime(values: (Date | null | undefined)[]): Date | null {
  const finite = values.filter((value): value is Date => value instanceof Date);
  return finite.length ? new Date(Math.min(...finite.map((value) => value.getTime()))) : null;
}

function sorted(items: SortableItem[], order: "urgent" | "newest"): SnapshotPayload[] {
  const cmp = (a: number | null, b: number | null) =>
    a === null ? (b === null ? 0 : 1) : b === null ? -1 : a - b;
  items.sort((a, b) => {
    if (order === "newest")
      return (
        b.stablePendingAt.getTime() - a.stablePendingAt.getTime() ||
        b.value.item.projectId.localeCompare(a.value.item.projectId) ||
        b.workId.localeCompare(a.workId)
      );
    if (a.queueClass !== b.queueClass) return a.queueClass - b.queueClass;
    if (a.queueClass === 0) {
      const due = cmp(time(a.dueAt), time(b.dueAt));
      if (due) return due;
    }
    return (
      a.stablePendingAt.getTime() - b.stablePendingAt.getTime() ||
      a.value.item.projectId.localeCompare(b.value.item.projectId) ||
      a.workId.localeCompare(b.workId)
    );
  });
  return items.map(({ value }) => value);
}

function tooManyItems(): never {
  throw new ZodError([
    {
      code: "custom",
      path: ["projects"],
      message: `Queue exceeds ${String(maxQueueItems)} work items; filter by project and page again.`,
    },
  ]);
}

function makeReasons(values: Iterable<Reason>): Reason[] {
  const included = new Set(values);
  return reasons.filter((reason) => included.has(reason));
}

const agentDraftSource = z.object({ draft: z.object({ baseRevision: z.number().int() }) });

async function currentSuggestionTickets(
  tx: Tx,
  projectIds: string[],
  ticketIds?: string[],
): Promise<Set<string>> {
  if (!projectIds.length || (ticketIds && !ticketIds.length)) return new Set();
  const scope = [
    inArray(tickets.projectId, projectIds),
    isNull(tickets.junkAt),
    isNull(tickets.trashedAt),
    ticketIds ? inArray(tickets.id, ticketIds) : undefined,
  ];
  const [agentRows, inboundRows] = await Promise.all([
    tx
      .select({ source: messages.source, ticketId: tickets.id, revision: tickets.revision })
      .from(messages)
      .innerJoin(tickets, eq(tickets.id, messages.ticketId))
      .where(and(...scope, eq(messages.authorType, "agent"), eq(messages.deliveryState, "draft")))
      .limit(maxQueueItems + 1),
    tx
      .select({
        ticketId: operatorSuggestions.ticketId,
        ticketRevision: operatorSuggestions.ticketRevision,
        promptVersion: operatorSuggestions.promptVersion,
        ticket: tickets,
        project: projects,
      })
      .from(operatorSuggestions)
      .innerJoin(tickets, eq(tickets.id, operatorSuggestions.ticketId))
      .innerJoin(projects, eq(projects.id, tickets.projectId))
      .where(and(...scope, isNull(projects.archivedAt)))
      .limit(maxQueueItems + 1),
  ]);
  if (agentRows.length > maxQueueItems || inboundRows.length > maxQueueItems) tooManyItems();
  const active = new Set<string>();
  for (const suggestion of agentRows) {
    const source = agentDraftSource.safeParse(suggestion.source);
    if (source.success && source.data.draft.baseRevision === suggestion.revision)
      active.add(suggestion.ticketId);
  }
  for (const suggestion of inboundRows) {
    if (
      suggestion.ticket.status === "open" &&
      suggestion.ticket.pendingSince !== null &&
      suggestion.ticket.revision === suggestion.ticketRevision &&
      suggestion.project.configVersion === suggestion.promptVersion &&
      operatorProjectSettings(suggestion.project).autoPrepareInbound
    )
      active.add(suggestion.ticketId);
  }
  return active;
}

async function createSnapshotItems(
  tx: Tx,
  principal: Principal,
  projectIds: string[],
  asOf: Date,
  order: "urgent" | "newest" = "urgent",
  assignment?: string,
): Promise<SnapshotPayload[]> {
  if (projectIds.length === 0) return [];
  const projectRows = await tx
    .select({
      id: projects.id,
      slug: projects.slug,
      color: projects.color,
      settings: projects.settings,
    })
    .from(projects)
    .where(and(inArray(projects.id, projectIds), isNull(projects.archivedAt)));
  const projectMap = new Map(
    projectRows.map((project) => [project.id, operatorProjectSettings(project)]),
  );
  const activeProjectIds = projectRows.map((project) => project.id);
  if (activeProjectIds.length === 0) return [];

  const [draftRows, suggestionTicketIds] = await Promise.all([
    tx
      .select({
        id: operatorDrafts.id,
        projectId: operatorDrafts.projectId,
        ticketId: operatorDrafts.ticketId,
        kind: operatorDrafts.kind,
        createdAt: operatorDrafts.createdAt,
        lastHumanEditAt: operatorDrafts.lastHumanEditAt,
        snoozedUntil: operatorDrafts.snoozedUntil,
      })
      .from(operatorDrafts)
      .where(
        and(
          eq(operatorDrafts.operatorId, principal.id),
          inArray(operatorDrafts.projectId, activeProjectIds),
          isNull(operatorDrafts.discardedAt),
        ),
      )
      .limit(maxQueueItems + 1),
    currentSuggestionTickets(tx, activeProjectIds),
  ]);
  if (draftRows.length > maxQueueItems) tooManyItems();
  const draftTicketIds = draftRows.flatMap((draft) => (draft.ticketId ? [draft.ticketId] : []));
  const requestedTicketIds = [...new Set([...draftTicketIds, ...suggestionTicketIds])];
  if (requestedTicketIds.length > maxQueueItems) tooManyItems();
  const ticketRows = await tx
    .select({
      id: tickets.id,
      projectId: tickets.projectId,
      number: tickets.number,
      assigneeUserId: tickets.assigneeUserId,
      assigneeAgentId: tickets.assigneeAgentId,
      status: tickets.status,
      pendingSince: tickets.pendingSince,
      remindAt: tickets.remindAt,
      createdAt: tickets.createdAt,
    })
    .from(tickets)
    .where(
      and(
        inArray(tickets.projectId, activeProjectIds),
        assignmentWhere(principal, assignment),
        isNull(tickets.junkAt),
        isNull(tickets.trashedAt),
        or(
          and(
            ne(tickets.status, "resolved"),
            isNotNull(tickets.remindAt),
            lte(tickets.remindAt, asOf),
          ),
          and(
            eq(tickets.status, "open"),
            isNotNull(tickets.pendingSince),
            or(isNull(tickets.remindAt), gt(tickets.remindAt, asOf)),
          ),
          requestedTicketIds.length ? inArray(tickets.id, requestedTicketIds) : undefined,
        ),
      ),
    )
    .limit(maxQueueItems + 1);
  if (ticketRows.length > maxQueueItems) tooManyItems();
  const draftsByTicket = new Map<string, typeof draftRows>();
  const firstEmailDrafts = [] as typeof draftRows;
  for (const draft of draftRows) {
    if (draft.kind === "firstEmail" || draft.ticketId === null) {
      firstEmailDrafts.push(draft);
      continue;
    }
    draftsByTicket.set(draft.ticketId, [...(draftsByTicket.get(draft.ticketId) ?? []), draft]);
  }
  const sortable: SortableItem[] = [];
  for (const ticket of ticketRows) {
    const settings = projectMap.get(ticket.projectId);
    if (!settings) continue;
    const ticketDrafts = draftsByTicket.get(ticket.id) ?? [];
    const visibleDrafts = ticketDrafts.filter(
      (draft) => !draft.snoozedUntil || draft.snoozedUntil.getTime() <= asOf.getTime(),
    );
    const activeTicketReminder = ticket.status !== "resolved";
    const futureTicketSnooze =
      activeTicketReminder &&
      ticket.remindAt !== null &&
      ticket.remindAt.getTime() > asOf.getTime();
    if (futureTicketSnooze) continue;
    const dueTicketSnooze =
      activeTicketReminder &&
      ticket.remindAt !== null &&
      ticket.remindAt.getTime() <= asOf.getTime();
    const staleDrafts = visibleDrafts.filter(
      (draft) =>
        asOf.getTime() >=
        thresholdAt(draft.lastHumanEditAt, settings.draftThresholdHours).getTime(),
    );
    const dueDraftSnoozes = ticketDrafts.filter(
      (draft) => draft.snoozedUntil !== null && draft.snoozedUntil.getTime() <= asOf.getTime(),
    );
    const hasSuggestion = suggestionTicketIds.has(ticket.id);
    const isUnanswered = ticket.status === "open" && ticket.pendingSince !== null;
    const why: Reason[] = [];
    if (dueTicketSnooze || dueDraftSnoozes.length) why.push("due_snooze");
    if (staleDrafts.length) why.push("stale_draft");
    if (isUnanswered) why.push("unanswered");
    if (hasSuggestion) why.push("suggestion");
    if (!why.length) continue;

    const selectedDraft = [...visibleDrafts].sort((a, b) => {
      const category = (draft: (typeof visibleDrafts)[number]) =>
        dueDraftSnoozes.some((due) => due.id === draft.id)
          ? 0
          : staleDrafts.some((stale) => stale.id === draft.id)
            ? 1
            : 2;
      return (
        category(a) - category(b) ||
        a.createdAt.getTime() - b.createdAt.getTime() ||
        a.id.localeCompare(b.id)
      );
    })[0];
    const dueAt = minTime([
      dueTicketSnooze ? ticket.remindAt : null,
      ...dueDraftSnoozes.map((draft) => draft.snoozedUntil),
      ...staleDrafts.map((draft) =>
        thresholdAt(draft.lastHumanEditAt, settings.draftThresholdHours),
      ),
    ]);
    const attention = why.includes("due_snooze") || why.includes("stale_draft");
    const sortTime = ticket.pendingSince ?? selectedDraft?.createdAt ?? ticket.createdAt;
    sortable.push({
      value: {
        item: {
          projectId: ticket.projectId,
          shortLabel: settings.shortLabel,
          color: settings.color,
          ticketId: ticket.id,
          ticketNumber: ticket.number,
          assigneeUserId: ticket.assigneeUserId,
          assigneeAgentId: ticket.assigneeAgentId,
          draftId: selectedDraft?.id ?? null,
          pendingSince: date(ticket.pendingSince),
          dueAt: date(dueAt),
          reasons: makeReasons(why),
        },
        meta: {
          draftIds: visibleDrafts.map((draft) => draft.id),
          staleDraftIds: staleDrafts.map((draft) => draft.id),
          dueDraftIds: dueDraftSnoozes.map((draft) => draft.id),
          ticketReminder: dueTicketSnooze,
          suggestion: hasSuggestion,
          draftOnly: false,
          draftThresholdHours: settings.draftThresholdHours,
        },
      },
      workId: ticket.id,
      stablePendingAt: sortTime,
      queueClass: attention ? 0 : isUnanswered ? 1 : 2,
      dueAt,
    });
  }

  for (const draft of assignment ? [] : firstEmailDrafts) {
    const settings = projectMap.get(draft.projectId);
    if (!settings || (draft.snoozedUntil && draft.snoozedUntil.getTime() > asOf.getTime()))
      continue;
    const dueDraftSnooze =
      draft.snoozedUntil !== null && draft.snoozedUntil.getTime() <= asOf.getTime();
    const dueStale =
      asOf.getTime() >= thresholdAt(draft.lastHumanEditAt, settings.draftThresholdHours).getTime();
    const why: Reason[] = ["draft_only"];
    if (dueDraftSnooze) why.push("due_snooze");
    if (dueStale) why.push("stale_draft");
    const dueAt = minTime([
      dueDraftSnooze ? draft.snoozedUntil : null,
      dueStale ? thresholdAt(draft.lastHumanEditAt, settings.draftThresholdHours) : null,
    ]);
    sortable.push({
      value: {
        item: {
          projectId: draft.projectId,
          shortLabel: settings.shortLabel,
          color: settings.color,
          ticketId: null,
          ticketNumber: null,
          draftId: draft.id,
          // A first email has no ticket clock; creation time is its queue-order fallback.
          pendingSince: date(draft.createdAt),
          dueAt: date(dueAt),
          reasons: makeReasons(why),
        },
        meta: {
          draftIds: [draft.id],
          staleDraftIds: dueStale ? [draft.id] : [],
          dueDraftIds: dueDraftSnooze ? [draft.id] : [],
          ticketReminder: false,
          suggestion: false,
          draftOnly: true,
          draftThresholdHours: settings.draftThresholdHours,
        },
      },
      workId: draft.id,
      stablePendingAt: draft.createdAt,
      queueClass: dueDraftSnooze || dueStale ? 0 : 2,
      dueAt,
    });
  }
  return sorted(sortable, order);
}

async function saveSnapshot(
  principal: Principal,
  projectIds: string[],
  items: SnapshotPayload[],
  snapshotAt: Date,
): Promise<string> {
  const snapshotId = randomUUID();
  const expiresAt = new Date(snapshotAt.getTime() + snapshotLifetimeMs);
  await db().transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${"operator-queue:" + principal.id}, 0))`,
    );
    await tx
      .delete(operatorQueueSnapshots)
      .where(
        and(
          eq(operatorQueueSnapshots.operatorId, principal.id),
          lte(operatorQueueSnapshots.expiresAt, snapshotAt),
        ),
      );
    const current = await tx
      .select({ id: operatorQueueSnapshots.id })
      .from(operatorQueueSnapshots)
      .where(
        and(
          eq(operatorQueueSnapshots.operatorId, principal.id),
          gt(operatorQueueSnapshots.expiresAt, snapshotAt),
        ),
      )
      .orderBy(desc(operatorQueueSnapshots.snapshotAt))
      .limit(maxActiveSnapshots);
    if (current.length >= maxActiveSnapshots) {
      await tx.delete(operatorQueueSnapshots).where(
        inArray(
          operatorQueueSnapshots.id,
          current.slice(maxActiveSnapshots - 1).map((row) => row.id),
        ),
      );
    }
    await tx.insert(operatorQueueSnapshots).values({
      id: snapshotId,
      operatorId: principal.id,
      projectIds,
      itemCount: items.length,
      snapshotAt,
      expiresAt,
    });
    for (let offset = 0; offset < items.length; offset += insertBatchSize) {
      const batch = items.slice(offset, offset + insertBatchSize);
      await tx.insert(operatorQueueSnapshotItems).values(
        batch.map((item, index) => ({
          snapshotId,
          position: offset + index,
          projectId: item.item.projectId,
          item,
        })),
      );
    }
  });
  return snapshotId;
}

async function currentVisibleProjects(
  projectIds: string[],
  principal: Principal,
): Promise<string[]> {
  const stillGranted = new Set(allowedProjectIds(principal, "ticket.read"));
  const candidates = projectIds.filter((projectId) => stillGranted.has(projectId));
  if (!candidates.length) return [];
  return db()
    .select({ id: projects.id })
    .from(projects)
    .where(and(inArray(projects.id, candidates), isNull(projects.archivedAt)))
    .then((rows) => rows.map((row) => row.id));
}

async function currentizeSnapshotItems(
  principal: Principal,
  payloads: SnapshotPayload[],
  projectIds: string[],
  now: Date,
  assignment?: string,
): Promise<(QueueItem | null)[]> {
  if (!payloads.length || !projectIds.length) return payloads.map(() => null);
  const ticketIds = [
    ...new Set(payloads.flatMap(({ item }) => (item.ticketId ? [item.ticketId] : []))),
  ];
  const draftIds = [...new Set(payloads.flatMap(({ meta }) => meta.draftIds))];
  return db().transaction(async (tx) => {
    const [projectRows, ticketRows, draftRows, suggestionIds] = await Promise.all([
      tx
        .select({
          id: projects.id,
          slug: projects.slug,
          color: projects.color,
          settings: projects.settings,
        })
        .from(projects)
        .where(and(inArray(projects.id, projectIds), isNull(projects.archivedAt))),
      ticketIds.length
        ? tx
            .select({
              id: tickets.id,
              projectId: tickets.projectId,
              status: tickets.status,
              assigneeUserId: tickets.assigneeUserId,
              assigneeAgentId: tickets.assigneeAgentId,
              pendingSince: tickets.pendingSince,
              remindAt: tickets.remindAt,
              junkAt: tickets.junkAt,
              trashedAt: tickets.trashedAt,
            })
            .from(tickets)
            .where(
              and(
                inArray(tickets.id, ticketIds),
                assignmentWhere(principal, assignment),
                isNull(tickets.junkAt),
                isNull(tickets.trashedAt),
              ),
            )
        : Promise.resolve([]),
      draftIds.length || ticketIds.length
        ? tx
            .select({
              id: operatorDrafts.id,
              projectId: operatorDrafts.projectId,
              ticketId: operatorDrafts.ticketId,
              kind: operatorDrafts.kind,
              createdAt: operatorDrafts.createdAt,
              lastHumanEditAt: operatorDrafts.lastHumanEditAt,
              snoozedUntil: operatorDrafts.snoozedUntil,
            })
            .from(operatorDrafts)
            .where(
              and(
                eq(operatorDrafts.operatorId, principal.id),
                inArray(operatorDrafts.projectId, projectIds),
                isNull(operatorDrafts.discardedAt),
                or(
                  draftIds.length ? inArray(operatorDrafts.id, draftIds) : undefined,
                  ticketIds.length ? inArray(operatorDrafts.ticketId, ticketIds) : undefined,
                ),
              ),
            )
        : Promise.resolve([]),
      currentSuggestionTickets(tx, projectIds, ticketIds),
    ]);
    const projectMap = new Map(
      projectRows.map((project) => [project.id, operatorProjectSettings(project)]),
    );
    const ticketMap = new Map(ticketRows.map((ticket) => [ticket.id, ticket]));
    const draftMap = new Map(draftRows.map((draft) => [draft.id, draft]));
    const draftsByTicket = new Map<string, typeof draftRows>();
    for (const draft of draftRows) {
      if (!draft.ticketId) continue;
      draftsByTicket.set(draft.ticketId, [...(draftsByTicket.get(draft.ticketId) ?? []), draft]);
    }

    return payloads.map((payload) => {
      const { item, meta } = payload;
      const projectSettings = projectMap.get(item.projectId);
      if (!projectSettings) return null;
      const originalReasons = new Set(item.reasons);
      if (meta.draftOnly) {
        if (assignment) return null;
        const draft = item.draftId ? draftMap.get(item.draftId) : undefined;
        if (
          draft?.kind !== "firstEmail" ||
          draft.ticketId !== null ||
          (draft.snoozedUntil !== null && draft.snoozedUntil.getTime() > now.getTime())
        )
          return null;
        const stale =
          originalReasons.has("stale_draft") &&
          meta.staleDraftIds.includes(draft.id) &&
          now.getTime() >= thresholdAt(draft.lastHumanEditAt, meta.draftThresholdHours).getTime();
        const due =
          originalReasons.has("due_snooze") &&
          meta.dueDraftIds.includes(draft.id) &&
          draft.snoozedUntil !== null &&
          draft.snoozedUntil.getTime() <= now.getTime();
        const why: Reason[] = ["draft_only"];
        if (due) why.push("due_snooze");
        if (stale) why.push("stale_draft");
        return {
          ...item,
          draftId: draft.id,
          dueAt: date(
            minTime([
              due ? draft.snoozedUntil : null,
              stale ? thresholdAt(draft.lastHumanEditAt, meta.draftThresholdHours) : null,
            ]),
          ),
          reasons: makeReasons(why),
        };
      }

      const ticket = item.ticketId ? ticketMap.get(item.ticketId) : undefined;
      if (ticket?.projectId !== item.projectId) return null;
      // A ticket snooze hides the whole ticket work item, including its drafts
      // and suggestions, until the reminder time arrives.
      if (
        ticket.status !== "resolved" &&
        ticket.remindAt !== null &&
        ticket.remindAt.getTime() > now.getTime()
      )
        return null;

      const ticketDrafts = (draftsByTicket.get(ticket.id) ?? []).filter((draft) =>
        meta.draftIds.includes(draft.id),
      );
      const visibleDrafts = ticketDrafts.filter(
        (draft) => !draft.snoozedUntil || draft.snoozedUntil.getTime() <= now.getTime(),
      );
      const staleDrafts = visibleDrafts.filter(
        (draft) =>
          meta.staleDraftIds.includes(draft.id) &&
          now.getTime() >= thresholdAt(draft.lastHumanEditAt, meta.draftThresholdHours).getTime(),
      );
      const dueDrafts = ticketDrafts.filter(
        (draft) =>
          meta.dueDraftIds.includes(draft.id) &&
          draft.snoozedUntil !== null &&
          draft.snoozedUntil.getTime() <= now.getTime(),
      );
      const ticketDue =
        originalReasons.has("due_snooze") &&
        meta.ticketReminder &&
        ticket.status !== "resolved" &&
        ticket.remindAt !== null &&
        ticket.remindAt.getTime() <= now.getTime();
      const stale = originalReasons.has("stale_draft") && staleDrafts.length > 0;
      const due = originalReasons.has("due_snooze") && (ticketDue || dueDrafts.length > 0);
      const unanswered =
        originalReasons.has("unanswered") &&
        ticket.status === "open" &&
        ticket.pendingSince !== null;
      const suggestion = originalReasons.has("suggestion") && suggestionIds.has(ticket.id);
      const why: Reason[] = [];
      if (due) why.push("due_snooze");
      if (stale) why.push("stale_draft");
      if (unanswered) why.push("unanswered");
      if (suggestion) why.push("suggestion");
      if (!why.length) return null;

      const selectedDraft = [...visibleDrafts].sort((a, b) => {
        const category = (draft: (typeof visibleDrafts)[number]) =>
          dueDrafts.some((entry) => entry.id === draft.id)
            ? 0
            : staleDrafts.some((entry) => entry.id === draft.id)
              ? 1
              : 2;
        return (
          category(a) - category(b) ||
          a.createdAt.getTime() - b.createdAt.getTime() ||
          a.id.localeCompare(b.id)
        );
      })[0];
      return {
        ...item,
        assigneeUserId: ticket.assigneeUserId,
        assigneeAgentId: ticket.assigneeAgentId,
        draftId: selectedDraft?.id ?? null,
        dueAt: date(
          minTime([
            ticketDue ? ticket.remindAt : null,
            ...dueDrafts.map((draft) => draft.snoozedUntil),
            ...staleDrafts.map((draft) =>
              thresholdAt(draft.lastHumanEditAt, meta.draftThresholdHours),
            ),
          ]),
        ),
        reasons: makeReasons(why),
      };
    });
  });
}

function decodeSnapshot(raw: Record<string, unknown>): SnapshotPayload {
  return snapshotPayload.parse(raw);
}

export async function listOperatorQueue(
  principal: Principal,
  rawInput: QueueInput,
  now = new Date(),
) {
  requireOperator(principal);
  const input = queueInput.parse(rawInput);
  const requested = input.projects?.length
    ? [...new Set(input.projects.map((value) => id.parse(value)))]
    : undefined;
  const snapshotAt = now;

  if (!input.cursor) {
    const visible = await activeProjectIds(principal, "ticket.read", requested);
    const items = await db().transaction(async (tx) => {
      await tx.execute(sql`set transaction isolation level repeatable read`);
      return createSnapshotItems(
        tx,
        principal,
        [...new Set(visible)],
        snapshotAt,
        input.sort,
        input.assignment,
      );
    });
    if (items.length > maxQueueItems) tooManyItems();
    if (items.length <= input.limit)
      return operatorQueuePage.parse({
        items: items.map(({ item }) => item),
        snapshotAt: snapshotAt.toISOString(),
        next: null,
      });
    const snapshotId = await saveSnapshot(principal, [...new Set(visible)], items, snapshotAt);
    return operatorQueuePage.parse({
      items: items.slice(0, input.limit).map(({ item }) => item),
      snapshotAt: snapshotAt.toISOString(),
      next: makeCursor(snapshotId, input.limit, principal.id),
    });
  }

  const cursor = readCursor(input.cursor, principal.id);
  const [snapshot] = await db()
    .select()
    .from(operatorQueueSnapshots)
    .where(
      and(
        eq(operatorQueueSnapshots.id, cursor.snapshotId),
        eq(operatorQueueSnapshots.operatorId, principal.id),
      ),
    );
  if (!snapshot || snapshot.expiresAt.getTime() <= now.getTime()) {
    if (snapshot)
      await db().delete(operatorQueueSnapshots).where(eq(operatorQueueSnapshots.id, snapshot.id));
    throw new DomainError("invalid_input", 400);
  }
  if (requested?.some((projectId) => !snapshot.projectIds.includes(projectId)))
    throw new DomainError("invalid_input", 400);
  const pageProjectIds = requested
    ? snapshot.projectIds.filter((projectId) => requested.includes(projectId))
    : snapshot.projectIds;
  const visibleProjects = new Set(await currentVisibleProjects(pageProjectIds, principal));
  const result: QueueItem[] = [];
  let position = cursor.offset;
  let hasMore = false;
  while (position < snapshot.itemCount && result.length <= input.limit) {
    const rows = await db()
      .select({
        position: operatorQueueSnapshotItems.position,
        projectId: operatorQueueSnapshotItems.projectId,
        item: operatorQueueSnapshotItems.item,
      })
      .from(operatorQueueSnapshotItems)
      .where(
        and(
          eq(operatorQueueSnapshotItems.snapshotId, snapshot.id),
          sql`${operatorQueueSnapshotItems.position} >= ${position}`,
        ),
      )
      .orderBy(asc(operatorQueueSnapshotItems.position))
      .limit(pageReadBatchSize);
    if (!rows.length) break;
    const visibleRows = rows.filter((row) => visibleProjects.has(row.projectId));
    const payloads = visibleRows.map((row) => decodeSnapshot(row.item));
    const currentItems = await currentizeSnapshotItems(
      principal,
      payloads,
      [...visibleProjects],
      now,
      input.assignment,
    );
    let visibleIndex = 0;
    for (const row of rows) {
      position = row.position + 1;
      if (!visibleProjects.has(row.projectId)) continue;
      const item = currentItems[visibleIndex];
      visibleIndex += 1;
      if (!item) continue;
      result.push(item);
      if (result.length > input.limit) {
        hasMore = true;
        position = row.position;
        break;
      }
    }
  }
  const items = result.slice(0, input.limit);
  return operatorQueuePage.parse({
    items,
    snapshotAt: snapshot.snapshotAt.toISOString(),
    next: hasMore ? makeCursor(snapshot.id, position, principal.id) : null,
  });
}
