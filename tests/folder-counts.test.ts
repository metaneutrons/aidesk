import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { inArray } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { db, sqlClient } from "../src/server/db";
import { ingress, projects, tickets } from "../src/server/db/schema";
import { getFolderCounts } from "../src/server/operations";
import type { Principal } from "../src/domain/permissions";
import { handle } from "../src/server/api/router";

const projectId = randomUUID();
const emptyProject = randomUUID();
const hidden = randomUUID();
const now = new Date();
const reader: Principal = {
  id: `folder-counts-${projectId}`,
  kind: "human",
  active: true,
  owner: false,
  grants: [
    { projectId, actions: ["project.read", "ticket.read"] },
    { projectId: emptyProject, actions: ["project.read", "ticket.read"] },
  ],
};

async function ticket(project: string, values: Partial<typeof tickets.$inferInsert> = {}) {
  await db()
    .insert(tickets)
    .values({
      projectId: project,
      subject: "Folder",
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
      [projectId, emptyProject, hidden].map((id) => ({
        id,
        name: id.slice(0, 6),
        slug: `folder-counts-${id}`,
      })),
    );
  // Inbox: two open, one waiting with a reminder. Resolved: one, with a reminder that no longer counts.
  await ticket(projectId);
  await ticket(projectId);
  await ticket(projectId, { status: "waiting", remindAt: now });
  await ticket(projectId, { status: "resolved", remindAt: now });
  // Junk: one ticket, one held mail. A junk ticket in the recycle bin counts there only.
  await ticket(projectId, { junkAt: now });
  await ticket(projectId, { junkAt: now, trashedAt: now });
  await ticket(projectId, { trashedAt: now });
  await ticket(hidden);
  const run = randomUUID();
  await db()
    .insert(ingress)
    .values([
      {
        projectId,
        externalKey: `k:${run}:junk`,
        rawObjectKey: `raw/${run}/junk`,
        checksum: "a",
        state: "junk",
        receivedAt: now,
      },
      {
        projectId,
        externalKey: `k:${run}:done`,
        rawObjectKey: `raw/${run}/done`,
        checksum: "b",
        state: "processed",
        receivedAt: now,
      },
    ]);
});

afterAll(async () => {
  const ids = [projectId, emptyProject, hidden];
  await db().delete(ingress).where(inArray(ingress.projectId, ids));
  await db().delete(tickets).where(inArray(tickets.projectId, ids));
  await db().delete(projects).where(inArray(projects.id, ids));
  await sqlClient().end();
});

describe("folder counts", () => {
  it("counts each folder with the conditions of its list", async () => {
    const { projects: rows } = await getFolderCounts(reader);
    expect(rows.find((row) => row.projectId === projectId)).toEqual({
      projectId,
      inbox: 3,
      reminders: 1,
      resolved: 1,
      spam: 2,
      trash: 2,
    });
    expect(rows.find((row) => row.projectId === emptyProject)).toEqual({
      projectId: emptyProject,
      inbox: 0,
      reminders: 0,
      resolved: 0,
      spam: 0,
      trash: 0,
    });
    expect(rows.some((row) => row.projectId === hidden)).toBe(false);
  });

  it("narrows to the requested projects", async () => {
    const { projects: rows } = await getFolderCounts(reader, [emptyProject]);
    expect(rows.map((row) => row.projectId)).toEqual([emptyProject]);
  });

  it("refuses a project the reader may not see", async () => {
    await expect(getFolderCounts(reader, [hidden])).rejects.toThrow();
  });

  it("is served at GET /folders/counts", async () => {
    const response = await handle(
      new Request(`http://aidesk.test/api/v1/folders/counts?project=${projectId}`),
      reader,
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { projects: { projectId: string; inbox: number }[] };
    expect(body.projects).toEqual([expect.objectContaining({ projectId, inbox: 3 })]);
  });
});
