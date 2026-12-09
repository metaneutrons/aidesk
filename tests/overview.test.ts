import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { inArray } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { db, sqlClient } from "../src/server/db";
import { agents, projects, tickets } from "../src/server/db/schema";
import { getOverview, listProjects, listTickets } from "../src/server/operations";
import { readInbox } from "../src/server/ticket-queries";
import { clampLimit, listCeiling, listStep } from "../src/domain/paging";
import type { Principal } from "../src/domain/permissions";
import { handle } from "../src/server/api/router";
const projectId = randomUUID();
const otherProject = randomUUID();
const hidden = randomUUID();
const quick = randomUUID();
const viewsProject = randomUUID();
const now = new Date("2026-10-13T12:00:00Z");
const hoursAgo = (hours: number) => new Date(now.getTime() - hours * 3_600_000);
const reader: Principal = {
  id: `overview-${projectId}`,
  kind: "human",
  active: true,
  owner: false,
  grants: [
    { projectId, actions: ["project.read", "ticket.read"] },
    { projectId: otherProject, actions: ["project.read", "ticket.read"] },
    { projectId: quick, actions: ["project.read", "ticket.read"] },
    { projectId: viewsProject, actions: ["project.read", "ticket.read"] },
  ],
};
async function ticket(project: string, values: Partial<typeof tickets.$inferInsert> = {}) {
  await db()
    .insert(tickets)
    .values({
      projectId: project,
      subject: "Overview",
      requesterEmail: "kim@example.test",
      requesterName: "Kim",
      language: "en",
      ...values,
    });
}
beforeAll(async () => {
  await migrate(db(), { migrationsFolder: "drizzle" });
  await db()
    .insert(projects)
    .values(
      [projectId, otherProject, hidden, quick, viewsProject].map((id) => ({
        id,
        name: id.slice(0, 6),
        slug: `overview-${id}`,
        ...(id === quick ? { settings: { overdueHours: 12 } } : {}),
      })),
    );
  // Project A: one overdue (30 h), one just under the limit (23 h), one waiting
  // with a due reminder, one resolved with a future reminder, one open, one with
  // another due reminder, one assigned to an agent, one junk that is ignored.
  await ticket(projectId, { pendingSince: hoursAgo(30) });
  await ticket(projectId, { pendingSince: hoursAgo(23) });
  await ticket(projectId, { status: "waiting", remindAt: hoursAgo(1) });
  await ticket(projectId, { status: "resolved", remindAt: new Date(now.getTime() + 3_600_000) });
  await ticket(projectId, { status: "open", pendingSince: hoursAgo(2) });
  await ticket(projectId, { remindAt: hoursAgo(5) });
  const [agent] = await db()
    .insert(agents)
    .values({
      name: "Overview agent",
      projectId,
      tokenHash: `overview-${projectId}`,
      expiresAt: new Date(now.getTime() + 86_400_000),
    })
    .returning();
  await ticket(projectId, { assigneeAgentId: agent?.id ?? null, status: "open" });
  await ticket(projectId, { junkAt: now, pendingSince: hoursAgo(90), remindAt: hoursAgo(2) });
  // Project B: more oldest-unanswered tickets than one project shows.
  for (let index = 0; index < 10; index++)
    await ticket(otherProject, { pendingSince: hoursAgo(10 + index) });
  // A project with its own limit of 12 hours: 13 h is overdue, 11 h is not.
  // A ticket exactly at the limit is overdue.
  await ticket(quick, { pendingSince: hoursAgo(13) });
  await ticket(quick, { pendingSince: hoursAgo(12) });
  await ticket(quick, { pendingSince: hoursAgo(11) });
  // A project the reader has no grant for must never be counted.
  await ticket(hidden, { pendingSince: hoursAgo(100) });
});
afterAll(async () => {
  const ids = [projectId, otherProject, hidden, quick, viewsProject];
  await db().delete(tickets).where(inArray(tickets.projectId, ids));
  await db().delete(agents).where(inArray(agents.projectId, ids));
  await db().delete(projects).where(inArray(projects.id, ids));
  await sqlClient().end();
});
describe("overview", () => {
  it("counts over every ticket of the authorized projects and leaves junk out", async () => {
    const overview = await getOverview(reader, [], now);
    const a = overview.projects.find((entry) => entry.projectId === projectId);
    expect(a).toEqual({
      projectId,
      total: 7,
      overdue: 1,
      unassigned: 4,
      remindersDue: 2,
      waiting: 1,
      needsReply: 3,
    });
    const b = overview.projects.find((entry) => entry.projectId === otherProject);
    expect(b).toMatchObject({ total: 10, overdue: 0, unassigned: 10 });
    expect(overview.projects.find((entry) => entry.projectId === hidden)).toBeUndefined();
  });
  it("counts overdue by the limit of each project", async () => {
    const overview = await getOverview(reader, [], now);
    expect(overview.projects.find((entry) => entry.projectId === quick)).toMatchObject({
      total: 3,
      overdue: 2,
    });
    // The default project holds a 23 h ticket that is not overdue under 24 h.
    expect(overview.projects.find((entry) => entry.projectId === projectId)?.overdue).toBe(1);
    const listed = await listProjects(reader);
    expect(listed.find((entry) => entry.id === quick)?.overdueHours).toBe(12);
    expect(listed.find((entry) => entry.id === projectId)?.overdueHours).toBe(24);
  });
  it("opens the same set of tickets that each overview metric counts", async () => {
    const counts = (await getOverview(reader, [projectId], now)).projects[0];
    expect(counts).toBeDefined();
    for (const view of ["overdue", "waiting", "unassigned", "remindersDue"] as const) {
      const page = await readInbox(reader, { projects: [projectId], view }, now);
      expect(page.rows).toHaveLength(counts?.[view] ?? -1);
      expect(page.cursor).toBeNull();
    }
  });
  it("lists the oldest unanswered tickets per project, at most eight", async () => {
    const overview = await getOverview(reader, [], now);
    const ofB = overview.oldest.filter((entry) => entry.projectId === otherProject);
    expect(ofB).toHaveLength(8);
    expect(ofB.map((entry) => entry.pendingSince?.getTime())).toEqual(
      [...ofB.map((entry) => entry.pendingSince?.getTime() ?? 0)].sort((a, b) => a - b),
    );
    expect(overview.oldest.some((entry) => entry.junkAt !== null)).toBe(false);
    expect(overview.oldest.some((entry) => entry.projectId === hidden)).toBe(false);
    expect(overview.oldest.some((entry) => entry.pendingSince === null)).toBe(false);
  });
  it("narrows to the requested projects and refuses one without a grant", async () => {
    const only = await getOverview(reader, [projectId], now);
    expect(only.projects.map((entry) => entry.projectId)).toEqual([projectId]);
    expect(only.oldest.every((entry) => entry.projectId === projectId)).toBe(true);
    await expect(getOverview(reader, [hidden], now)).rejects.toMatchObject({ code: "not_found" });
    expect(await getOverview({ ...reader, grants: [] }, [], now)).toEqual({
      projects: [],
      oldest: [],
    });
  });
});
describe("loading the list in steps", () => {
  it("honours the requested size within the fixed bounds", async () => {
    expect(listStep).toBe(250);
    expect(listCeiling).toBe(2000);
    const all = await listTickets(reader, [projectId, otherProject]);
    expect(all).toHaveLength(17);
    expect(await listTickets(reader, [projectId, otherProject], 4)).toHaveLength(4);
    expect(await listTickets(reader, [projectId, otherProject], 0)).toHaveLength(1);
    expect(await listTickets(reader, [projectId, otherProject], Number.NaN)).toHaveLength(17);
    expect([clampLimit(500), clampLimit(5000), clampLimit(-3), clampLimit(12.9)]).toEqual([
      500,
      listCeiling,
      1,
      12,
    ]);
    expect([clampLimit(Number.NaN), clampLimit(Number.POSITIVE_INFINITY)]).toEqual([
      listStep,
      listStep,
    ]);
  });
});

it("serves inbox views through the ticket API and leaves legacy list behavior intact", async () => {
  const current = new Date();
  const hoursAgoFromNow = (hours: number) => new Date(current.getTime() - hours * 3_600_000);
  const fixtures = [
    {
      id: randomUUID(),
      projectId: viewsProject,
      subject: "View overdue",
      requesterEmail: "views@example.test",
      requesterName: "Views",
      language: "en",
      status: "open" as const,
      pendingSince: hoursAgoFromNow(25),
    },
    {
      id: randomUUID(),
      projectId: viewsProject,
      subject: "View recent",
      requesterEmail: "views@example.test",
      requesterName: "Views",
      language: "en",
      status: "open" as const,
      pendingSince: hoursAgoFromNow(1),
    },
    {
      id: randomUUID(),
      projectId: viewsProject,
      subject: "View waiting reminder",
      requesterEmail: "views@example.test",
      requesterName: "Views",
      language: "en",
      status: "waiting" as const,
      remindAt: hoursAgoFromNow(1),
    },
    {
      id: randomUUID(),
      projectId: viewsProject,
      subject: "View resolved reminder",
      requesterEmail: "views@example.test",
      requesterName: "Views",
      language: "en",
      status: "resolved" as const,
      remindAt: hoursAgoFromNow(1),
    },
    {
      id: randomUUID(),
      projectId: viewsProject,
      subject: "View future reminder",
      requesterEmail: "views@example.test",
      requesterName: "Views",
      language: "en",
      status: "open" as const,
      remindAt: new Date(current.getTime() + 3_600_000),
    },
  ];
  const extraReminders = Array.from({ length: 50 }, () => ({
    id: randomUUID(),
    projectId: viewsProject,
    subject: "View paged reminder",
    requesterEmail: "views@example.test",
    requesterName: "Views",
    language: "en",
    status: "open" as const,
    remindAt: hoursAgoFromNow(2),
  }));
  const allFixtures = [...fixtures, ...extraReminders];
  await db().insert(tickets).values(allFixtures);
  const readView = async (
    view: string,
    cursor?: { first: string; updated: string; id: string; asOf: string } | null,
  ) => {
    const params = new URLSearchParams({ view, project: viewsProject });
    if (cursor) params.set("cursor", JSON.stringify(cursor));
    const response = await handle(
      new Request(`http://localhost:3000/api/v1/tickets/views?${params.toString()}`),
      reader,
    );
    expect(response.status).toBe(200);
    return (await response.json()) as {
      rows: { id: string; status: string; remindAt: string | null }[];
      cursor: { first: string; updated: string; id: string; asOf: string } | null;
    };
  };
  const readTickets = async (query = "") => {
    const suffix = query ? `&${query}` : "";
    const response = await handle(
      new Request(
        `http://localhost:3000/api/v1/tickets?project=${viewsProject}&limit=2000${suffix}`,
      ),
      reader,
    );
    expect(response.status).toBe(200);
    return (await response.json()) as { id: string; status: string; remindAt: string | null }[];
  };

  expect((await readView("overdue")).rows.map(({ id }) => id)).toEqual([fixtures[0]?.id]);
  expect((await readView("waiting")).rows.map(({ id }) => id)).toEqual([fixtures[2]?.id]);
  expect((await readView("resolved")).rows.map(({ id }) => id)).toEqual([fixtures[3]?.id]);
  const remindersFirst = await readView("reminders");
  expect(remindersFirst.rows).toHaveLength(50);
  expect(remindersFirst.cursor).not.toBeNull();
  const remindersNext = await readView("reminders", remindersFirst.cursor);
  expect(remindersNext.rows).toHaveLength(2);
  expect(remindersNext.cursor).toBeNull();
  const reminders = [...remindersFirst.rows, ...remindersNext.rows];
  expect(reminders).toHaveLength(52);
  expect(new Set(reminders.map(({ id }) => id)).size).toBe(52);
  expect(reminders.some(({ id }) => id === fixtures[3]?.id)).toBe(false);
  expect(reminders.map(({ remindAt }) => Date.parse(remindAt ?? "")).sort((a, b) => a - b)).toEqual(
    reminders.map(({ remindAt }) => Date.parse(remindAt ?? "")),
  );
  expect((await readTickets("reminders=scheduled")).map(({ id }) => id).sort()).toEqual(
    reminders.map(({ id }) => id).sort(),
  );
  expect((await readTickets()).map(({ id }) => id)).toHaveLength(allFixtures.length);
  expect((await getOverview(reader, [viewsProject], current)).projects[0]?.remindersDue).toBe(51);
  expect(
    (
      await handle(
        new Request(
          `http://localhost:3000/api/v1/tickets/views?project=${viewsProject}&view=invalid`,
        ),
        reader,
      )
    ).status,
  ).toBe(400);
});

it("lists the newest arrival first when asked to, pages in that order and keeps tickets without a clock last", async () => {
  const stamps = [hoursAgo(9), hoursAgo(5), hoursAgo(1), null, hoursAgo(7)];
  const created = await db()
    .insert(tickets)
    .values(
      stamps.map((pendingSince) => ({
        projectId,
        subject: "Newest first fixture",
        requesterEmail: "newest@example.test",
        requesterName: "Newest",
        language: "en",
        status: pendingSince === null ? ("waiting" as const) : ("open" as const),
        pendingSince,
        updatedAt: hoursAgo(1),
        tags: ["newest-first"],
      })),
    )
    .returning({ id: tickets.id, pendingSince: tickets.pendingSince });
  try {
    const query = {
      view: "inbox" as const,
      sort: "newest" as const,
      projects: [projectId],
      tag: "newest-first",
    };
    const page = await readInbox(reader, query, now);
    const byStamp = (id: string) => created.find((row) => row.id === id)?.pendingSince ?? null;
    expect(page.rows.map(({ id }) => byStamp(id)?.getTime() ?? null)).toEqual([
      hoursAgo(1).getTime(),
      hoursAgo(5).getTime(),
      hoursAgo(7).getTime(),
      hoursAgo(9).getTime(),
      null,
    ]);
    // The order of waiting longest first is unchanged.
    const urgent = await readInbox(reader, { ...query, sort: "urgent" }, now);
    expect(urgent.rows.map(({ id }) => byStamp(id)?.getTime() ?? null)).toEqual([
      hoursAgo(9).getTime(),
      hoursAgo(7).getTime(),
      hoursAgo(5).getTime(),
      hoursAgo(1).getTime(),
      null,
    ]);
  } finally {
    await db()
      .delete(tickets)
      .where(
        inArray(
          tickets.id,
          created.map(({ id }) => id),
        ),
      );
  }
});

it("pages newest first across the boundary without losing, repeating or reordering a row", async () => {
  const created = await db()
    .insert(tickets)
    .values(
      Array.from({ length: 53 }, (_, index) => ({
        projectId,
        subject: "Newest first paging fixture",
        requesterEmail: "newest-paging@example.test",
        requesterName: "Newest paging",
        language: "en",
        status: index === 0 ? ("waiting" as const) : ("open" as const),
        // One ticket has no clock, the others arrived a minute apart, two of them at the same moment.
        pendingSince: index === 0 ? null : hoursAgo(10 - Math.floor(index / 2) / 60),
        updatedAt: hoursAgo(1),
        tags: ["newest-paging"],
      })),
    )
    .returning({ id: tickets.id, pendingSince: tickets.pendingSince });
  try {
    const query = {
      view: "inbox" as const,
      sort: "newest" as const,
      projects: [projectId],
      tag: "newest-paging",
    };
    const first = await readInbox(reader, query, now);
    expect(first.rows).toHaveLength(50);
    const second = await readInbox(reader, { ...query, cursor: first.cursor ?? undefined }, now);
    expect(second.cursor).toBeNull();
    const ids = [...first.rows, ...second.rows].map(({ id }) => id);
    expect(ids).toHaveLength(53);
    expect(new Set(ids).size).toBe(53);
    const stamps = [...first.rows, ...second.rows].map((row) => row.pendingSince);
    const times = stamps.map((stamp) =>
      stamp === null ? Number.NEGATIVE_INFINITY : stamp.getTime(),
    );
    expect(times).toEqual([...times].sort((a, b) => b - a));
    expect(stamps.at(-1)).toBeNull();
  } finally {
    await db()
      .delete(tickets)
      .where(
        inArray(
          tickets.id,
          created.map(({ id }) => id),
        ),
      );
  }
});

it("filters before paging and does not skip rows with the same ordering timestamps", async () => {
  const created = await db()
    .insert(tickets)
    .values(
      Array.from({ length: 2051 }, (_, index) => ({
        projectId: index === 2050 ? otherProject : projectId,
        subject: "Inbox paging fixture",
        requesterEmail: "paging@example.test",
        requesterName: "Paging",
        language: "en",
        status: index === 2050 ? ("waiting" as const) : ("open" as const),
        pendingSince: index === 2050 ? hoursAgo(1) : hoursAgo(3),
        updatedAt: hoursAgo(1),
        tags: ["paging"],
        category: "Paging",
      })),
    )
    .returning({ id: tickets.id, project: tickets.projectId });
  try {
    const query = {
      view: "waiting" as const,
      projects: [otherProject],
      tag: "paging",
      category: "paging",
      text: "fixture",
    };
    const waiting = await readInbox(reader, query, now);
    expect(waiting.rows.map(({ id }) => id)).toEqual(
      created.filter(({ project }) => project === otherProject).map(({ id }) => id),
    );
    expect(waiting.tags).toContainEqual({ tag: "paging", count: 1 });
    const all = { ...query, view: "inbox" as const, projects: [projectId] };
    const first = await readInbox(reader, all, now);
    expect(first.rows).toHaveLength(50);
    expect(first.cursor).not.toBeNull();
    const next = await readInbox(reader, { ...all, cursor: first.cursor ?? undefined }, now);
    expect(next.rows).toHaveLength(50);
    const ordered = created
      .filter(({ project }) => project === projectId)
      .map(({ id }) => id)
      .sort()
      .reverse();
    expect([...first.rows, ...next.rows].map(({ id }) => id)).toEqual(ordered.slice(0, 100));
    expect((await readInbox(reader, { ...all, projects: [hidden] }, now)).rows).toEqual([]);
  } finally {
    await db()
      .delete(tickets)
      .where(
        inArray(
          tickets.id,
          created.map(({ id }) => id),
        ),
      );
  }
});
