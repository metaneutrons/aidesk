import { getBrandedPortalPage } from "../src/server/branding";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, inArray } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { db, sqlClient } from "../src/server/db";
import {
  attachments,
  audit,
  messages,
  participants,
  projects,
  portalBranding,
  tickets,
  translations,
  workspaceSettings,
} from "../src/server/db/schema";
import {
  getPortalTicket,
  issuePortalGrant,
  portalLinkForMail,
  portalReply,
  resolvePortalGrant,
  revokePortalGrant,
} from "../src/server/portal";
import { POST as portalRoute } from "../src/app/api/portal/reply/route";
import { getAttachment, getTicket } from "../src/server/operations";
import { initializeStorage } from "../src/server/storage";
import { env } from "../src/server/env";
import { setLimits, useLimitsKey } from "../src/server/limits";
import type { Principal } from "../src/domain/permissions";
const projectId = randomUUID();
const otherProject = randomUUID();
const staff: Principal = {
  id: `staff-${projectId}`,
  kind: "human",
  active: true,
  owner: false,
  grants: [{ projectId, actions: ["project.read", "ticket.read", "ticket.reply"] }],
};
const reader: Principal = {
  ...staff,
  id: `reader-${projectId}`,
  grants: [{ projectId, actions: ["project.read", "ticket.read"] }],
};
const outsider: Principal = {
  ...staff,
  id: `outsider-${projectId}`,
  grants: [{ projectId: otherProject, actions: ["ticket.read", "ticket.reply"] }],
};
async function ticket(project = projectId, email = "alex@example.test") {
  const [created] = await db()
    .insert(tickets)
    .values({
      projectId: project,
      subject: "Portal",
      requesterEmail: email,
      requesterName: "Alex",
      language: "en",
    })
    .returning();
  if (!created) throw new Error("ticket");
  // Rows of one insert share the transaction time, so the order is set explicitly.
  let tick = Date.now() - 60_000;
  const base = {
    ticketId: created.id,
    language: "en",
    get createdAt() {
      tick += 1000;
      return new Date(tick);
    },
  };
  await db()
    .insert(messages)
    .values([
      {
        ...base,
        authorType: "customer",
        authorName: "Alex",
        authorEmail: email,
        markdown: "Question",
        deliveryState: "received",
      },
      {
        ...base,
        authorType: "human",
        authorName: "Sam Private",
        markdown: "Public answer",
        deliveryState: "sent",
      },
      {
        ...base,
        authorType: "human",
        authorName: "Sam Private",
        markdown: "Internal note",
        internal: true,
        deliveryState: "internal",
      },
      {
        ...base,
        authorType: "human",
        authorName: "Sam Private",
        markdown: "Internal note marked sent",
        internal: true,
        deliveryState: "sent",
      },
      {
        ...base,
        authorType: "human",
        authorName: "Sam Private",
        markdown: "Queued answer",
        deliveryState: "queued",
      },
      {
        ...base,
        authorType: "human",
        authorName: "Sam Private",
        markdown: "Answer in review",
        deliveryState: "review",
        source: { deliveryError: "bounced" },
      },
    ]);
  return created.id;
}
beforeAll(async () => {
  await migrate(db(), { migrationsFolder: "drizzle" });
  await db()
    .insert(projects)
    .values([
      { id: projectId, name: "Support Team", slug: `portal-${projectId}` },
      { id: otherProject, name: "Other", slug: `portal-${otherProject}` },
    ]);
});
afterAll(async () => {
  const ids = [projectId, otherProject];
  await db().delete(tickets).where(inArray(tickets.projectId, ids));
  await db().delete(audit).where(inArray(audit.projectId, ids));
  await db().delete(projects).where(inArray(projects.id, ids));
  await sqlClient().end();
});
describe("translations on the customer page", () => {
  it("shows a ready translation into the language of the page, for a message that has not changed, and nothing else", async () => {
    const id = await ticket();
    const { token } = await issuePortalGrant(staff, id);
    const [answer] = await db()
      .select()
      .from(messages)
      .where(and(eq(messages.ticketId, id), eq(messages.markdown, "Public answer")));
    const record = (values: Partial<typeof translations.$inferInsert>) =>
      db()
        .insert(translations)
        .values({
          messageId: answer?.id ?? "",
          sourceRevision: 1,
          language: "de",
          markdown: "Öffentliche **Antwort**",
          status: "ready",
          ...values,
        })
        .returning({ id: translations.id });
    // No translation: nothing is shown, whatever the language of the page.
    expect(
      (await getPortalTicket(token, "de")).messages.map((message) => message.translation),
    ).toEqual([null, null]);
    const [made] = await record({});
    expect(
      (await getPortalTicket(token, "de")).messages.map((message) => message.translation),
    ).toEqual([null, "<p>Öffentliche <strong>Antwort</strong></p>\n"]);
    await db().insert(portalBranding).values({ projectId, language: "de", updatedBy: staff.id });
    try {
      const page = await getBrandedPortalPage(token, "en", null);
      expect(page.locale).toBe("de");
      expect(page.view.messages[1]?.translation).toContain("Antwort");
    } finally {
      await db().delete(portalBranding).where(eq(portalBranding.projectId, projectId));
    }
    // Only in the language of the page, with a region and the case of the header allowed.
    expect((await getPortalTicket(token, "en")).messages[1]?.translation).toBeNull();
    expect((await getPortalTicket(token, "DE-at")).messages[1]?.translation).toContain("Antwort");
    expect((await getPortalTicket(token)).messages[1]?.translation).toBeNull();
    // Not while it waits, after it failed or went stale, nor when the message changed since.
    for (const status of ["queued", "failed", "stale"])
      await db()
        .update(translations)
        .set({ status })
        .where(eq(translations.id, made?.id ?? ""));
    expect((await getPortalTicket(token, "de")).messages[1]?.translation).toBeNull();
    await db()
      .update(translations)
      .set({ status: "ready" })
      .where(eq(translations.id, made?.id ?? ""));
    await db()
      .update(messages)
      .set({ revision: 2 })
      .where(eq(messages.id, answer?.id ?? ""));
    expect((await getPortalTicket(token, "de")).messages[1]?.translation).toBeNull();
    // A private note is not in the conversation, and neither is its translation.
    const [note] = await db()
      .select()
      .from(messages)
      .where(and(eq(messages.ticketId, id), eq(messages.markdown, "Internal note")));
    await db()
      .insert(translations)
      .values({
        messageId: note?.id ?? "",
        sourceRevision: 1,
        language: "de",
        markdown: "Interne Notiz",
        status: "ready",
      });
    expect(JSON.stringify(await getPortalTicket(token, "de"))).not.toContain("Interne Notiz");
  });
});
describe("portal grants", () => {
  it("lets the holder of a token read the public conversation of one ticket", async () => {
    const id = await ticket();
    const { token, expiresAt } = await issuePortalGrant(staff, id);
    expect(expiresAt.getTime() - Date.now()).toBeGreaterThan(29 * 86_400_000);
    // No link is stored: it is derived from the participant and the epoch.
    const [stored] = await db().select().from(participants).where(eq(participants.ticketId, id));
    expect(stored).toMatchObject({ email: "alex@example.test", verified: true, portalEpoch: 0 });
    expect(JSON.stringify(stored)).not.toContain(token);
    expect(JSON.stringify(stored)).not.toContain(token.split(".")[1] ?? "x");
    expect(
      token.startsWith(
        `${Buffer.from((stored?.id ?? "").replaceAll("-", ""), "hex").toString("base64url")}.`,
      ),
    ).toBe(true);
    const view = await getPortalTicket(token);
    expect(view.ticket).toMatchObject({ subject: "Portal", status: "open" });
    expect(view.messages.map((message) => message.markdown)).toEqual(["Question", "Public answer"]);
    expect(view.messages.map((message) => message.from)).toEqual(["you", "team"]);
    // Staff names, addresses and internals do not leave.
    const text = JSON.stringify(view);
    for (const hidden of [
      "marked sent",
      "Sam Private",
      "Internal note",
      "Queued answer",
      "Answer in review",
      "deliveryError",
      "authorEmail",
      "rawObject",
    ])
      expect(text).not.toContain(hidden);
    expect(view.messages[1]?.authorName).toBe("Support Team");
    expect(
      await db()
        .select()
        .from(audit)
        .where(and(eq(audit.targetId, id), eq(audit.action, "portal.grant"))),
    ).toHaveLength(1);
  });
  it("keeps grants isolated to their ticket and project", async () => {
    const first = await ticket();
    const second = await ticket();
    const foreign = await ticket(otherProject);
    const a = await issuePortalGrant(staff, first);
    const b = await issuePortalGrant(staff, second);
    // The same address in the same project has one grant per ticket.
    expect((await resolvePortalGrant(a.token))?.ticketId).toBe(first);
    expect((await resolvePortalGrant(b.token))?.ticketId).toBe(second);
    expect(a.token).not.toBe(b.token);
    // A grant of the other project does not exist for staff of this one, and
    // a token never reaches into another project's ticket.
    await expect(issuePortalGrant(staff, foreign)).rejects.toMatchObject({ code: "not_found" });
    const other = await issuePortalGrant(outsider, foreign);
    expect((await resolvePortalGrant(other.token))?.projectId).toBe(otherProject);
    expect(JSON.stringify(await getPortalTicket(other.token))).not.toContain("Support Team");
    // Revoking one ticket leaves the other valid.
    await revokePortalGrant(staff, first);
    expect(await resolvePortalGrant(a.token)).toBeNull();
    expect(await resolvePortalGrant(b.token)).not.toBeNull();
  });
  it("refuses tokens that are unknown, malformed, expired, revoked, unverified or replaced", async () => {
    const id = await ticket();
    const { token } = await issuePortalGrant(staff, id, { days: 1 });
    expect(await resolvePortalGrant(token)).not.toBeNull();
    for (const bad of [
      undefined,
      null,
      42,
      "",
      "short",
      "x".repeat(101),
      randomUUID().repeat(2),
      `${token}x`,
    ])
      expect(await resolvePortalGrant(bad)).toBeNull();
    await expect(getPortalTicket("nope")).rejects.toMatchObject({ code: "not_found" });
    const entry = and(eq(participants.ticketId, id));
    await db()
      .update(participants)
      .set({ grantExpiresAt: new Date(Date.now() - 1000) })
      .where(entry);
    expect(await resolvePortalGrant(token)).toBeNull();
    await db()
      .update(participants)
      .set({ grantExpiresAt: new Date(Date.now() + 60_000), verified: false })
      .where(entry);
    expect(await resolvePortalGrant(token)).toBeNull();
    await db().update(participants).set({ verified: true }).where(entry);
    expect(await resolvePortalGrant(token)).not.toBeNull();
    await db().update(participants).set({ grantExpiresAt: null }).where(entry);
    expect(await resolvePortalGrant(token)).toBeNull();
    // A new token replaces the old one for the same participant.
    const fresh = await issuePortalGrant(staff, id);
    expect(await resolvePortalGrant(token)).toBeNull();
    expect(await resolvePortalGrant(fresh.token)).not.toBeNull();
    expect(
      await db().select().from(participants).where(eq(participants.ticketId, id)),
    ).toHaveLength(1);
    // A revoked grant can be issued again.
    await revokePortalGrant(staff, id);
    expect(await resolvePortalGrant(fresh.token)).toBeNull();
    expect(await resolvePortalGrant((await issuePortalGrant(staff, id)).token)).not.toBeNull();
  });
  it("suspends existing portal links while a ticket is in the trash", async () => {
    const id = await ticket();
    const { token } = await issuePortalGrant(staff, id);
    await db().update(tickets).set({ trashedAt: new Date() }).where(eq(tickets.id, id));
    expect(await resolvePortalGrant(token)).toBeNull();
    expect(await portalLinkForMail(id)).toBeNull();
    await expect(getPortalTicket(token)).rejects.toMatchObject({ status: 404 });
    await db().update(tickets).set({ trashedAt: null }).where(eq(tickets.id, id));
    expect(await resolvePortalGrant(token)).not.toBeNull();
  });
  it("stops serving a ticket that moved to junk", async () => {
    const id = await ticket();
    const { token } = await issuePortalGrant(staff, id);
    await db().update(tickets).set({ junkAt: new Date() }).where(eq(tickets.id, id));
    expect(await resolvePortalGrant(token)).toBeNull();
    await expect(issuePortalGrant(staff, id)).rejects.toMatchObject({ code: "conflict" });
    await db().update(tickets).set({ junkAt: null }).where(eq(tickets.id, id));
    expect(await resolvePortalGrant(token)).not.toBeNull();
  });
  it("is managed only by people who may reply in the project", async () => {
    const id = await ticket();
    await expect(issuePortalGrant(reader, id)).rejects.toMatchObject({ code: "forbidden" });
    await expect(issuePortalGrant({ ...staff, kind: "agent" }, id)).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(issuePortalGrant({ ...staff, active: false }, id)).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(issuePortalGrant(outsider, id)).rejects.toMatchObject({ code: "not_found" });
    await expect(issuePortalGrant(staff, id, { days: 0 })).rejects.toThrow();
    await expect(issuePortalGrant(staff, id, { days: 91 })).rejects.toThrow();
    expect(
      await db().select().from(participants).where(eq(participants.ticketId, id)),
    ).toHaveLength(0);
    await expect(revokePortalGrant(staff, id)).rejects.toMatchObject({ code: "conflict" });
    await issuePortalGrant(staff, id);
    await expect(revokePortalGrant(reader, id)).rejects.toMatchObject({ code: "forbidden" });
    await expect(revokePortalGrant(outsider, id)).rejects.toMatchObject({ code: "not_found" });
    expect(await revokePortalGrant(staff, id)).toEqual({ revoked: true });
    await expect(revokePortalGrant(staff, id)).rejects.toMatchObject({ code: "conflict" });
  });
});
describe("derived links", () => {
  it("refuses a link that was altered or assembled from parts of others", async () => {
    const first = await ticket();
    const second = await ticket();
    const a = await issuePortalGrant(staff, first);
    const b = await issuePortalGrant(staff, second);
    const [idA, macA] = a.token.split(".") as [string, string];
    const [idB, macB] = b.token.split(".") as [string, string];
    const flipped = `${macA.startsWith("A") ? "B" : "A"}${macA.slice(1)}`;
    // Another spelling of the same bytes: the last character of the MAC and of the
    // identifier only carries ignored bits.
    const spellings = (part: string) => {
      const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
      const head = part.slice(0, -1);
      const bytes = Buffer.from(part, "base64url").toString("hex");
      return alphabet
        .split("")
        .map((letter) => `${head}${letter}`)
        .filter(
          (candidate) =>
            candidate !== part && Buffer.from(candidate, "base64url").toString("hex") === bytes,
        );
    };
    const alternatives = [
      ...spellings(macA).map((mac) => `${idA}.${mac}`),
      ...spellings(idA).map((id) => `${id}.${macA}`),
    ];
    expect(alternatives.length).toBeGreaterThan(0);
    for (const forged of [
      ...alternatives,
      `${idA}.${flipped}`,
      `${idA}.${macB}`,
      `${idB}.${macA}`,
      `${idA}.${macA.slice(0, -1)}`,
      `${idA.slice(0, -1)}.${macA}`,
      `${idA}.${macA}.x`,
      `${idA}${macA}`,
      `${Buffer.alloc(16).toString("base64url")}.${macA}`,
    ])
      expect(await resolvePortalGrant(forged), forged).toBeNull();
    expect((await resolvePortalGrant(a.token))?.ticketId).toBe(first);
    expect((await resolvePortalGrant(b.token))?.ticketId).toBe(second);
  });
  it("gives mail about a ticket one stable link", async () => {
    const id = await ticket();
    expect(
      await db().select().from(participants).where(eq(participants.ticketId, id)),
    ).toHaveLength(0);
    const first = await portalLinkForMail(id);
    expect(first).not.toBeNull();
    expect((await resolvePortalGrant(first))?.ticketId).toBe(id);
    expect(await portalLinkForMail(id)).toBe(first);
    const [row] = await db().select().from(participants).where(eq(participants.ticketId, id));
    expect(row).toMatchObject({ verified: true, portalEpoch: 0 });
    expect((row?.grantExpiresAt?.getTime() ?? 0) - Date.now()).toBeGreaterThan(29 * 86_400_000);
    // A link created by a person and one for mail are the same participant; a
    // new link from a person replaces the one in earlier mail.
    const issued = await issuePortalGrant(staff, id);
    expect(await resolvePortalGrant(first)).toBeNull();
    expect(await portalLinkForMail(id)).toBe(issued.token);
    expect(
      await db().select().from(participants).where(eq(participants.ticketId, id)),
    ).toHaveLength(1);
  });
  it("renews a grant that ran out but never a revoked one", async () => {
    const id = await ticket();
    const link = await portalLinkForMail(id);
    await db()
      .update(participants)
      .set({ grantExpiresAt: new Date(Date.now() - 1000) })
      .where(eq(participants.ticketId, id));
    expect(await resolvePortalGrant(link)).toBeNull();
    expect(await portalLinkForMail(id)).toBe(link);
    expect(await resolvePortalGrant(link)).not.toBeNull();
    await revokePortalGrant(staff, id);
    expect(await portalLinkForMail(id)).toBeNull();
    expect(await resolvePortalGrant(link)).toBeNull();
    const [row] = await db().select().from(participants).where(eq(participants.ticketId, id));
    expect(row?.revokedAt).not.toBeNull();
  });
  it("gives no link for a ticket in junk, an unknown ticket or an unverified requester", async () => {
    const junk = await ticket();
    await db().update(tickets).set({ junkAt: new Date() }).where(eq(tickets.id, junk));
    expect(await portalLinkForMail(junk)).toBeNull();
    expect(await portalLinkForMail(randomUUID())).toBeNull();
    const id = await ticket();
    await portalLinkForMail(id);
    await db().update(participants).set({ verified: false }).where(eq(participants.ticketId, id));
    expect(await portalLinkForMail(id)).toBeNull();
    expect(
      await db()
        .select()
        .from(participants)
        .where(and(eq(participants.ticketId, junk))),
    ).toHaveLength(0);
  });
});
describe("portal replies", () => {
  const german =
    "Hallo, ich habe seit gestern ein Problem mit der Anmeldung und kann mich nicht mehr einloggen. Bitte melden Sie sich, wenn Sie mehr Informationen brauchen.";
  async function open() {
    const id = await ticket();
    const { token } = await issuePortalGrant(staff, id);
    const [before] = await db().select().from(tickets).where(eq(tickets.id, id));
    return { id, token, before };
  }
  const reply = (token: string, markdown: string, idempotencyKey = randomUUID()) =>
    portalReply(token, { markdown, idempotencyKey });
  it("adds a message of the requester and gives the ticket back to the team", async () => {
    const { id, token, before } = await open();
    await db()
      .update(tickets)
      .set({ status: "waiting", pendingSince: null })
      .where(eq(tickets.id, id));
    const result = await reply(token, "  Thanks, one more thing.  ");
    expect(result.duplicate).toBe(false);
    const [after] = await db().select().from(tickets).where(eq(tickets.id, id));
    expect(after).toMatchObject({ status: "open", revision: (before?.revision ?? 0) + 1 });
    expect(after?.pendingSince).not.toBeNull();
    const [message] = await db().select().from(messages).where(eq(messages.id, result.id));
    expect(message).toMatchObject({
      ticketId: id,
      authorType: "customer",
      authorEmail: "alex@example.test",
      authorName: "Alex",
      markdown: "Thanks, one more thing.",
      deliveryState: "received",
      language: "en",
      source: { channel: "portal" },
    });
    expect(message?.rawObjectKey).toBeNull();
    // It shows in the customer's view as theirs, and in the audit.
    const view = await getPortalTicket(token);
    expect(view.messages.at(-1)).toMatchObject({
      from: "you",
      markdown: "Thanks, one more thing.",
    });
    expect(
      await db()
        .select()
        .from(audit)
        .where(and(eq(audit.targetId, id), eq(audit.action, "portal.reply"))),
    ).toHaveLength(1);
  });
  it("keeps the ticket language and records the language it was written in", async () => {
    const { id, token } = await open();
    const result = await reply(token, german);
    const [message] = await db().select().from(messages).where(eq(messages.id, result.id));
    expect(message?.language).toBe("de");
    expect(message?.source).toMatchObject({ languageDetection: { language: "de" } });
    expect((await db().select().from(tickets).where(eq(tickets.id, id)))[0]?.language).toBe("en");
  });
  it("answers a repeated submission with the same message", async () => {
    const { id, token } = await open();
    const key = randomUUID();
    const first = await reply(token, "Once", key);
    const [second, third] = await Promise.all([
      reply(token, "Once", key),
      reply(token, "Once", key),
    ]);
    expect(second).toMatchObject({ id: first.id, duplicate: true });
    expect(third).toMatchObject({ id: first.id, duplicate: true });
    const sent = await db().select().from(messages).where(eq(messages.ticketId, id));
    expect(sent.filter((message) => message.markdown === "Once")).toHaveLength(1);
    // A new key is a new message.
    expect((await reply(token, "Twice")).duplicate).toBe(false);
  });
  it("reopens a recently resolved ticket and refuses one that was closed long ago", async () => {
    const recent = await open();
    await db()
      .update(tickets)
      .set({
        status: "resolved",
        resolvedAt: new Date(Date.now() - 5 * 86_400_000),
        pendingSince: null,
      })
      .where(eq(tickets.id, recent.id));
    expect((await getPortalTicket(recent.token)).canReply).toBe(true);
    await reply(recent.token, "Still broken");
    expect((await db().select().from(tickets).where(eq(tickets.id, recent.id)))[0]).toMatchObject({
      status: "open",
      resolvedAt: null,
    });
    const old = await open();
    await db()
      .update(tickets)
      .set({ status: "resolved", resolvedAt: new Date(Date.now() - 31 * 86_400_000) })
      .where(eq(tickets.id, old.id));
    expect((await getPortalTicket(old.token)).canReply).toBe(false);
    await expect(reply(old.token, "Too late")).rejects.toMatchObject({ code: "conflict" });
    await db().update(tickets).set({ resolvedAt: null }).where(eq(tickets.id, old.id));
    expect((await getPortalTicket(old.token)).canReply).toBe(false);
    await expect(reply(old.token, "No time")).rejects.toMatchObject({ code: "conflict" });
    expect(
      await db()
        .select()
        .from(messages)
        .where(and(eq(messages.ticketId, old.id), eq(messages.markdown, "Too late"))),
    ).toHaveLength(0);
  });
  it("follows the policy of the project: a window of its own, and no reopening at all in the other modes", async () => {
    const owner = async (settings: Record<string, unknown>) =>
      db().update(projects).set({ settings }).where(eq(projects.id, projectId));
    const resolvedDaysAgo = async (days: number) => {
      const entry = await open();
      await db()
        .update(tickets)
        .set({
          status: "resolved",
          resolvedAt: new Date(Date.now() - days * 86_400_000),
          pendingSince: null,
        })
        .where(eq(tickets.id, entry.id));
      return entry;
    };
    try {
      await owner({ reopenMode: "reopen", reopenDays: 3 });
      expect((await getPortalTicket((await resolvedDaysAgo(2)).token)).canReply).toBe(true);
      expect((await getPortalTicket((await resolvedDaysAgo(4)).token)).canReply).toBe(false);
      await owner({ reopenMode: "reopen", reopenDays: 90 });
      expect((await getPortalTicket((await resolvedDaysAgo(60)).token)).canReply).toBe(true);
      for (const mode of ["new_ticket", "refuse"]) {
        await owner({ reopenMode: mode, reopenDays: 90 });
        const entry = await resolvedDaysAgo(1);
        expect((await getPortalTicket(entry.token)).canReply).toBe(false);
        await expect(reply(entry.token, "No way")).rejects.toMatchObject({ code: "conflict" });
        // A ticket that is not resolved can still be answered.
        expect((await getPortalTicket((await open()).token)).canReply).toBe(true);
      }
    } finally {
      await owner({});
    }
  });
  it("is limited to twenty replies an hour per grant", async () => {
    const { id, token } = await open();
    for (let index = 0; index < 20; index += 1) await reply(token, `Reply ${String(index)}`);
    await expect(reply(token, "One too many")).rejects.toMatchObject({
      code: "rate_limited",
      status: 429,
    });
    // A grant of another ticket is counted on its own.
    const other = await open();
    expect((await reply(other.token, "Fine")).duplicate).toBe(false);
    expect((await db().select().from(messages).where(eq(messages.ticketId, id))).length).toBe(26);
  });
  it("refuses unknown, revoked, expired tokens, junk tickets and malformed input", async () => {
    const { id, token } = await open();
    for (const bad of [undefined, "", "short", `${token}x`, randomUUID().repeat(2)])
      await expect(reply(bad!, "Hi")).rejects.toMatchObject({ code: "not_found" });
    for (const input of [
      {},
      { markdown: "", idempotencyKey: randomUUID() },
      { markdown: "   ", idempotencyKey: randomUUID() },
      { markdown: "x".repeat(20_001), idempotencyKey: randomUUID() },
      { markdown: "Hi", idempotencyKey: "not-a-uuid" },
      { markdown: "Hi", idempotencyKey: randomUUID(), authorEmail: "eve@example.test" },
      { markdown: "Hi", idempotencyKey: randomUUID(), internal: true },
    ])
      await expect(portalReply(token, input)).rejects.toThrow();
    await db().update(tickets).set({ junkAt: new Date() }).where(eq(tickets.id, id));
    await expect(reply(token, "Junk")).rejects.toMatchObject({ code: "not_found" });
    await db().update(tickets).set({ junkAt: null }).where(eq(tickets.id, id));
    await revokePortalGrant(staff, id);
    await expect(reply(token, "Revoked")).rejects.toMatchObject({ code: "not_found" });
    const fresh = await issuePortalGrant(staff, id);
    await db()
      .update(participants)
      .set({ grantExpiresAt: new Date(Date.now() - 1000) })
      .where(eq(participants.ticketId, id));
    await expect(reply(fresh.token, "Expired")).rejects.toMatchObject({ code: "not_found" });
    expect(
      await db()
        .select()
        .from(messages)
        .where(and(eq(messages.ticketId, id), eq(messages.authorType, "customer"))),
    ).toHaveLength(1);
  });
  it("cannot be used to write into another ticket or to claim another author", async () => {
    const first = await open();
    const second = await open();
    await reply(first.token, "Mine");
    const theirs = await db().select().from(messages).where(eq(messages.ticketId, second.id));
    expect(theirs.some((message) => message.markdown === "Mine")).toBe(false);
    expect(
      (await getPortalTicket(second.token)).messages.map((message) => message.markdown),
    ).not.toContain("Mine");
  });
});
describe("files with a portal reply", () => {
  const text = (value: string, filename = "photo.txt", contentType = "text/plain") => ({
    filename,
    contentType,
    content: Buffer.from(value),
  });
  const own = async (messageId: string) =>
    db().select().from(attachments).where(eq(attachments.messageId, messageId));
  it("become the attachments of the customer's message, as they would from a mail, and staff read them", async () => {
    await initializeStorage();
    const id = await ticket();
    const { token } = await issuePortalGrant(staff, id);
    const sent = await portalReply(
      token,
      { markdown: "See the photo", idempotencyKey: randomUUID() },
      [text("first file"), text("second file", "../../notes.md", "text/markdown")],
    );
    const stored = await own(sent.id);
    expect(
      stored.map((file) => [file.filename, file.contentType, file.size, file.refusal]),
    ).toEqual([
      ["photo.txt", "text/plain", 10, null],
      ["notes.md", "text/markdown", 11, null],
    ]);
    expect(stored[0]?.objectKey).toMatch(/^attachments\/[0-9a-f-]{36}\/[0-9a-f]{64}$/);
    // Staff see them with the message and can read them.
    const seen = (await getTicket(staff, id)).messages.find((message) => message.id === sent.id);
    expect(seen?.attachments.map((file) => file.filename)).toEqual(["photo.txt", "notes.md"]);
    const file = await getAttachment(staff, stored[0]?.id ?? "");
    expect(file.content.toString()).toBe("first file");
    // The customer's page lists the names, and nothing to download.
    const view = await getPortalTicket(token);
    const mine = view.messages.find((message) => message.id === sent.id);
    expect(mine?.attachments).toEqual([
      { filename: "photo.txt", size: 10 },
      { filename: "notes.md", size: 11 },
    ]);
    expect(JSON.stringify(view)).not.toContain("objectKey");
  });
  it("refuse the whole reply when a file breaks the rules of a received mail, and keep nothing", async () => {
    const id = await ticket();
    const { token } = await issuePortalGrant(staff, id);
    const reply = (files: ReturnType<typeof text>[]) =>
      portalReply(token, { markdown: "Files", idempotencyKey: randomUUID() }, files);
    await expect(
      reply([text("ok"), text("MZ", "setup.exe", "application/octet-stream")]),
    ).rejects.toMatchObject({ code: "attachment_type_blocked", status: 422 });
    await expect(reply([text("x", "a.txt", "application/x-msdownload")])).rejects.toMatchObject({
      code: "attachment_type_blocked",
    });
    await expect(
      reply([
        {
          filename: "big.bin",
          contentType: "application/pdf",
          content: Buffer.alloc(15 * 1024 * 1024 + 1),
        },
      ]),
    ).rejects.toMatchObject({ code: "attachment_too_large" });
    await expect(
      reply(Array.from({ length: 11 }, (_, index) => text("x", `f${String(index)}.txt`))),
    ).rejects.toMatchObject({ code: "attachment_count_exceeded", status: 422 });
    await expect(
      reply(
        Array.from({ length: 3 }, (_, index) => ({
          filename: `p${String(index)}.pdf`,
          contentType: "application/pdf",
          content: Buffer.alloc(11 * 1024 * 1024),
        })),
      ),
    ).rejects.toMatchObject({ code: "attachment_too_large" });
    const view = await getPortalTicket(token);
    expect(view.messages.some((message) => message.markdown === "Files")).toBe(false);
  });
  it("are stored once when the same reply is sent again", async () => {
    const id = await ticket();
    const { token } = await issuePortalGrant(staff, id);
    const key = randomUUID();
    const first = await portalReply(token, { markdown: "Once", idempotencyKey: key }, [
      text("same"),
    ]);
    const again = await portalReply(token, { markdown: "Once", idempotencyKey: key }, [
      text("same"),
    ]);
    expect(again).toEqual({ id: first.id, duplicate: true });
    expect(await own(first.id)).toHaveLength(1);
  });
  it("go through the route as a form, and the JSON form still works", async () => {
    const origin = new URL(env().APP_URL).origin;
    const id = await ticket();
    const { token } = await issuePortalGrant(staff, id);
    const post = (body: BodyInit, headers: Record<string, string> = {}) =>
      portalRoute(
        new Request(`${origin}/api/portal/reply`, {
          method: "POST",
          headers: { origin, ...headers },
          body,
        }),
      );
    const form = new FormData();
    form.set("token", token);
    form.set("markdown", "With a file");
    form.set("idempotencyKey", randomUUID());
    form.append("files", new File(["from the form"], "form.txt", { type: "text/plain" }));
    const answered = await post(form);
    expect(answered.status).toBe(201);
    const { id: messageId } = (await answered.json()) as { id: string };
    expect((await own(messageId)).map((file) => file.filename)).toEqual(["form.txt"]);
    const blocked = new FormData();
    blocked.set("token", token);
    blocked.set("markdown", "Program");
    blocked.set("idempotencyKey", randomUUID());
    blocked.append("files", new File(["MZ"], "setup.exe", { type: "application/octet-stream" }));
    const refused = await post(blocked);
    expect(refused.status).toBe(422);
    expect(await refused.json()).toEqual({ error: "attachment_type_blocked" });
    const plain = await post(
      JSON.stringify({ token, markdown: "No file", idempotencyKey: randomUUID() }),
      { "content-type": "application/json" },
    );
    expect(plain.status).toBe(201);
    // A form without the fields is not valid, and a body far too large is not read.
    expect((await post(new FormData())).status).toBe(400);
    const huge = await post(form, { "content-length": String(60 * 1024 * 1024) });
    expect(huge.status).toBe(413);
    expect(await huge.json()).toEqual({ error: "attachment_too_large" });
  });
});
describe("portal reply route", () => {
  const origin = new URL(env().APP_URL).origin;
  const call = (body: string, headers: Record<string, string> = { origin }) =>
    portalRoute(
      new Request(`${origin}/api/portal/reply`, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body,
      }),
    );
  it("answers requests from the application's own pages only", async () => {
    const id = await ticket();
    const { token } = await issuePortalGrant(staff, id);
    const body = JSON.stringify({ token, markdown: "Hello", idempotencyKey: randomUUID() });
    expect((await call(body, {})).status).toBe(403);
    expect((await call(body, { origin: "https://evil.test" })).status).toBe(403);
    // A bearer header does not stand in for the origin.
    expect((await call(body, { authorization: "Bearer x" })).status).toBe(403);
    const ok = await call(body);
    expect(ok.status).toBe(201);
    expect(ok.headers.get("cache-control")).toBe("no-store");
    expect(await ok.json()).toMatchObject({ duplicate: false });
  });
  it("maps failures to stable answers without saying why a link fails", async () => {
    const id = await ticket();
    const { token } = await issuePortalGrant(staff, id);
    const key = randomUUID();
    expect((await call("{broken")).status).toBe(400);
    expect((await call(JSON.stringify({ token, markdown: "", idempotencyKey: key }))).status).toBe(
      400,
    );
    expect(
      (await call(JSON.stringify({ token, markdown: "Hi", idempotencyKey: key, internal: true })))
        .status,
    ).toBe(400);
    const unknown = await call(
      JSON.stringify({ token: "x".repeat(43), markdown: "Hi", idempotencyKey: key }),
    );
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual({ error: "not_found" });
    await revokePortalGrant(staff, id);
    const revoked = await call(JSON.stringify({ token, markdown: "Hi", idempotencyKey: key }));
    expect(revoked.status).toBe(404);
    expect(await revoked.json()).toEqual({ error: "not_found" });
    const closed = await ticket();
    const grant = await issuePortalGrant(staff, closed);
    await db()
      .update(tickets)
      .set({ status: "resolved", resolvedAt: new Date(Date.now() - 40 * 86_400_000) })
      .where(eq(tickets.id, closed));
    expect(
      (
        await call(
          JSON.stringify({ token: grant.token, markdown: "Hi", idempotencyKey: randomUUID() }),
        )
      ).status,
    ).toBe(409);
  });
});
describe("the limits of the workspace on the customer page", () => {
  const owner: Principal = {
    id: "portal-limits-owner",
    kind: "human",
    active: true,
    owner: true,
    grants: [],
  };
  const text = (filename: string, size = 10) => ({
    filename,
    contentType: "application/pdf",
    content: Buffer.alloc(size),
  });
  const MiB = 1024 * 1024;
  async function withLimits(values: Parameters<typeof setLimits>[1], body: () => Promise<void>) {
    const settingsKey = `limits-portal-${randomUUID().slice(0, 8)}`;
    useLimitsKey(settingsKey);
    try {
      await setLimits(owner, values);
      await body();
    } finally {
      await db().delete(workspaceSettings).where(eq(workspaceSettings.key, settingsKey));
      useLimitsKey("limits");
    }
  }
  it("hold a reply to the number of files, to the size of a file and to the total that were set", async () => {
    await withLimits({ portalFiles: 2, portalTotalMiB: 2, intakeFileMiB: 1 }, async () => {
      const id = await ticket();
      const { token } = await issuePortalGrant(staff, id);
      const reply = (files: ReturnType<typeof text>[]) =>
        portalReply(token, { markdown: "Limits", idempotencyKey: randomUUID() }, files);
      await expect(reply([text("a.pdf"), text("b.pdf"), text("c.pdf")])).rejects.toMatchObject({
        code: "attachment_count_exceeded",
        status: 422,
      });
      await expect(reply([text("big.pdf", MiB + 1)])).rejects.toMatchObject({
        code: "attachment_too_large",
      });
      // Two files of 1 MiB are 2 MiB together and fit; the total is the limit for all of them.
      expect((await reply([text("a.pdf", MiB), text("b.pdf", MiB)])).duplicate).toBe(false);
    });
    await withLimits({ portalTotalMiB: 1 }, async () => {
      const id = await ticket();
      const { token } = await issuePortalGrant(staff, id);
      await expect(
        portalReply(token, { markdown: "Total", idempotencyKey: randomUUID() }, [
          text("a.pdf", MiB),
          text("b.pdf", MiB),
        ]),
      ).rejects.toMatchObject({ code: "attachment_too_large" });
    });
  });
  it("allow more than the old limit when an owner raises it", async () => {
    await withLimits({ portalFiles: 12 }, async () => {
      const id = await ticket();
      const { token } = await issuePortalGrant(staff, id);
      const sent = await portalReply(
        token,
        { markdown: "Eleven", idempotencyKey: randomUUID() },
        Array.from({ length: 11 }, (_, index) => text(`f${String(index)}.pdf`)),
      );
      expect(sent.duplicate).toBe(false);
    });
  });
  it("move the size that the route reads, and tell the customer the numbers", async () => {
    const origin = new URL(env().APP_URL).origin;
    await withLimits({ portalTotalMiB: 1 }, async () => {
      const id = await ticket();
      const { token } = await issuePortalGrant(staff, id);
      const form = new FormData();
      form.set("token", token);
      form.set("markdown", "Size");
      form.set("idempotencyKey", randomUUID());
      const post = (length: number) =>
        portalRoute(
          new Request(`${origin}/api/portal/reply`, {
            method: "POST",
            headers: { origin, "content-length": String(length) },
            body: form,
          }),
        );
      // 1 MiB of files and 1 MiB for the rest of the form is what the route reads; more is not read.
      expect((await post(3 * MiB)).status).toBe(413);
      expect((await post(MiB + 1000)).status).toBe(201);
    });
  });
  it("give a link the length that was set when none is asked for, and the asked length otherwise", async () => {
    await withLimits({ portalLinkDays: 7 }, async () => {
      const days = (date: Date) => (date.getTime() - Date.now()) / 86_400_000;
      const first = await ticket();
      const standard = await issuePortalGrant(staff, first);
      expect(days(standard.expiresAt)).toBeGreaterThan(6.9);
      expect(days(standard.expiresAt)).toBeLessThan(7.1);
      const asked = await issuePortalGrant(staff, first, { days: 20 });
      expect(days(asked.expiresAt)).toBeGreaterThan(19.9);
      expect(days(asked.expiresAt)).toBeLessThan(20.1);
      // The link in mail is made by the worker with the same standard.
      const second = await ticket();
      expect(await portalLinkForMail(second)).not.toBeNull();
      const [row] = await db().select().from(participants).where(eq(participants.ticketId, second));
      expect(days(row?.grantExpiresAt ?? new Date(0))).toBeGreaterThan(6.9);
      expect(days(row?.grantExpiresAt ?? new Date(0))).toBeLessThan(7.1);
    });
  });
});
