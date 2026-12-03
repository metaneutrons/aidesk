import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, inArray, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { ZodError } from "zod";
import { db, sqlClient } from "../src/server/db";
import { audit, configChanges, projects } from "../src/server/db/schema";
import {
  decideConfigChange,
  getConfig,
  listConfigChanges,
  putConfig,
} from "../src/server/configuration";
import { mergeConfig } from "../src/domain/configuration";
import { issueAgentToken, setProjectSettings } from "../src/server/operations";
import type { Action, Principal } from "../src/domain/permissions";
const projectId = randomUUID();
const otherProject = randomUUID();
const person = (name: string, held: Action[], project = projectId): Principal => ({
  id: `${name}-${projectId}`,
  kind: "human",
  active: true,
  owner: false,
  grants: [{ projectId: project, actions: held }],
});
const manager = person("manager", [
  "project.read",
  "project.manage",
  "agent.manage",
  "config.read",
  "config.write",
  "config.approve",
]);
const writer = person("writer", ["project.read", "config.read", "config.write"]);
const reader = person("reader", ["project.read", "config.read"]);
const plain = person("plain", ["project.read", "ticket.read"]);
const elsewhere = person(
  "elsewhere",
  ["config.read", "config.write", "config.approve"],
  otherProject,
);
const agent: Principal = { ...writer, id: `agent-${projectId}`, kind: "agent" };
const approvingAgent: Principal = { ...manager, id: `rogue-${projectId}`, kind: "agent" };
async function reset() {
  await db().delete(configChanges).where(eq(configChanges.projectId, projectId));
  await db()
    .update(projects)
    .set({
      name: "Config",
      color: "#5167ed",
      defaultLanguage: "en",
      settings: { internalNote: "keep-me", emailDesignVersion: 3 },
      configVersion: 1,
    })
    .where(eq(projects.id, projectId));
}
const current = async () => (await getConfig(manager, projectId)).config;
const edit = async (change: Record<string, unknown>) => ({
  config: { ...(await current()), ...change },
  expectedVersion: (await getConfig(manager, projectId)).version,
});
beforeAll(async () => {
  await migrate(db(), { migrationsFolder: "drizzle" });
  await db()
    .insert(projects)
    .values([
      { id: projectId, name: "Config", slug: `config-${projectId}` },
      { id: otherProject, name: "Other", slug: `config-${otherProject}` },
    ]);
});
afterAll(async () => {
  const ids = [projectId, otherProject];
  await db().delete(audit).where(inArray(audit.projectId, ids));
  await db().delete(projects).where(inArray(projects.id, ids));
  await sqlClient().end();
});
describe("reading the configuration", () => {
  it("returns the document and its version to whoever holds config.read", async () => {
    await reset();
    expect(await getConfig(reader, projectId)).toEqual({
      slug: `config-${projectId}`,
      version: 1,
      config: {
        name: "Config",
        color: "#5167ed",
        defaultLanguage: "en",
        acknowledgements: false,
        portalLinks: false,
        approvalPolicy: "review",
        outboundConnectionId: null,
        pauseOutgoing: false,
        warnHours: 4,
        overdueHours: 24,
        reopenMode: "reopen",
        reopenDays: 30,
        autoResolveDays: null,
        autoResolveReminderDays: null,
        junkSensitivity: "standard",
        notifyNewTicket: "off",
        notifyAssignment: "assignee",
        notifyMention: "assignee",
        notifyOverdue: "assignee",
        notifyDraft: "assignee",
        applePushContent: "generic",
        businessDays: null,
        businessStart: "09:00",
        businessEnd: "17:00",
        businessTimeZone: null,
        holidays: "",
        warnHoursLow: null,
        overdueHoursLow: null,
        warnHoursHigh: null,
        overdueHoursHigh: null,
        warnHoursUrgent: null,
        overdueHoursUrgent: null,
        categories: "",
        retentionTicketsDays: null,
        retentionAttachmentsDays: null,
        retentionOriginalsDays: null,
        retentionTranslationsDays: null,
        retentionAiRunsDays: null,
      },
    });
  });
  it("exposes only the document, never the settings that hold connections or other internals", async () => {
    await reset();
    const text = JSON.stringify(await getConfig(reader, projectId));
    expect(text).not.toContain("keep-me");
    expect(text).not.toContain("internalNote");
    expect(text).not.toContain("emailDesignVersion");
    const changed = await putConfig(writer, projectId, await edit({ name: "Visible" }));
    const stored = JSON.stringify(await listConfigChanges(reader, projectId));
    expect(stored).not.toContain("keep-me");
    expect(changed.diff.every((entry) => entry.pointer === "/name")).toBe(true);
  });
  it("answers not_found without config.read, and for another project's grant", async () => {
    await expect(getConfig(plain, projectId)).rejects.toMatchObject({ code: "not_found" });
    await expect(getConfig(elsewhere, projectId)).rejects.toMatchObject({ code: "not_found" });
    await expect(listConfigChanges(plain, projectId)).rejects.toMatchObject({ code: "not_found" });
  });
});
describe("merging a stale configuration draft", () => {
  it("keeps independent edits and reports overlapping fields for a choice", async () => {
    await reset();
    const base = await current();
    const local = { ...base, name: "My name", warnHours: 6, retentionTicketsDays: 30 };
    const currentValue = {
      ...base,
      color: "#345678",
      warnHours: 8,
      retentionTicketsDays: 90,
    };
    const merged = mergeConfig(base, local, currentValue);
    expect(merged.config).toMatchObject({
      name: "My name",
      color: "#345678",
      warnHours: 6,
      retentionTicketsDays: 30,
    });
    expect(merged.conflicts).toEqual([
      { key: "warnHours", local: 6, current: 8 },
      { key: "retentionTicketsDays", local: 30, current: 90 },
    ]);
  });
});
describe("writing as a person", () => {
  it("applies at once, raises the version, keeps other settings and audits the diff", async () => {
    await reset();
    const result = await putConfig(
      writer,
      projectId,
      await edit({ name: "Renamed", portalLinks: true }),
    );
    expect(result).toMatchObject({ outcome: "applied", version: 2, validated: false });
    expect(result.diff).toEqual([
      { pointer: "/name", from: "Config", to: "Renamed" },
      { pointer: "/portalLinks", from: false, to: true },
    ]);
    const [row] = await db().select().from(projects).where(eq(projects.id, projectId));
    expect(row).toMatchObject({ name: "Renamed", configVersion: 2 });
    expect(row?.settings).toMatchObject({
      portalLinks: true,
      internalNote: "keep-me",
      emailDesignVersion: 3,
    });
    const [entry] = await db()
      .select()
      .from(audit)
      .where(eq(audit.targetId, result.changeId ?? ""));
    expect(entry).toMatchObject({ action: "config.apply", actorId: writer.id });
  });
  it("does nothing when nothing differs", async () => {
    await reset();
    expect(await putConfig(writer, projectId, await edit({}))).toMatchObject({
      outcome: "unchanged",
      version: 1,
      changeId: null,
      diff: [],
    });
    expect(await listConfigChanges(reader, projectId)).toEqual([]);
  });
  it("refuses a stale version, also under concurrency", async () => {
    await reset();
    const stale = await edit({ color: "#112233" });
    await putConfig(writer, projectId, await edit({ name: "First" }));
    await expect(putConfig(writer, projectId, stale)).rejects.toMatchObject({
      code: "stale_version",
    });
    const same = await edit({});
    const outcomes = await Promise.allSettled([
      putConfig(writer, projectId, { ...same, config: { ...same.config, name: "A" } }),
      putConfig(writer, projectId, { ...same, config: { ...same.config, name: "B" } }),
    ]);
    expect(outcomes.map((entry) => entry.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect((await getConfig(reader, projectId)).version).toBe(3);
  });
  it("needs config.write and refuses a document that is not valid", async () => {
    await reset();
    await expect(putConfig(reader, projectId, await edit({ name: "No" }))).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(putConfig(plain, projectId, await edit({}))).rejects.toMatchObject({
      code: "not_found",
    });
    for (const bad of [{ color: "red" }, { name: "" }, { approvalPolicy: "maybe" }, { unknown: 1 }])
      await expect(putConfig(writer, projectId, await edit(bad))).rejects.toBeInstanceOf(ZodError);
    await expect(
      putConfig(writer, projectId, { config: await current(), expectedVersion: 0 }),
    ).rejects.toBeInstanceOf(ZodError);
    expect((await getConfig(reader, projectId)).version).toBe(1);
  });
});
describe("validating without writing", () => {
  it("returns the diff and what would happen and changes nothing", async () => {
    await reset();
    const body = await edit({ acknowledgements: true });
    expect(await putConfig(writer, projectId, body, { validate: true })).toMatchObject({
      outcome: "applied",
      validated: true,
      changeId: null,
      diff: [{ pointer: "/acknowledgements", from: false, to: true }],
    });
    expect(await putConfig(agent, projectId, body, { validate: true })).toMatchObject({
      outcome: "proposed",
      validated: true,
    });
    expect((await getConfig(reader, projectId)).version).toBe(1);
    expect((await getConfig(reader, projectId)).config.acknowledgements).toBe(false);
    expect(await listConfigChanges(reader, projectId)).toEqual([]);
    await expect(
      putConfig(writer, projectId, { ...body, expectedVersion: 9 }, { validate: true }),
    ).rejects.toMatchObject({ code: "stale_version" });
  });
});
describe("an agent under the review policy", () => {
  it("proposes, and nothing changes until a person activates it", async () => {
    await reset();
    const proposed = await putConfig(agent, projectId, await edit({ acknowledgements: true }));
    expect(proposed).toMatchObject({ outcome: "proposed", version: 1, validated: false });
    expect((await current()).acknowledgements).toBe(false);
    const [pending] = await listConfigChanges(reader, projectId, "pending");
    expect(pending).toMatchObject({
      id: proposed.changeId,
      status: "pending",
      proposerKind: "agent",
      baseVersion: 1,
    });
    expect(
      await decideConfigChange(manager, proposed.changeId ?? "", { decision: "approve" }),
    ).toEqual({
      id: proposed.changeId,
      status: "applied",
      version: 2,
    });
    expect((await current()).acknowledgements).toBe(true);
    const [done] = await listConfigChanges(reader, projectId, "applied");
    expect(done).toMatchObject({ decidedBy: manager.id, appliedVersion: 2 });
    // Deciding twice has no further effect.
    await expect(
      decideConfigChange(manager, proposed.changeId ?? "", { decision: "approve" }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect((await getConfig(reader, projectId)).version).toBe(2);
  });
  it("never applies a rejected proposal", async () => {
    await reset();
    const proposed = await putConfig(agent, projectId, await edit({ name: "Rejected name" }));
    expect(
      await decideConfigChange(manager, proposed.changeId ?? "", {
        decision: "reject",
        reason: "No",
      }),
    ).toMatchObject({ status: "rejected", version: 1 });
    expect((await current()).name).toBe("Config");
    await expect(
      decideConfigChange(manager, proposed.changeId ?? "", { decision: "approve" }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect((await current()).name).toBe("Config");
    const [entry] = await listConfigChanges(reader, projectId, "rejected");
    expect(entry).toMatchObject({ reason: "No", decidedBy: manager.id });
  });
  it("lapses when the configuration changed meanwhile, however it changed", async () => {
    await reset();
    const first = await putConfig(agent, projectId, await edit({ name: "From agent" }));
    const second = await putConfig(agent, projectId, await edit({ color: "#abcdef" }));
    await putConfig(writer, projectId, await edit({ portalLinks: true }));
    expect(
      (await listConfigChanges(reader, projectId, "superseded")).map((entry) => entry.id).sort(),
    ).toEqual([first.changeId, second.changeId].sort());
    await expect(
      decideConfigChange(manager, first.changeId ?? "", { decision: "approve" }),
    ).rejects.toMatchObject({ code: "conflict" });
    // The settings route bumps the version as well.
    const third = await putConfig(agent, projectId, await edit({ name: "Third" }));
    await setProjectSettings(manager, projectId, { acknowledgements: true });
    expect(
      (await listConfigChanges(reader, projectId, "superseded")).map((entry) => entry.id),
    ).toContain(third.changeId);
    // A proposal that is still pending on an older version is refused at activation.
    const fourth = await putConfig(agent, projectId, await edit({ name: "Fourth" }));
    await db()
      .update(projects)
      .set({ configVersion: sql`${projects.configVersion} + 1` })
      .where(eq(projects.id, projectId));
    await expect(
      decideConfigChange(manager, fourth.changeId ?? "", { decision: "approve" }),
    ).rejects.toMatchObject({ code: "stale_version" });
    expect(
      (await listConfigChanges(reader, projectId, "superseded")).map((entry) => entry.id),
    ).toContain(fourth.changeId);
    expect((await current()).name).not.toBe("Fourth");
  });
  it("cannot activate its own proposal, and people need config.approve", async () => {
    await reset();
    const proposed = await putConfig(agent, projectId, await edit({ name: "Mine" }));
    for (const caller of [agent, approvingAgent])
      await expect(
        decideConfigChange(caller, proposed.changeId ?? "", { decision: "approve" }),
      ).rejects.toMatchObject({ code: "forbidden" });
    await expect(
      decideConfigChange(writer, proposed.changeId ?? "", { decision: "approve" }),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(
      decideConfigChange(plain, proposed.changeId ?? "", { decision: "approve" }),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(
      decideConfigChange(elsewhere, proposed.changeId ?? "", { decision: "approve" }),
    ).rejects.toMatchObject({ code: "not_found" });
    expect((await current()).name).toBe("Config");
  });
});
describe("the approval policy", () => {
  it("is changed only by a person with config.approve, and audited", async () => {
    await reset();
    await expect(
      putConfig(writer, projectId, await edit({ approvalPolicy: "direct" })),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(
      putConfig(agent, projectId, await edit({ approvalPolicy: "direct" })),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(
      putConfig(approvingAgent, projectId, await edit({ approvalPolicy: "direct" })),
    ).rejects.toMatchObject({ code: "forbidden" });
    const switched = await putConfig(manager, projectId, await edit({ approvalPolicy: "direct" }));
    expect(switched).toMatchObject({ outcome: "applied" });
    const [entry] = await db()
      .select()
      .from(audit)
      .where(eq(audit.targetId, switched.changeId ?? ""));
    expect(entry).toMatchObject({ action: "config.apply", actorId: manager.id });
  });
  it("lets an agent apply directly once the policy is direct, and still not change the policy", async () => {
    await reset();
    await putConfig(manager, projectId, await edit({ approvalPolicy: "direct" }));
    const applied = await putConfig(agent, projectId, await edit({ color: "#445566" }));
    expect(applied).toMatchObject({ outcome: "applied" });
    expect((await current()).color).toBe("#445566");
    await expect(
      putConfig(agent, projectId, await edit({ approvalPolicy: "review" })),
    ).rejects.toMatchObject({ code: "forbidden" });
    await putConfig(manager, projectId, await edit({ approvalPolicy: "review" }));
    expect(await putConfig(agent, projectId, await edit({ color: "#665544" }))).toMatchObject({
      outcome: "proposed",
    });
  });
});
describe("repeating a request", () => {
  it("has the effect of one when the key is the same", async () => {
    await reset();
    const body = { ...(await edit({ name: "Once" })), idempotencyKey: randomUUID() };
    const first = await putConfig(writer, projectId, body);
    const again = await putConfig(writer, projectId, body);
    expect(again).toEqual(first);
    expect((await getConfig(reader, projectId)).version).toBe(2);
    expect(await listConfigChanges(reader, projectId)).toHaveLength(1);
    await expect(
      putConfig(writer, projectId, { ...body, config: { ...body.config, name: "Twice" } }),
    ).rejects.toMatchObject({ code: "idempotency_conflict" });
    await expect(putConfig(manager, projectId, body)).rejects.toMatchObject({
      code: "idempotency_conflict",
    });
  });
  it("returns the same proposal for a repeated agent request", async () => {
    await reset();
    const body = { ...(await edit({ name: "Proposed once" })), idempotencyKey: randomUUID() };
    const first = await putConfig(agent, projectId, body);
    expect(await putConfig(agent, projectId, body)).toEqual(first);
    expect(await listConfigChanges(reader, projectId)).toHaveLength(1);
  });
});
describe("agent tokens", () => {
  it("cannot be issued with config.approve, but can with config.write", async () => {
    await expect(
      issueAgentToken(manager, projectId, { name: "Bad", actions: ["config.approve"] }),
    ).rejects.toMatchObject({ code: "forbidden" });
    expect(
      await issueAgentToken(manager, projectId, {
        name: "Configurator",
        actions: ["project.read", "config.read", "config.write"],
      }),
    ).toMatchObject({ actions: ["project.read", "config.read", "config.write"] });
  });
});

describe("the overdue limit", () => {
  it("is part of the document within 1 to 720 hours and defaults to 24", async () => {
    await reset();
    expect((await current()).overdueHours).toBe(24);
    for (const bad of [0, 721, 1.5, "12"])
      await expect(
        putConfig(writer, projectId, await edit({ overdueHours: bad })),
      ).rejects.toBeInstanceOf(ZodError);
    expect(await putConfig(writer, projectId, await edit({ overdueHours: 12 }))).toMatchObject({
      outcome: "applied",
      diff: [{ pointer: "/overdueHours", from: 24, to: 12 }],
    });
    expect((await current()).overdueHours).toBe(12);
    await db()
      .update(projects)
      .set({ settings: { overdueHours: "garbage" } })
      .where(eq(projects.id, projectId));
    expect((await current()).overdueHours).toBe(24);
  });
});
describe("the policy for a reply to a resolved ticket", () => {
  it("is part of the document: the mode and the window of 1 to 365 days, 30 days and reopening by default", async () => {
    await reset();
    expect(await current()).toMatchObject({ reopenMode: "reopen", reopenDays: 30 });
    for (const bad of [
      { reopenMode: "ignore" },
      { reopenDays: 0 },
      { reopenDays: 366 },
      { reopenDays: 1.5 },
    ])
      await expect(putConfig(writer, projectId, await edit(bad))).rejects.toBeInstanceOf(ZodError);
    expect(
      await putConfig(writer, projectId, await edit({ reopenMode: "refuse", reopenDays: 7 })),
    ).toMatchObject({
      outcome: "applied",
      diff: [
        { pointer: "/reopenMode", from: "reopen", to: "refuse" },
        { pointer: "/reopenDays", from: 30, to: 7 },
      ],
    });
    expect(await current()).toMatchObject({ reopenMode: "refuse", reopenDays: 7 });
    // A value in the settings that is not valid reads as the default.
    await db()
      .update(projects)
      .set({ settings: { reopenMode: "bogus", reopenDays: "many" } })
      .where(eq(projects.id, projectId));
    expect(await current()).toMatchObject({ reopenMode: "reopen", reopenDays: 30 });
  });
});
describe("the automatic resolve of a waiting ticket", () => {
  it("is off by default, set with its reminder in one change, and a reminder needs the days and comes before them", async () => {
    await reset();
    expect(await current()).toMatchObject({ autoResolveDays: null, autoResolveReminderDays: null });
    for (const bad of [
      { autoResolveReminderDays: 3 },
      { autoResolveDays: 14, autoResolveReminderDays: 14 },
      { autoResolveDays: 0 },
      { autoResolveDays: 366 },
    ])
      await expect(putConfig(writer, projectId, await edit(bad))).rejects.toBeInstanceOf(ZodError);
    expect(
      await putConfig(
        writer,
        projectId,
        await edit({ autoResolveDays: 14, autoResolveReminderDays: 3 }),
      ),
    ).toMatchObject({
      outcome: "applied",
      diff: [
        { pointer: "/autoResolveDays", from: null, to: 14 },
        { pointer: "/autoResolveReminderDays", from: null, to: 3 },
      ],
    });
    expect(await current()).toMatchObject({ autoResolveDays: 14, autoResolveReminderDays: 3 });
    expect(
      await putConfig(
        writer,
        projectId,
        await edit({ autoResolveDays: null, autoResolveReminderDays: null }),
      ),
    ).toMatchObject({ outcome: "applied" });
    expect(await current()).toMatchObject({ autoResolveDays: null, autoResolveReminderDays: null });
  });
});
describe("the sensitivity of the junk rules", () => {
  it("is standard by default, takes off, standard or strict, and reads a bad value as the default", async () => {
    await reset();
    expect(await current()).toMatchObject({ junkSensitivity: "standard" });
    await expect(
      putConfig(writer, projectId, await edit({ junkSensitivity: "loud" })),
    ).rejects.toBeInstanceOf(ZodError);
    expect(
      await putConfig(writer, projectId, await edit({ junkSensitivity: "strict" })),
    ).toMatchObject({
      outcome: "applied",
      diff: [{ pointer: "/junkSensitivity", from: "standard", to: "strict" }],
    });
    expect(await current()).toMatchObject({ junkSensitivity: "strict" });
    await db()
      .update(projects)
      .set({ settings: { junkSensitivity: "bogus" } })
      .where(eq(projects.id, projectId));
    expect(await current()).toMatchObject({ junkSensitivity: "standard" });
  });
});
describe("the rules for the notifications of operators", () => {
  it("are off for a new ticket and on for the person in the other kinds, take only the modes of their kind and read a bad value as the default", async () => {
    await reset();
    expect(await current()).toMatchObject({
      notifyNewTicket: "off",
      notifyAssignment: "assignee",
      notifyMention: "assignee",
      notifyOverdue: "assignee",
      notifyDraft: "assignee",
    });
    // A new ticket has nobody assigned, so "assignee" is not a mode of it; an assignment cannot go to everybody.
    for (const bad of [
      { notifyNewTicket: "assignee" },
      { notifyAssignment: "members" },
      { notifyMention: "members" },
      { notifyOverdue: "everybody" },
    ])
      await expect(putConfig(writer, projectId, await edit(bad))).rejects.toBeInstanceOf(ZodError);
    expect(
      await putConfig(
        writer,
        projectId,
        await edit({ notifyNewTicket: "members", notifyOverdue: "members", notifyDraft: "off" }),
      ),
    ).toMatchObject({
      outcome: "applied",
      diff: [
        { pointer: "/notifyNewTicket", from: "off", to: "members" },
        { pointer: "/notifyOverdue", from: "assignee", to: "members" },
        { pointer: "/notifyDraft", from: "assignee", to: "off" },
      ],
    });
    expect(await current()).toMatchObject({
      notifyNewTicket: "members",
      notifyOverdue: "members",
      notifyDraft: "off",
    });
    await db()
      .update(projects)
      .set({ settings: { notifyNewTicket: "bogus", notifyDraft: 7 } })
      .where(eq(projects.id, projectId));
    expect(await current()).toMatchObject({ notifyNewTicket: "off", notifyDraft: "assignee" });
  });
});
it("requires a human approver to share ticket subjects in Apple pushes and preserves the choice when older clients omit it", async () => {
  await reset();
  expect((await current()).applePushContent).toBe("generic");
  const optIn = await edit({ applePushContent: "ticket_with_email" });
  await expect(putConfig(writer, projectId, optIn)).rejects.toMatchObject({ status: 403 });
  await expect(putConfig(approvingAgent, projectId, optIn)).rejects.toMatchObject({ status: 403 });
  await expect(putConfig(manager, projectId, optIn)).resolves.toMatchObject({ outcome: "applied" });

  const previousClient = await edit({ name: "Updated project" });
  delete previousClient.config.applePushContent;
  await expect(putConfig(writer, projectId, previousClient)).resolves.toMatchObject({
    outcome: "applied",
  });
  expect(await current()).toMatchObject({
    name: "Updated project",
    applePushContent: "ticket_with_email",
  });
});
describe("the retention periods", () => {
  it("are off by default and read as off when the stored value is not valid", async () => {
    await reset();
    expect(await current()).toMatchObject({
      retentionTicketsDays: null,
      retentionAttachmentsDays: null,
      retentionOriginalsDays: null,
      retentionTranslationsDays: null,
      retentionAiRunsDays: null,
    });
    await db()
      .update(projects)
      .set({
        settings: {
          retentionTicketsDays: 0,
          retentionAiRunsDays: "90",
          retentionOriginalsDays: 4000,
        },
      })
      .where(eq(projects.id, projectId));
    expect(await current()).toMatchObject({
      retentionTicketsDays: null,
      retentionAiRunsDays: null,
      retentionOriginalsDays: null,
    });
    for (const bad of [
      { retentionTicketsDays: 0 },
      { retentionTicketsDays: 3651 },
      { retentionAiRunsDays: 1.5 },
    ])
      await expect(putConfig(manager, projectId, await edit(bad))).rejects.toBeInstanceOf(ZodError);
  });
  it("need a person who may approve when one is set or made shorter, and nothing more when made longer or off", async () => {
    await reset();
    // Without the right to approve, setting a period is a proposal and changes nothing.
    const proposed = await putConfig(writer, projectId, await edit({ retentionTicketsDays: 365 }));
    expect(proposed).toMatchObject({
      outcome: "proposed",
      diff: [{ pointer: "/retentionTicketsDays", from: null, to: 365 }],
    });
    expect(await current()).toMatchObject({ retentionTicketsDays: null });
    // A dry run of the write says the same.
    expect(
      await putConfig(writer, projectId, await edit({ retentionTicketsDays: 365 }), {
        validate: true,
      }),
    ).toMatchObject({ outcome: "proposed", validated: true });
    // The proposal is applied by a person who may approve.
    await decideConfigChange(manager, proposed.changeId ?? "", { decision: "approve" });
    expect(await current()).toMatchObject({ retentionTicketsDays: 365 });
    // That person applies a new period at once, and a longer one is applied by a writer.
    expect(
      await putConfig(manager, projectId, await edit({ retentionAttachmentsDays: 180 })),
    ).toMatchObject({ outcome: "applied" });
    expect(
      await putConfig(writer, projectId, await edit({ retentionTicketsDays: 730 })),
    ).toMatchObject({ outcome: "applied" });
    // Shorter needs approval again; off does not.
    expect(
      await putConfig(writer, projectId, await edit({ retentionTicketsDays: 100 })),
    ).toMatchObject({ outcome: "proposed" });
    expect(await current()).toMatchObject({ retentionTicketsDays: 730 });
    expect(
      await putConfig(
        writer,
        projectId,
        await edit({ retentionTicketsDays: null, retentionAttachmentsDays: null }),
      ),
    ).toMatchObject({ outcome: "applied" });
    expect(await current()).toMatchObject({
      retentionTicketsDays: null,
      retentionAttachmentsDays: null,
    });
  });
  it("are never applied by an agent, whatever the policy and the rights of the agent", async () => {
    await reset();
    await putConfig(manager, projectId, await edit({ approvalPolicy: "direct" }));
    for (const who of [agent, approvingAgent]) {
      const result = await putConfig(who, projectId, await edit({ retentionAiRunsDays: 30 }));
      expect(result.outcome).toBe("proposed");
    }
    expect(await current()).toMatchObject({ retentionAiRunsDays: null });
    // A change of another key still follows the policy, so that the rule is about retention only.
    expect(
      await putConfig(agent, projectId, await edit({ name: "By agent under direct" })),
    ).toMatchObject({ outcome: "applied" });
  });
});
describe("the warning limit", () => {
  it("is part of the document, defaults to 4 hours, and is never later than the overdue limit", async () => {
    await reset();
    expect((await current()).warnHours).toBe(4);
    for (const bad of [0, 721, 1.5, "2"])
      await expect(
        putConfig(writer, projectId, await edit({ warnHours: bad })),
      ).rejects.toBeInstanceOf(ZodError);
    // Later than the overdue limit is refused; the same hour is allowed.
    await expect(
      putConfig(writer, projectId, await edit({ warnHours: 25 })),
    ).rejects.toBeInstanceOf(ZodError);
    expect(await putConfig(writer, projectId, await edit({ warnHours: 24 }))).toMatchObject({
      outcome: "applied",
      diff: [{ pointer: "/warnHours", from: 4, to: 24 }],
    });
    // An overdue limit below the warning limit is refused too.
    await expect(
      putConfig(writer, projectId, await edit({ overdueHours: 12 })),
    ).rejects.toBeInstanceOf(ZodError);
    // What is stored is read as it is, a missing or invalid value as the default, and the warning
    // of a project whose overdue limit is short is cut to it.
    for (const [settings, expected] of [
      [{ warnHours: 6 }, { warnHours: 6, overdueHours: 24 }],
      [{ warnHours: "garbage" }, { warnHours: 4, overdueHours: 24 }],
      [
        { warnHours: 9, overdueHours: 2 },
        { warnHours: 2, overdueHours: 2 },
      ],
      [
        { warnHours: 721, overdueHours: 721 },
        { warnHours: 4, overdueHours: 24 },
      ],
      [
        { warnHours: 0, overdueHours: 1.5 },
        { warnHours: 4, overdueHours: 24 },
      ],
      [{}, { warnHours: 4, overdueHours: 24 }],
    ] as const) {
      await db().update(projects).set({ settings }).where(eq(projects.id, projectId));
      expect(await current()).toMatchObject(expected);
    }
  });
});
describe("projects and changes that do not exist", () => {
  const ghost = randomUUID();
  const ghostManager: Principal = {
    ...manager,
    grants: [{ projectId: ghost, actions: [...manager.grants[0]!.actions] }],
  };
  it("answers not_found", async () => {
    await expect(getConfig(ghostManager, ghost)).rejects.toMatchObject({ code: "not_found" });
    await expect(
      putConfig(ghostManager, ghost, { config: await current(), expectedVersion: 1 }),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(
      decideConfigChange(manager, randomUUID(), { decision: "approve" }),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(listConfigChanges(manager, projectId, "bogus")).rejects.toBeInstanceOf(ZodError);
  });
  it("reads a German project with an outgoing connection from its settings", async () => {
    await reset();
    const connection = randomUUID();
    await db()
      .update(projects)
      .set({
        defaultLanguage: "de",
        settings: { outboundConnectionId: connection, pauseOutgoing: true },
      })
      .where(eq(projects.id, projectId));
    expect((await getConfig(reader, projectId)).config).toMatchObject({
      defaultLanguage: "de",
      outboundConnectionId: connection,
      pauseOutgoing: true,
    });
  });
});
