import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, inArray } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { db, sqlClient } from "../src/server/db";
import {
  attachments,
  audit,
  ingress,
  jobs,
  messages,
  projectExports,
  projects,
  tickets,
  translations,
} from "../src/server/db/schema";
import { type Action, type Principal } from "../src/domain/permissions";
import { eraseMessage, previewMessageErasure } from "../src/server/message-erasure";
import { deleteObjects, getObject, initializeStorage, putObject } from "../src/server/storage";

const projectId = randomUUID();
const otherProjectId = randomUUID();
const actorId = `message-eraser-${projectId}`;
const allowed = (actions: Action[] = ["ticket.read", "data.erase"]): Principal => ({
  id: actorId,
  kind: "human",
  active: true,
  owner: false,
  grants: [{ projectId, actions }],
});
const canErase = allowed();
const noErase = allowed(["ticket.read"]);
const outsider: Principal = {
  ...canErase,
  grants: [{ projectId: otherProjectId, actions: ["data.erase"] }],
};
const objectKeys = new Set<string>();

async function ticket(subject = "Message erasure") {
  const [row] = await db()
    .insert(tickets)
    .values({
      projectId,
      subject,
      requesterEmail: "kim@example.test",
      requesterName: "Kim",
    })
    .returning();
  if (!row) throw new Error("ticket_not_created");
  return row;
}

async function message(ticketId: string, state = "received", rawObjectKey: string | null = null) {
  const [row] = await db()
    .insert(messages)
    .values({
      ticketId,
      authorType: state === "received" ? "customer" : "human",
      authorName: "Kim",
      markdown: "The source content",
      deliveryState: state,
      rawObjectKey,
    })
    .returning();
  if (!row) throw new Error("message_not_created");
  return row;
}

function expected(preview: Awaited<ReturnType<typeof previewMessageErasure>>) {
  return {
    counts: preview.counts,
    outOfReach: preview.outOfReach,
    pendingReplies: preview.pendingReplies,
  };
}

beforeAll(async () => {
  await migrate(db(), { migrationsFolder: "drizzle" });
  await initializeStorage();
  await db()
    .insert(projects)
    .values([
      { id: projectId, name: "Message erasure", slug: `message-erase-${projectId}` },
      { id: otherProjectId, name: "Other", slug: `message-erase-other-${otherProjectId}` },
    ]);
}, 60_000);

afterAll(async () => {
  const ids = [projectId, otherProjectId];
  await db().delete(jobs).where(inArray(jobs.projectId, ids));
  await db().delete(audit).where(inArray(audit.projectId, ids));
  await db().delete(ingress).where(inArray(ingress.projectId, ids));
  await db().delete(projectExports).where(inArray(projectExports.projectId, ids));
  await db().delete(tickets).where(inArray(tickets.projectId, ids));
  await db().delete(projects).where(inArray(projects.id, ids));
  if (objectKeys.size) await deleteObjects([...objectKeys]);
  await sqlClient().end();
});

describe("message erasure", () => {
  it("requires a human with data.erase in the message's project", async () => {
    const parent = await ticket();
    const source = await message(parent.id);

    await expect(previewMessageErasure(noErase, source.id)).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(previewMessageErasure(outsider, source.id)).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(
      previewMessageErasure({ ...canErase, kind: "agent" }, source.id),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(
      previewMessageErasure({ ...canErase, active: false }, source.id),
    ).rejects.toMatchObject({ code: "forbidden" });
    expect((await db().select().from(messages).where(eq(messages.id, source.id))).length).toBe(1);
  });

  it("erases the source, its derivatives and queued work while retaining shared files and other replies", async () => {
    const parent = await ticket("Attachments and queue");
    const originalKey = `originals/${projectId}/${randomUUID()}`;
    const sharedKey = `attachments/${projectId}/${randomUUID()}`;
    objectKeys.add(originalKey);
    objectKeys.add(sharedKey);
    await putObject(originalKey, Buffer.from("raw mail"), "message/rfc822");
    await putObject(sharedKey, Buffer.from("shared file"), "application/octet-stream");

    const source = await message(parent.id, "received", originalKey);
    const other = await message(parent.id, "received");
    const [file] = await db()
      .insert(attachments)
      .values({
        messageId: source.id,
        projectId,
        position: 0,
        filename: "shared.txt",
        contentType: "text/plain",
        size: 11,
        checksum: randomUUID(),
        objectKey: sharedKey,
      })
      .returning();
    const [sharedFile] = await db()
      .insert(attachments)
      .values({
        messageId: other.id,
        projectId,
        position: 0,
        filename: "same.txt",
        contentType: "text/plain",
        size: 11,
        checksum: file?.checksum ?? randomUUID(),
        objectKey: sharedKey,
      })
      .returning();
    const [translation] = await db()
      .insert(translations)
      .values({
        messageId: source.id,
        sourceRevision: 1,
        language: "de",
        status: "ready",
        markdown: "Der Quelltext",
      })
      .returning();
    const [mail] = await db()
      .insert(jobs)
      .values({
        projectId,
        type: "mail.send",
        dedupKey: `message-erase-mail:${randomUUID()}`,
        payload: { ticketId: parent.id, messageId: source.id, expectedRevision: parent.revision },
      })
      .returning();
    const [extract] = await db()
      .insert(jobs)
      .values({
        projectId,
        type: "attachment.extract",
        dedupKey: `message-erase-extract:${randomUUID()}`,
        payload: { attachmentId: file?.id },
      })
      .returning();
    const [translate] = await db()
      .insert(jobs)
      .values({
        projectId,
        type: "translation.run",
        dedupKey: `message-erase-translation:${randomUUID()}`,
        payload: { translationId: translation?.id },
      })
      .returning();
    const [webhook] = await db()
      .insert(jobs)
      .values({
        projectId,
        type: "webhook.deliver",
        status: "succeeded",
        dedupKey: `message-erase-webhook:${randomUUID()}`,
        payload: {
          event: { type: "message.received", data: { ticketId: parent.id, messageId: source.id } },
        },
      })
      .returning();
    const [otherReply] = await db()
      .insert(jobs)
      .values({
        projectId,
        type: "mail.send",
        dedupKey: `message-erase-other-reply:${randomUUID()}`,
        payload: { ticketId: parent.id, messageId: other.id, expectedRevision: parent.revision },
      })
      .returning();
    const [incoming] = await db()
      .insert(ingress)
      .values({
        projectId,
        externalKey: `message-erase-ingress:${randomUUID()}`,
        rawObjectKey: originalKey,
        checksum: randomUUID(),
        state: "processed",
        ticketId: parent.id,
        parsed: { messageId: "<source@example.test>" },
      })
      .returning();
    await db()
      .insert(projectExports)
      .values({
        projectId,
        projectName: "Message erasure",
        digest: randomUUID(),
        bytes: 1,
        counts: {},
        objectKey: `exports/${projectId}/${randomUUID()}.zip`,
        createdBy: actorId,
      });
    await db()
      .insert(audit)
      .values([
        {
          projectId,
          actorId,
          action: "file.read",
          targetId: file?.id ?? null,
          detail: { messageId: source.id, kind: "attachment" },
        },
        {
          projectId,
          actorId,
          action: "message.correct",
          targetId: source.id,
          detail: { revision: 2 },
        },
      ]);

    const preview = await previewMessageErasure(canErase, source.id);
    expect(preview).toMatchObject({
      ticket: { id: parent.id, subject: "Attachments and queue" },
      message: { id: source.id, internal: false, deliveryState: "received" },
      counts: { attachments: 1, originals: 1, translations: 1, ingress: 1, jobs: 4 },
      outOfReach: { mail: "not_sent", webhooks: 1, projectExports: 1 },
      pendingReplies: 1,
    });
    const result = await eraseMessage(canErase, source.id, { expected: expected(preview) });
    expect(result).toMatchObject({
      counts: preview.counts,
      outOfReach: preview.outOfReach,
      pendingReplies: 1,
      objects: { removed: 1, shared: 1, failed: 0 },
    });
    expect(await db().select().from(messages).where(eq(messages.id, source.id))).toEqual([]);
    expect(
      await db()
        .select()
        .from(attachments)
        .where(eq(attachments.id, file?.id ?? "")),
    ).toEqual([]);
    expect(
      await db()
        .select()
        .from(attachments)
        .where(eq(attachments.id, sharedFile?.id ?? "")),
    ).toHaveLength(1);
    expect(
      await db().select().from(translations).where(eq(translations.messageId, source.id)),
    ).toEqual([]);
    expect(
      await db()
        .select()
        .from(ingress)
        .where(eq(ingress.id, incoming?.id ?? "")),
    ).toEqual([]);
    const remainingJobs = await db().select().from(jobs).where(eq(jobs.projectId, projectId));
    for (const removed of [mail, extract, translate, webhook])
      expect(remainingJobs.some((job) => job.id === removed?.id)).toBe(false);
    expect(remainingJobs.some((job) => job.id === otherReply?.id)).toBe(true);
    await expect(getObject(originalKey)).rejects.toBeTruthy();
    expect(await getObject(sharedKey)).toEqual(Buffer.from("shared file"));
    const [updatedTicket] = await db()
      .select({ revision: tickets.revision })
      .from(tickets)
      .where(eq(tickets.id, parent.id));
    expect(updatedTicket?.revision).toBe(parent.revision + 1);
    const entries = await db().select().from(audit).where(eq(audit.projectId, projectId));
    expect(entries.find((entry) => entry.action === "file.read")?.detail).toEqual({});
    expect(entries.find((entry) => entry.action === "message.correct")?.detail).toEqual({});
    expect(entries.find((entry) => entry.action === "message.erase")).toMatchObject({
      actorId,
      targetId: source.id,
      detail: { counts: preview.counts },
    });
  });

  it("requires a fresh preview for changed counts and refuses a running outbound job", async () => {
    const parent = await ticket("Stale and running");
    const source = await message(parent.id, "queued");
    const [mail] = await db()
      .insert(jobs)
      .values({
        projectId,
        type: "mail.send",
        dedupKey: `message-erase-running:${randomUUID()}`,
        payload: { ticketId: parent.id, messageId: source.id, expectedRevision: parent.revision },
      })
      .returning();
    const preview = await previewMessageErasure(canErase, source.id);
    await db().insert(attachments).values({
      messageId: source.id,
      projectId,
      position: 0,
      filename: "added-later.txt",
      contentType: "text/plain",
      size: 1,
      checksum: randomUUID(),
    });
    await expect(
      eraseMessage(canErase, source.id, { expected: expected(preview) }),
    ).rejects.toMatchObject({ code: "stale_version", status: 409 });
    expect(await db().select().from(messages).where(eq(messages.id, source.id))).toHaveLength(1);

    await db()
      .update(jobs)
      .set({ status: "running", payload: { ticketId: parent.id, messageId: source.id } })
      .where(eq(jobs.id, mail?.id ?? ""));
    const fresh = await previewMessageErasure(canErase, source.id);
    await expect(
      eraseMessage(canErase, source.id, { expected: expected(fresh) }),
    ).rejects.toMatchObject({ code: "conflict", status: 409 });
    expect(await db().select().from(messages).where(eq(messages.id, source.id))).toHaveLength(1);
  });

  it("reports sent mail as out of reach and permits erasing its local copy", async () => {
    const parent = await ticket("Already sent");
    const source = await message(parent.id, "sent");
    const preview = await previewMessageErasure(canErase, source.id);
    expect(preview.outOfReach.mail).toBe("sent");
    await expect(
      eraseMessage(canErase, source.id, { expected: expected(preview) }),
    ).resolves.toMatchObject({ outOfReach: { mail: "sent" } });
  });
});
