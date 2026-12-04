import { randomUUID } from "node:crypto";
import { ticketAttention } from "../src/server/desk-attention";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq, inArray } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { db, sqlClient } from "../src/server/db";
import {
  memberships,
  messages,
  operatorDrafts,
  operatorQueueSnapshots,
  operatorSuggestions,
  projects,
  tickets,
  user,
} from "../src/server/db/schema";
import { listOperatorQueue } from "../src/server/operator-queue";
import type { Action, Principal } from "../src/domain/permissions";

const run = randomUUID().slice(0, 8);
const operatorId = `queue-${run}`;
const projectA = randomUUID();
const projectB = randomUUID();
const projectIds = [projectA, projectB];
const hour = 3_600_000;
const now = new Date("2026-11-30T12:00:00.000Z");
const at = (hours: number) => new Date(now.getTime() + hours * hour);
const readActions: Action[] = [
  "project.read",
  "ticket.read",
  "ticket.reply",
  "ticket.note",
  "ticket.outbound",
];

function principal(ids: string[] = projectIds): Principal {
  return {
    id: operatorId,
    kind: "human",
    active: true,
    owner: false,
    grants: ids.map((projectId) => ({ projectId, actions: readActions })),
  };
}

async function ticket(projectId = projectA, values: Partial<typeof tickets.$inferInsert> = {}) {
  const [row] = await db()
    .insert(tickets)
    .values({
      projectId,
      subject: `Queue ${randomUUID().slice(0, 5)}`,
      requesterEmail: "queue@example.test",
      requesterName: "Queue",
      language: "en",
      pendingSince: at(-1),
      ...values,
    })
    .returning();
  if (!row) throw new Error("no ticket created");
  return row;
}

async function humanDraft(
  projectId: string,
  ticketId: string | null,
  values: {
    kind?: "reply" | "note" | "firstEmail";
    createdAt?: Date;
    lastHumanEditAt?: Date;
    snoozedUntil?: Date | null;
  } = {},
) {
  const draftId = randomUUID();
  await db()
    .insert(operatorDrafts)
    .values({
      id: draftId,
      operatorId,
      projectId,
      ticketId,
      kind: values.kind ?? (ticketId ? "reply" : "firstEmail"),
      contentMarkdown: "Human text",
      createdAt: values.createdAt ?? at(-1),
      lastHumanEditAt: values.lastHumanEditAt ?? at(-1),
      snoozedUntil: values.snoozedUntil ?? null,
    });
  return draftId;
}

async function inboundSuggestion(
  ticketId: string,
  values: { ticketRevision?: number; promptVersion?: number; preparedAt?: Date } = {},
) {
  await db()
    .insert(operatorSuggestions)
    .values({
      ticketId,
      ticketRevision: values.ticketRevision ?? 1,
      promptVersion: values.promptVersion ?? 1,
      markdown: "Suggested text",
      truncated: false,
      preparedAt: values.preparedAt ?? at(-48),
    });
}

async function agentSuggestion(ticketId: string, baseRevision: number) {
  await db()
    .insert(messages)
    .values({
      id: randomUUID(),
      ticketId,
      authorType: "agent",
      authorName: "Agent",
      internal: false,
      markdown: "Agent draft",
      language: "en",
      deliveryState: "draft",
      source: { draft: { baseRevision, resolve: false } },
      createdAt: at(-72),
    });
}

const workspace = (shortLabel: string, autoPrepareInbound: boolean) => ({
  operatorWorkspace: {
    shortLabel,
    draftThresholdHours: 24,
    autoPrepareInbound,
    prompts: { firstEmail: null, reply: null, rewrite: null },
  },
});

beforeAll(async () => {
  await migrate(db(), { migrationsFolder: "drizzle" });
  await db()
    .insert(projects)
    .values([
      {
        id: projectA,
        name: "Queue A",
        slug: `queue-a-${run}`,
        color: "#123456",
        settings: workspace("Queue A", true),
      },
      {
        id: projectB,
        name: "Queue B",
        slug: `queue-b-${run}`,
        color: "#abcdef",
        settings: workspace("Queue B", false),
      },
    ]);
  await db()
    .insert(user)
    .values({ id: operatorId, name: "Queue operator", email: `${operatorId}@example.test` });
  await db()
    .insert(memberships)
    .values(
      projectIds.map((projectId) => ({ userId: operatorId, projectId, actions: readActions })),
    );
}, 60_000);

beforeEach(async () => {
  await db()
    .delete(operatorQueueSnapshots)
    .where(eq(operatorQueueSnapshots.operatorId, operatorId));
  await db().delete(operatorDrafts).where(eq(operatorDrafts.operatorId, operatorId));
  await db().delete(tickets).where(inArray(tickets.projectId, projectIds));
  await db()
    .update(projects)
    .set({ archivedAt: null, settings: workspace("Queue A", true) })
    .where(eq(projects.id, projectA));
  await db()
    .update(projects)
    .set({ archivedAt: null, settings: workspace("Queue B", false) })
    .where(eq(projects.id, projectB));
});

afterAll(async () => {
  await db()
    .delete(operatorQueueSnapshots)
    .where(eq(operatorQueueSnapshots.operatorId, operatorId));
  await db().delete(operatorDrafts).where(eq(operatorDrafts.operatorId, operatorId));
  await db().delete(tickets).where(inArray(tickets.projectId, projectIds));
  await db().delete(memberships).where(eq(memberships.userId, operatorId));
  await db().delete(projects).where(inArray(projects.id, projectIds));
  await db().delete(user).where(eq(user.id, operatorId));
  await sqlClient().end();
});

describe("the operator queue", () => {
  it("does not make a resolved ticket reminder work while keeping its stale draft visible", async () => {
    const due = await ticket(projectA, {
      status: "resolved",
      pendingSince: null,
      remindAt: at(-1),
    });
    const snoozed = await ticket(projectA, {
      status: "resolved",
      pendingSince: null,
      remindAt: at(2),
    });
    await humanDraft(projectA, snoozed.id, { lastHumanEditAt: at(-30) });

    const page = await listOperatorQueue(principal([projectA]), {}, now);
    expect(page.items.map(({ ticketId }) => ticketId)).toEqual([snoozed.id]);
    expect(page.items[0]?.reasons).toEqual(["stale_draft"]);
    expect((await ticketAttention(principal([projectA]), [due.id], now)).has(due.id)).toBe(false);
    expect(
      (await ticketAttention(principal([projectA]), [snoozed.id], now)).get(snoozed.id),
    ).toMatchObject({
      reasons: ["stale_draft"],
    });
  });

  it("orders due attention first, groups ticket reasons, and never ages suggestions as human drafts", async () => {
    const dueTicket = await ticket(projectA, {
      status: "waiting",
      pendingSince: null,
      remindAt: at(-4),
    });
    const grouped = await ticket(projectA, { pendingSince: at(-50), remindAt: at(-3) });
    const groupedDraft = await humanDraft(projectA, grouped.id, {
      lastHumanEditAt: at(-24),
      createdAt: at(-50),
    });
    const dueTicketLater = await ticket(projectA, {
      status: "waiting",
      pendingSince: null,
      remindAt: at(-2),
    });
    const dueDraftOnly = await humanDraft(projectA, null, {
      createdAt: at(-100),
      lastHumanEditAt: at(-1),
      snoozedUntil: at(-1),
    });
    const selectedDraftTicket = await ticket(projectA, {
      pendingSince: at(-40),
      remindAt: at(-1.5),
    });
    const dueReplyDraft = await humanDraft(projectA, selectedDraftTicket.id, {
      createdAt: at(-40),
      lastHumanEditAt: at(-1),
      snoozedUntil: at(-1),
      kind: "note",
    });
    await humanDraft(projectA, selectedDraftTicket.id, {
      createdAt: at(-40),
      lastHumanEditAt: at(-24),
      kind: "reply",
    });
    await humanDraft(projectA, selectedDraftTicket.id, {
      createdAt: at(-40),
      lastHumanEditAt: at(-1),
      kind: "reply",
    });
    const stale = await ticket(projectA, { pendingSince: at(-10) });
    await humanDraft(projectA, stale.id, { lastHumanEditAt: at(-24) });
    const suggestionTicket = await ticket(projectA, { pendingSince: at(-48) });
    await inboundSuggestion(suggestionTicket.id, { preparedAt: at(-72) });
    const agentSuggestedTicket = await ticket(projectA, { pendingSince: at(-42) });
    await agentSuggestion(agentSuggestedTicket.id, 1);
    const outdatedAgentSuggestion = await ticket(projectA, { pendingSince: at(-41) });
    await agentSuggestion(outdatedAgentSuggestion.id, 0);
    const outdatedSuggestionTicket = await ticket(projectA, { pendingSince: at(-30) });
    await inboundSuggestion(outdatedSuggestionTicket.id, {
      ticketRevision: 0,
      preparedAt: at(-72),
    });
    const oldPromptSuggestionTicket = await ticket(projectA, { pendingSince: at(-29) });
    await inboundSuggestion(oldPromptSuggestionTicket.id, { promptVersion: 0 });
    const disabledSuggestionTicket = await ticket(projectB, { pendingSince: at(-20) });
    await inboundSuggestion(disabledSuggestionTicket.id);
    const futureSnoozed = await ticket(projectA, { pendingSince: at(-80), remindAt: at(2) });
    await humanDraft(projectA, futureSnoozed.id, { lastHumanEditAt: at(-100) });
    await inboundSuggestion(futureSnoozed.id);
    const ordinary = await ticket(projectA, { pendingSince: at(-5) });
    const oldFreshFirstEmail = await humanDraft(projectA, null, {
      createdAt: at(-200),
      lastHumanEditAt: at(-1),
    });
    const futureFirstEmail = await humanDraft(projectA, null, {
      createdAt: at(-300),
      lastHumanEditAt: at(-100),
      snoozedUntil: at(1),
    });

    const result = await listOperatorQueue(principal(), { limit: 100 }, now);
    const itemIds = result.items.map((item) => item.ticketId ?? item.draftId);
    expect(itemIds.slice(0, 6)).toEqual([
      dueTicket.id,
      grouped.id,
      dueTicketLater.id,
      selectedDraftTicket.id,
      dueDraftOnly,
      stale.id,
    ]);
    const groupedItems = result.items.filter((item) => item.ticketId === grouped.id);
    expect(groupedItems).toHaveLength(1);
    expect(groupedItems[0]).toMatchObject({
      draftId: groupedDraft,
      reasons: ["due_snooze", "stale_draft", "unanswered"],
      dueAt: at(-3).toISOString(),
      shortLabel: "Queue A",
      color: "#123456",
    });
    expect(result.items.find((item) => item.ticketId === selectedDraftTicket.id)).toMatchObject({
      draftId: dueReplyDraft,
      reasons: ["due_snooze", "stale_draft", "unanswered"],
    });
    expect(result.items.find((item) => item.ticketId === suggestionTicket.id)?.reasons).toEqual([
      "unanswered",
      "suggestion",
    ]);
    expect(
      result.items.find((item) => item.ticketId === outdatedSuggestionTicket.id)?.reasons,
    ).toEqual(["unanswered"]);
    expect(
      result.items.find((item) => item.ticketId === disabledSuggestionTicket.id)?.reasons,
    ).toEqual(["unanswered"]);
    expect(result.items.find((item) => item.ticketId === agentSuggestedTicket.id)?.reasons).toEqual(
      ["unanswered", "suggestion"],
    );
    expect(
      result.items.find((item) => item.ticketId === outdatedAgentSuggestion.id)?.reasons,
    ).toEqual(["unanswered"]);
    expect(
      result.items.find((item) => item.ticketId === oldPromptSuggestionTicket.id)?.reasons,
    ).toEqual(["unanswered"]);
    expect(result.items.some((item) => item.ticketId === futureSnoozed.id)).toBe(false);
    expect(result.items.some((item) => item.draftId === futureFirstEmail)).toBe(false);
    const desk = await ticketAttention(
      principal(),
      [dueTicket.id, stale.id, grouped.id, futureSnoozed.id, suggestionTicket.id],
      now,
    );
    expect(desk.get(dueTicket.id)).toEqual({
      dueAt: at(-4).toISOString(),
      reasons: ["due_snooze"],
    });
    expect(desk.get(stale.id)).toEqual({
      dueAt: now.toISOString(),
      reasons: ["stale_draft"],
    });
    expect(desk.get(grouped.id)).toEqual({
      dueAt: at(-3).toISOString(),
      reasons: ["due_snooze", "stale_draft"],
    });
    expect(desk.has(futureSnoozed.id)).toBe(false);
    expect(desk.has(suggestionTicket.id)).toBe(false);
    expect(result.items.at(-2)?.ticketId).toBe(ordinary.id);
    expect(result.items.at(-1)).toMatchObject({
      draftId: oldFreshFirstEmail,
      ticketId: null,
      pendingSince: at(-200).toISOString(),
      reasons: ["draft_only"],
    });
  });

  it("orders strictly by arrival, newest first, when asked to, and pages in that order", async () => {
    const oldest = await ticket(projectA, { pendingSince: at(-30) });
    const dueButOld = await ticket(projectA, {
      status: "waiting",
      pendingSince: null,
      createdAt: at(-60),
      remindAt: at(-5),
    });
    const middle = await ticket(projectA, { pendingSince: at(-10) });
    const newest = await ticket(projectA, { pendingSince: at(-2) });
    const wanted = [newest.id, middle.id, oldest.id, dueButOld.id];
    const first = await listOperatorQueue(principal([projectA]), { limit: 2, sort: "newest" }, now);
    expect(first.items.map((item) => item.ticketId)).toEqual(wanted.slice(0, 2));
    const second = await listOperatorQueue(
      principal([projectA]),
      { limit: 2, sort: "newest", cursor: first.next ?? undefined },
      now,
    );
    expect(second.items.map((item) => item.ticketId)).toEqual(wanted.slice(2, 4));
    // Without the option a due snooze still comes first, as before.
    const urgent = await listOperatorQueue(principal([projectA]), { limit: 10 }, now);
    expect(urgent.items[0]?.ticketId).toBe(dueButOld.id);
  });
  it("keeps cursor ordering stable while masking deleted tickets and discarded drafts", async () => {
    const first = await ticket(projectA, { pendingSince: at(-10) });
    const deleted = await ticket(projectA, { pendingSince: at(-9) });
    const third = await ticket(projectA, { pendingSince: at(-8) });
    const thirdDraft = await humanDraft(projectA, third.id, {
      createdAt: at(-8),
      lastHumanEditAt: at(-1),
    });
    const fourth = await ticket(projectA, { pendingSince: at(-7) });
    const fourthDraft = await humanDraft(projectA, fourth.id, {
      createdAt: at(-7),
      lastHumanEditAt: at(-1),
    });
    const discardedDraft = await humanDraft(projectA, null, {
      createdAt: at(-200),
      lastHumanEditAt: at(-1),
    });
    const page1 = await listOperatorQueue(principal([projectA]), { limit: 1 }, now);
    expect(page1.items[0]?.ticketId).toBe(first.id);
    expect(page1.next).not.toBeNull();

    await db().delete(tickets).where(eq(tickets.id, deleted.id));
    const page2 = await listOperatorQueue(
      principal([projectA]),
      { limit: 1, cursor: page1.next ?? undefined },
      at(1 / 60),
    );
    expect(page2.items[0]?.ticketId).toBe(third.id);
    expect(page2.items[0]?.draftId).toBe(thirdDraft);
    expect(page2.items.some((item) => item.ticketId === deleted.id)).toBe(false);
    expect(page2.next).not.toBeNull();

    await db()
      .update(operatorDrafts)
      .set({ discardedAt: at(1 / 60) })
      .where(eq(operatorDrafts.id, fourthDraft));
    const page3 = await listOperatorQueue(
      principal([projectA]),
      { limit: 1, cursor: page2.next ?? undefined },
      at(2 / 60),
    );
    expect(page3.items[0]).toMatchObject({ ticketId: fourth.id, draftId: null });
    expect(page3.next).not.toBeNull();

    await db()
      .update(operatorDrafts)
      .set({ discardedAt: at(2 / 60) })
      .where(eq(operatorDrafts.id, discardedDraft));
    const page4 = await listOperatorQueue(
      principal([projectA]),
      { limit: 1, cursor: page3.next ?? undefined },
      at(3 / 60),
    );
    expect(page4.items).toEqual([]);
    expect(page4.next).toBeNull();
  });

  it("rechecks project access on every page and ignores tickets created after the snapshot", async () => {
    const firstA = await ticket(projectA, { pendingSince: at(-5) });
    const inB = await ticket(projectB, { pendingSince: at(-4) });
    const secondA = await ticket(projectA, { pendingSince: at(-3) });
    const page1 = await listOperatorQueue(principal(), { limit: 1 }, now);
    expect(page1.items[0]?.ticketId).toBe(firstA.id);
    expect(page1.next).not.toBeNull();

    const addedAfterSnapshot = await ticket(projectA, { pendingSince: at(-50) });
    const page2 = await listOperatorQueue(
      principal([projectA]),
      { limit: 1, cursor: page1.next ?? undefined, projects: [projectA] },
      at(1 / 60),
    );
    expect(page2.items[0]?.ticketId).toBe(secondA.id);
    expect(page2.items.some((item) => item.ticketId === inB.id)).toBe(false);
    expect(page2.items.some((item) => item.ticketId === addedAfterSnapshot.id)).toBe(false);
    await expect(
      listOperatorQueue(
        principal(),
        { limit: 1, cursor: page1.next ?? undefined, projects: [randomUUID()] },
        at(1 / 60),
      ),
    ).rejects.toMatchObject({ code: "invalid_input", status: 400 });
  });

  it("rejects tampered and expired signed cursors", async () => {
    await ticket(projectA, { pendingSince: at(-2) });
    await ticket(projectA, { pendingSince: at(-1) });
    const page = await listOperatorQueue(principal([projectA]), { limit: 1 }, now);
    const cursor = page.next;
    expect(cursor).not.toBeNull();
    if (!cursor) throw new Error("expected a second page");
    const last = cursor.at(-1) === "a" ? "b" : "a";
    const tampered = `${cursor.slice(0, -1)}${last}`;
    await expect(
      listOperatorQueue(principal([projectA]), { limit: 1, cursor: tampered }, at(1 / 60)),
    ).rejects.toMatchObject({ code: "invalid_input", status: 400 });
    await expect(
      listOperatorQueue(principal([projectA]), { limit: 1, cursor }, at(16 * 60)),
    ).rejects.toMatchObject({ code: "invalid_input", status: 400 });
  });

  it("applies a project-only filter without changing the snapshot source", async () => {
    await ticket(projectA, { pendingSince: at(-2) });
    const inB = await ticket(projectB, { pendingSince: at(-1) });
    const page = await listOperatorQueue(principal(), { projects: [projectB] }, now);
    expect(page.items).toHaveLength(1);
    expect(page.items[0]?.ticketId).toBe(inB.id);
    expect(page.items[0]?.shortLabel).toBe("Queue B");
  });

  it("revalidates suggestion policy and suppresses a ticket snoozed after the snapshot", async () => {
    const first = await ticket(projectA, { pendingSince: at(-10) });
    const suggestion = await ticket(projectA, { pendingSince: at(-9) });
    await inboundSuggestion(suggestion.id, { preparedAt: at(-72) });
    const futureAfterSnapshot = await ticket(projectA, { pendingSince: at(-8) });
    const page1 = await listOperatorQueue(principal([projectA]), { limit: 1 }, now);
    expect(page1.items[0]?.ticketId).toBe(first.id);
    expect(page1.next).not.toBeNull();

    await db()
      .update(projects)
      .set({ settings: workspace("Queue A", false) })
      .where(eq(projects.id, projectA));
    await db()
      .update(tickets)
      .set({ remindAt: at(2) })
      .where(eq(tickets.id, futureAfterSnapshot.id));
    const page2 = await listOperatorQueue(
      principal([projectA]),
      { limit: 1, cursor: page1.next ?? undefined },
      at(1 / 60),
    );
    expect(page2.items).toMatchObject([{ ticketId: suggestion.id, reasons: ["unanswered"] }]);
    expect(page2.items.some((item) => item.ticketId === futureAfterSnapshot.id)).toBe(false);
  });

  it("keeps due first-email snoozes ahead of ordinary tickets and revalidates the draft", async () => {
    const due = await ticket(projectA, { status: "waiting", pendingSince: null, remindAt: at(-4) });
    const firstEmail = await humanDraft(projectA, null, {
      createdAt: at(-20),
      lastHumanEditAt: at(-24),
      snoozedUntil: at(-1),
    });
    await ticket(projectA, { pendingSince: at(-1) });

    const page1 = await listOperatorQueue(principal([projectA]), { limit: 1 }, now);
    expect(page1.items[0]?.ticketId).toBe(due.id);
    expect(page1.next).not.toBeNull();
    const page2 = await listOperatorQueue(
      principal([projectA]),
      { limit: 1, cursor: page1.next ?? undefined },
      at(1 / 60),
    );
    expect(page2.items[0]).toMatchObject({
      draftId: firstEmail,
      ticketId: null,
      reasons: ["due_snooze", "stale_draft", "draft_only"],
    });
  });

  it("filters an archived project from an existing snapshot", async () => {
    const firstA = await ticket(projectA, { pendingSince: at(-5) });
    const archivedB = await ticket(projectB, { pendingSince: at(-4) });
    const secondA = await ticket(projectA, { pendingSince: at(-3) });
    const page1 = await listOperatorQueue(principal(), { limit: 1 }, now);
    expect(page1.items[0]?.ticketId).toBe(firstA.id);
    await db()
      .update(projects)
      .set({ archivedAt: at(1 / 60) })
      .where(eq(projects.id, projectB));
    const page2 = await listOperatorQueue(
      principal(),
      { limit: 1, cursor: page1.next ?? undefined },
      at(2 / 60),
    );
    expect(page2.items[0]?.ticketId).toBe(secondA.id);
    expect(page2.items.some((item) => item.ticketId === archivedB.id)).toBe(false);
  });

  it("expires snapshots, caps active snapshots, and cleans them when no projects remain", async () => {
    await ticket(projectA, { pendingSince: at(-2) });
    await ticket(projectA, { pendingSince: at(-1) });
    const initial = await listOperatorQueue(principal([projectA]), { limit: 1 }, now);
    expect(initial.next).not.toBeNull();
    const snapshots = await db()
      .select({ id: operatorQueueSnapshots.id })
      .from(operatorQueueSnapshots)
      .where(eq(operatorQueueSnapshots.operatorId, operatorId));
    const oldSnapshot = snapshots[0];
    if (!oldSnapshot) throw new Error("expected a saved snapshot");
    await db()
      .update(operatorQueueSnapshots)
      .set({ expiresAt: at(-1) })
      .where(eq(operatorQueueSnapshots.id, oldSnapshot.id));

    for (let index = 1; index <= 6; index += 1)
      await listOperatorQueue(principal([projectA]), { limit: 1 }, at(index / 60));
    const remaining = await db()
      .select()
      .from(operatorQueueSnapshots)
      .where(eq(operatorQueueSnapshots.operatorId, operatorId));
    expect(remaining).toHaveLength(5);
    const empty = await listOperatorQueue(principal([]), { limit: 1 }, at(7 / 60));
    expect(empty).toMatchObject({ items: [], next: null });
  });

  it("uses legacy project defaults and rejects unusable queue callers or filters", async () => {
    await db().update(projects).set({ settings: {} }).where(eq(projects.id, projectA));
    const oldProjectTicket = await ticket(projectA, { pendingSince: at(-1) });
    const oldProjectDraft = await humanDraft(projectA, oldProjectTicket.id, {
      lastHumanEditAt: at(-24),
    });
    const defaultPage = await listOperatorQueue(principal([projectA]), { limit: 10 }, now);
    expect(defaultPage.items[0]).toMatchObject({
      ticketId: oldProjectTicket.id,
      draftId: oldProjectDraft,
      shortLabel: `queue-a-${run}`.slice(0, 16),
      reasons: ["stale_draft", "unanswered"],
    });
    await expect(listOperatorQueue(principal([]), { limit: 0 }, now)).rejects.toMatchObject({
      name: "ZodError",
    });
    await expect(
      listOperatorQueue({ ...principal([projectA]), active: false }, {}, now),
    ).rejects.toMatchObject({ code: "forbidden", status: 403 });
    await expect(
      listOperatorQueue(principal([projectA]), { projects: [projectB] }, now),
    ).rejects.toMatchObject({ code: "not_found", status: 404 });
  });
});
