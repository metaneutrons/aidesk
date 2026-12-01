import { createHash, randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Principal } from "../src/domain/permissions";
import { db, sqlClient } from "../src/server/db";
import {
  audit,
  erasureJournal,
  messages,
  participants,
  projects,
  tickets,
} from "../src/server/db/schema";
import {
  eraseRequester,
  eraseTicket,
  previewRequesterErasure,
  previewTicketErasure,
} from "../src/server/erasure";
import {
  exportErasureJournal,
  journalErasure,
  journalPrefix,
  readErasureJournal,
} from "../src/server/erasure-journal";
import { reapplyErasures } from "../src/server/erasure-reapply";
import { eraseMessage, previewMessageErasure } from "../src/server/message-erasure";
import { sweepObjects } from "../src/server/object-sweep";
import { deleteObjects, listObjects } from "../src/server/storage";

const projectId: string = randomUUID();
const goneProjectId: string = randomUUID();
const actorId = randomUUID();
const person: Principal = {
  id: actorId,
  kind: "human",
  active: true,
  owner: false,
  grants: [{ projectId, actions: ["project.read", "ticket.read", "data.erase"] }],
};
const started = new Date(Date.now() - 1000);
const ticketRow = (email: string, subject: string) => ({
  id: randomUUID(),
  projectId,
  subject,
  requesterEmail: email,
  requesterName: "Customer",
});
const restore = (rows: (typeof tickets.$inferInsert)[]) => db().insert(tickets).values(rows);
const exists = async (id: string) =>
  (await db().select({ id: tickets.id }).from(tickets).where(eq(tickets.id, id))).length === 1;
const own = () =>
  readErasureJournal(started).then((entries) =>
    entries.filter((entry) => [projectId, goneProjectId].includes(entry.projectId)),
  );

beforeAll(async () => {
  await db()
    .insert(projects)
    .values([
      { id: projectId, slug: `journal-${projectId}`, name: "Journal" },
      { id: goneProjectId, slug: `journal-${goneProjectId}`, name: "Gone" },
    ]);
});

afterAll(async () => {
  const keys: string[] = [];
  for await (const object of listObjects(journalPrefix)) keys.push(object.key);
  const mine = (await own()).map((entry) => entry.id);
  await deleteObjects(keys.filter((key) => mine.some((id) => key.endsWith(`${id}.json`))));
  await db()
    .delete(erasureJournal)
    .where(inArray(erasureJournal.projectId, [projectId, goneProjectId]));
  await db()
    .delete(audit)
    .where(inArray(audit.projectId, [projectId, goneProjectId]));
  await db().delete(audit).where(eq(audit.targetId, goneProjectId));
  for (const id of [projectId, goneProjectId]) {
    const rows = await db()
      .select({ id: tickets.id })
      .from(tickets)
      .where(eq(tickets.projectId, id));
    if (rows.length)
      await db()
        .delete(tickets)
        .where(
          inArray(
            tickets.id,
            rows.map((row) => row.id),
          ),
        );
    await db().delete(projects).where(eq(projects.id, id));
  }
  await sqlClient().end();
});

describe("the erasure journal", () => {
  it("writes what a person erased to the storage, without content, and erases it again after a restore", async () => {
    const first = ticketRow("kim@example.test", "First");
    const second = ticketRow("kim@example.test", "Second");
    const other = ticketRow("lee@example.test", "Other");
    await restore([first, second, other]);
    await db().insert(participants).values({ ticketId: other.id, email: "kim@example.test" });
    const preview = await previewRequesterErasure(person, projectId, { email: "kim@example.test" });
    await eraseRequester(person, projectId, {
      email: "kim@example.test",
      expected: preview.counts,
    });
    const single = ticketRow("max@example.test", "Single");
    await restore([single]);
    const ticketPreview = await previewTicketErasure(person, single.id);
    await eraseTicket(person, single.id, { expected: ticketPreview.counts });

    const rows = await db()
      .select()
      .from(erasureJournal)
      .where(eq(erasureJournal.projectId, projectId));
    expect(rows.map((row) => row.exportedAt)).not.toContain(null);
    const entries = await own();
    const digest = createHash("sha256").update("kim@example.test").digest("hex");
    expect(entries).toEqual([
      expect.objectContaining({ kind: "requester", requester: digest }),
      expect.objectContaining({ kind: "tickets", ticketIds: [single.id] }),
    ]);
    expect([...(entries[0]?.ticketIds ?? [])].sort()).toEqual([first.id, second.id].sort());
    expect(JSON.stringify(entries)).not.toContain("kim@example.test");
    expect(JSON.stringify(entries)).not.toContain("First");

    // A restore brings the rows back; the journal takes them out again, once.
    await restore([first, second, single]);
    await db().insert(participants).values({ ticketId: other.id, email: "Kim@Example.test" });
    expect(await reapplyErasures({ since: started, projectIds: [projectId] })).toMatchObject({
      tickets: 3,
      failed: [],
    });
    for (const id of [first.id, second.id, single.id]) expect(await exists(id)).toBe(false);
    expect(await exists(other.id)).toBe(true);
    expect(
      await db().select().from(participants).where(eq(participants.ticketId, other.id)),
    ).toEqual([]);
    expect(await reapplyErasures({ since: started, projectIds: [projectId] })).toMatchObject({
      tickets: 0,
    });
    const [reapplied] = await db()
      .select()
      .from(audit)
      .where(eq(audit.action, "erasure.reapply"))
      .then((list) => list.filter((entry) => entry.projectId === projectId));
    expect(reapplied).toMatchObject({ actorId: "system" });
  });

  it("erases a single message again and leaves its ticket", async () => {
    const ticket = ticketRow("ann@example.test", "Kept");
    await restore([ticket]);
    const [kept, erased] = await db()
      .insert(messages)
      .values([
        { ticketId: ticket.id, authorType: "customer", authorName: "Ann", markdown: "Hello" },
        {
          ticketId: ticket.id,
          authorType: "operator",
          authorName: "Op",
          markdown: "Note",
          internal: true,
        },
      ])
      .returning();
    const preview = await previewMessageErasure(person, erased!.id);
    await eraseMessage(person, erased!.id, {
      expected: {
        counts: preview.counts,
        outOfReach: preview.outOfReach,
        pendingReplies: preview.pendingReplies,
      },
    });
    expect((await own()).at(-1)).toMatchObject({
      kind: "message",
      messageId: erased!.id,
      ticketIds: [ticket.id],
    });
    await db()
      .insert(messages)
      .values({ ...erased!, id: erased!.id });
    expect(await reapplyErasures({ since: started, projectIds: [projectId] })).toMatchObject({
      messages: 1,
    });
    const left = await db()
      .select({ id: messages.id })
      .from(messages)
      .where(eq(messages.ticketId, ticket.id));
    expect(left.map((row) => row.id)).toEqual([kept!.id]);
  });

  it("deletes a deleted project again", async () => {
    await db()
      .insert(tickets)
      .values({ ...ticketRow("x@example.test", "Gone"), projectId: goneProjectId });
    await db().transaction((tx) => journalErasure(tx, goneProjectId, "project", {}));
    await exportErasureJournal();
    expect(await reapplyErasures({ since: started, projectIds: [goneProjectId] })).toMatchObject({
      projects: 1,
    });
    expect(await db().select().from(projects).where(eq(projects.id, goneProjectId))).toEqual([]);
  });

  it("is kept by the sweep of the storage, which no row names it in", async () => {
    const sweep = await sweepObjects({ prefix: journalPrefix, remove: true, graceMs: 0 });
    expect(sweep.deleted).toBe(0);
    expect(sweep.unreferenced).toEqual([]);
    expect((await own()).length).toBeGreaterThanOrEqual(4);
  });
});
