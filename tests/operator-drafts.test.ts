import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Principal } from "../src/domain/permissions";
import { dispatch, handle } from "../src/server/api/router";
import { db, sqlClient } from "../src/server/db";
import { audit, projects, tickets, user } from "../src/server/db/schema";
import { resetEnv } from "../src/server/env";
import { getOperatorSettings, putOperatorSettings } from "../src/server/operator-project-settings";

const projectId = randomUUID();
const ticketId = randomUUID();
const human: Principal = {
  id: randomUUID(),
  kind: "human",
  active: true,
  owner: false,
  grants: [
    {
      projectId,
      actions: [
        "project.read",
        "ticket.read",
        "ticket.reply",
        "ticket.note",
        "config.read",
        "config.write",
        "config.approve",
      ],
    },
  ],
};
const other = { ...human, id: randomUUID() };
const draftId = randomUUID();

function call(actor: Principal, method: "GET" | "PUT" | "DELETE", path: string, body?: unknown) {
  return handle(
    new Request(`http://localhost:3000/api/v1${path}`, {
      method,
      headers: { origin: "http://localhost:3000" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    actor,
  );
}

beforeAll(async () => {
  await db()
    .insert(user)
    .values(
      [human, other].map(({ id }) => ({
        id,
        email: `${id}@example.test`,
        name: "Operator",
      })),
    );
  await db()
    .insert(projects)
    .values({ id: projectId, slug: `project-${projectId}`, name: "Example" });
  await db().insert(tickets).values({
    id: ticketId,
    projectId,
    subject: "Test ticket",
    requesterName: "Customer",
    requesterEmail: "customer@example.test",
  });
});

afterAll(async () => {
  await db().delete(audit).where(eq(audit.projectId, projectId));
  await db().delete(tickets).where(eq(tickets.projectId, projectId));
  await db().delete(projects).where(eq(projects.id, projectId));
  for (const { id } of [human, other]) await db().delete(user).where(eq(user.id, id));
  await sqlClient().end();
});

describe("operator workspace drafts", () => {
  it("preserves a winning concurrent edit and recovers changes, revocation and deletion", async () => {
    const body = {
      kind: "firstEmail",
      projectId,
      subject: "Hello",
      recipientEmail: "",
      recipientName: "",
      contentMarkdown: "First email",
      snoozedUntil: null,
      expectedVersion: null,
    };
    const path = `/me/drafts/${draftId}`;
    const saved = await call(human, "PUT", path, body);
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({ id: draftId, version: 1, ticketId: null });
    expect(await (await call(human, "PUT", path, body)).json()).toMatchObject({ version: 1 });
    expect((await call(other, "PUT", path, body)).status).toBe(404);

    const endpoint = "/me/drafts/changes";
    const first = (await (await call(human, "GET", endpoint)).json()) as { cursor: string };
    expect(first).toMatchObject({ reset: true, activeIds: [draftId], changes: [{ version: 1 }] });
    const write = (contentMarkdown: string) =>
      call(human, "PUT", path, {
        ...body,
        contentMarkdown,
        expectedVersion: 1,
      });
    const competing = await Promise.all([write("Left edit"), write("Right edit")]);
    expect(competing.map(({ status }) => status).sort()).toEqual([200, 409]);
    const winner = await competing.find(({ status }) => status === 200)!.json();
    expect(await competing.find(({ status }) => status === 409)!.json()).toMatchObject({
      error: "stale_version",
      draft: winner,
    });

    const next = (await (
      await call(human, "GET", `${endpoint}?cursor=${first.cursor}`)
    ).json()) as { cursor: string };
    expect(next).toMatchObject({ reset: false, changes: [winner] });
    const denied = await (
      await call({ ...human, grants: [] }, "GET", `${endpoint}?cursor=${next.cursor}`)
    ).json();
    expect(denied).toMatchObject({ reset: true, activeIds: [], changes: [] });
    const discarded = await call(human, "DELETE", path, { expectedVersion: 2 });
    expect(discarded.status).toBe(200);
    expect(
      await (await call(human, "GET", `${endpoint}?cursor=${next.cursor}`)).json(),
    ).toMatchObject({
      activeIds: [],
      changes: [{ id: draftId, version: 3, contentMarkdown: "", discardedAt: expect.any(String) }],
    });
    expect((await call(human, "PUT", path, body)).status).toBe(409);
  });

  it("keeps the edit clock when snoozing a ticket draft", async () => {
    const id = randomUUID();
    const body = {
      kind: "reply",
      projectId,
      ticketId,
      baseTicketRevision: 1,
      contentMarkdown: "Ticket draft",
      snoozedUntil: null,
      expectedVersion: null,
    };
    const path = `/me/drafts/${id}`;
    const saved = await (await call(human, "PUT", path, body)).json();
    const snoozed = await (
      await call(human, "PUT", path, {
        ...body,
        snoozedUntil: "2030-02-01T10:00:00Z",
        expectedVersion: 1,
      })
    ).json();
    expect(snoozed).toMatchObject({
      ticketId,
      baseTicketRevision: 1,
      version: 2,
      lastHumanEditAt: saved.lastHumanEditAt,
      snoozedUntil: "2030-02-01T10:00:00.000Z",
    });
    expect((await call({ ...human, grants: [] }, "PUT", path, body)).status).toBe(403);
  });

  it("hides ticket drafts during trash retention and syncs them again on restore", async () => {
    const { moveTicketToTrash, restoreTrashedTicket } = await import("../src/server/trash");
    const eraser: Principal = {
      ...human,
      grants: [{ projectId, actions: ["ticket.read", "data.erase"] }],
    };
    const ticketId = randomUUID();
    await db().insert(tickets).values({
      id: ticketId,
      projectId,
      subject: "Trash draft fixture",
      requesterName: "Customer",
      requesterEmail: "customer@example.test",
    });
    const id = randomUUID();
    const path = `/me/drafts/${id}`;
    const body = {
      kind: "reply",
      ticketId,
      projectId,
      baseTicketRevision: 1,
      contentMarkdown: "Keep on restore",
      snoozedUntil: null,
      expectedVersion: null,
    };
    expect((await call(human, "PUT", path, body)).status).toBe(200);
    const feed = "/me/drafts/changes";
    const version = async (after?: string) =>
      (await (await call(human, "GET", after ? `${feed}?cursor=${after}` : feed)).json()) as {
        cursor: string;
        activeIds: string[];
        changes: { id: string }[];
      };
    const initial = await version();
    expect(initial.activeIds).toContain(id);
    await moveTicketToTrash(eraser, ticketId);
    const hidden = await version(initial.cursor);
    expect(hidden.activeIds).not.toContain(id);
    expect(hidden.changes.map((row) => row.id)).not.toContain(id);
    expect((await call(human, "PUT", path, { ...body, expectedVersion: 1 })).status).toBe(404);
    await restoreTrashedTicket(eraser, ticketId);
    const restored = await version(hidden.cursor);
    expect(restored.activeIds).toContain(id);
    expect(restored.changes).toContainEqual(
      expect.objectContaining({ id, version: 1, contentMarkdown: "Keep on restore" }),
    );
  });
  it("rejects a mismatched target, archived project and inaccessible drafts without changing content", async () => {
    const otherProject = randomUUID();
    await db()
      .insert(projects)
      .values({ id: otherProject, slug: `other-${otherProject}`, name: "Other" });
    const actor = {
      ...human,
      grants: [
        ...human.grants,
        { projectId: otherProject, actions: ["ticket.read", "ticket.reply"] as const },
      ],
    };
    const path = `/me/drafts/${randomUUID()}`;
    const initial = {
      kind: "reply",
      projectId,
      ticketId,
      baseTicketRevision: 1,
      contentMarkdown: "Initial draft",
      snoozedUntil: null,
      expectedVersion: null,
    };
    try {
      expect((await call(actor, "PUT", path, { ...initial, projectId: otherProject })).status).toBe(
        404,
      );
      expect((await call(actor, "PUT", path, { ...initial, baseTicketRevision: 2 })).status).toBe(
        400,
      );
      expect((await call(actor, "PUT", path, { ...initial, expectedVersion: 1 })).status).toBe(404);
      const saved = await (await call(actor, "PUT", path, initial)).json();
      expect(saved).toMatchObject({ version: 1 });
      const edit = { ...initial, expectedVersion: 1 };
      expect(await (await call(actor, "PUT", path, edit)).json()).toEqual(saved);
      expect((await call(actor, "PUT", path, { ...edit, kind: "note" })).status).toBe(409);
      const updated = await (
        await call(actor, "PUT", path, { ...edit, contentMarkdown: "New text" })
      ).json();
      expect(
        await (await call(actor, "PUT", path, { ...edit, contentMarkdown: "New text" })).json(),
      ).toEqual(updated);
      expect((await call(other, "DELETE", path, { expectedVersion: 2 })).status).toBe(404);
      expect((await call(actor, "DELETE", path, { expectedVersion: 1 })).status).toBe(409);
      expect((await call({ ...actor, active: false }, "GET", "/me/drafts")).status).toBe(403);
      await db().update(projects).set({ archivedAt: new Date() }).where(eq(projects.id, projectId));
      expect((await call(actor, "PUT", path, { ...edit, expectedVersion: 2 })).status).toBe(409);
      const discarded = await (await call(actor, "DELETE", path, { expectedVersion: 2 })).json();
      expect(await (await call(actor, "DELETE", path, { expectedVersion: 2 })).json()).toEqual(
        discarded,
      );
    } finally {
      await db().update(projects).set({ archivedAt: null }).where(eq(projects.id, projectId));
      await db().delete(projects).where(eq(projects.id, otherProject));
    }
  });

  it("advertises a reversible capability while retaining legacy browser and device API access", async () => {
    const discovery = () =>
      dispatch(new Request("http://localhost:3000/api/v1/client-capabilities"));
    vi.stubEnv("APP_URL", "https://desk.example.test");
    vi.stubEnv("OPERATOR_WORKSPACE_ENABLED", "true");
    vi.stubEnv("ANDROID_PUSH_ENABLED", "false");
    vi.stubEnv("PUSH_RELAY_URL", "");
    vi.stubEnv("PUSH_RELAY_KEY", "");
    try {
      resetEnv();
      expect(await (await discovery()).json()).toMatchObject({
        clientProtocol: { min: 1, max: 1 },
        features: {
          drafts: true,
          queue: true,
          pairing: true,
          inboxViews: true,
          androidPush: false,
        },
      });
      vi.stubEnv("ANDROID_PUSH_ENABLED", "true");
      vi.stubEnv("PUSH_RELAY_URL", "https://push.example.test");
      vi.stubEnv("PUSH_RELAY_KEY", "pr_test-key");
      resetEnv();
      expect(await (await discovery()).json()).toMatchObject({ features: { androidPush: true } });

      const native = { ...human, deviceId: randomUUID() };
      expect((await call(native, "GET", `/projects/${projectId}/operator-settings`)).status).toBe(
        403,
      );
      expect((await call(native, "GET", "/projects")).status).toBe(200);
      vi.stubEnv("OPERATOR_WORKSPACE_ENABLED", "false");
      resetEnv();
      expect(await (await discovery()).json()).toMatchObject({
        features: {
          drafts: false,
          pairing: false,
          inboxViews: true,
          webPush: false,
          apns: false,
          androidPush: false,
        },
      });
      expect((await call(human, "GET", "/me/drafts")).status).toBe(404);
      expect((await call(human, "GET", "/projects")).status).toBe(200);
    } finally {
      vi.unstubAllEnvs();
      resetEnv();
    }
  });

  it("keeps the draft threshold independent of SLA and rejects stale settings writes", async () => {
    const baseline = await getOperatorSettings(human, projectId);
    expect(baseline).toMatchObject({ draftThresholdHours: 24, autoPrepareInbound: false });
    const { version: expectedVersion, ...config } = baseline;
    const input = {
      ...config,
      expectedVersion,
      shortLabel: "lexICT",
      color: "#006699",
      attachmentLimitMiB: 1,
      draftThresholdHours: 18,
    };
    await expect(putOperatorSettings(human, projectId, input)).resolves.toMatchObject({
      shortLabel: "lexICT",
      color: "#006699",
      attachmentLimitMiB: 1,
      draftThresholdHours: 18,
      version: expectedVersion + 1,
    });
    await expect(putOperatorSettings(human, projectId, input)).rejects.toMatchObject({
      code: "stale_version",
    });
    await expect(
      putOperatorSettings({ ...human, deviceId: randomUUID() }, projectId, input),
    ).rejects.toMatchObject({ code: "forbidden" });
  });
});

it("versions file-only edits and rejects implicit removal by older clients", async () => {
  const path = "/me/drafts/" + randomUUID();
  const body = {
    kind: "reply",
    projectId,
    ticketId,
    baseTicketRevision: 1,
    contentMarkdown: "",
    snoozedUntil: null,
    expectedVersion: null,
  };
  const previous = await getOperatorSettings(human, projectId);
  const { version, ...config } = previous;
  await putOperatorSettings(human, projectId, {
    ...config,
    expectedVersion: version,
    attachmentLimitMiB: 1,
  });
  const attachments = [{ filename: "order.txt", contentType: "text/plain", base64: "YWJj" }];
  const save = async (input: unknown) => call(human, "PUT", path, input);
  expect(
    (
      await save({
        ...body,
        attachments: [
          { ...attachments[0], base64: Buffer.alloc(1024 * 1024 + 1).toString("base64") },
        ],
      })
    ).status,
  ).toBe(422);
  expect(await (await save({ ...body, attachments })).json()).toMatchObject({
    attachments,
    version: 1,
  });
  expect(await (await save({ ...body, attachments })).json()).toMatchObject({
    attachments,
    version: 1,
  });
  expect((await save({ ...body, expectedVersion: 1 })).status).toBe(409);
  expect(await (await save({ ...body, expectedVersion: 1, attachments: [] })).json()).toMatchObject(
    { attachments: [], version: 2 },
  );
  await call(human, "DELETE", path, { expectedVersion: 2 });
});
