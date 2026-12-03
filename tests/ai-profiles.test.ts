import { randomUUID } from "node:crypto";
import { inflateSync } from "node:zlib";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { ZodError } from "zod";
import { db, sqlClient } from "../src/server/db";
import {
  aiBudgets,
  aiProfiles,
  aiRuns,
  audit,
  configChanges,
  connections,
  projects,
} from "../src/server/db/schema";
import { listAiProfiles, setAiProfile, testAiProfile } from "../src/server/ai-profiles";
import {
  decideConfigChange,
  getConfig,
  listConfigChanges,
  putConfig,
} from "../src/server/configuration";
import { aiDefaults } from "../src/domain/ai";
import type { Action, Principal } from "../src/domain/permissions";
import type { AiDeps } from "../src/server/ai-run";
import type { Call } from "../src/server/ai-provider";
import { seal } from "../src/server/crypto";
import { env } from "../src/server/env";
const projectId = randomUUID();
const otherProject = randomUUID();
const person = (name: string, kind: "human" | "agent", actions: Action[]): Principal => ({
  id: `${name}-${projectId}`,
  kind,
  active: true,
  owner: false,
  grants: [{ projectId, actions }],
});
const read: Action[] = ["project.read", "config.read"];
const write: Action[] = [...read, "config.write"];
const manager = person("manager", "human", [...write, "config.approve", "integration.manage"]);
const writer = person("writer", "human", write);
const agent = person("agent", "agent", write);
const reader = person("reader", "human", read);
const ids = { first: "", second: "", disabled: "", mail: "", foreign: "" };
async function connection(
  project: string,
  kind: string,
  direction: string,
  status = "ready",
): Promise<string> {
  const [row] = await db()
    .insert(connections)
    .values({ projectId: project, kind, direction, name: `${kind} ${direction}`, status })
    .returning({ id: connections.id });
  return row?.id ?? "";
}
const body = (overrides: Record<string, unknown> = {}) => ({
  expectedVersion: 0,
  connectionId: ids.first,
  model: "model-one",
  ...overrides,
});
const profile = (task = "reply.draft") =>
  listAiProfiles(manager, projectId).then((entries) =>
    entries.find((entry) => entry.task === task),
  );
async function setPolicy(policy: "review" | "direct") {
  const current = await getConfig(manager, projectId);
  if (current.config.approvalPolicy !== policy)
    await putConfig(manager, projectId, {
      config: { ...current.config, approvalPolicy: policy },
      expectedVersion: current.version,
    });
}
async function reset() {
  await db().delete(configChanges).where(eq(configChanges.projectId, projectId));
  await db().delete(audit).where(eq(audit.projectId, projectId));
  await db().delete(aiRuns).where(eq(aiRuns.projectId, projectId));
  await db().delete(aiBudgets).where(eq(aiBudgets.projectId, projectId));
  await db().delete(aiProfiles).where(eq(aiProfiles.projectId, projectId));
  await setPolicy("review");
}
beforeAll(async () => {
  await migrate(db(), { migrationsFolder: "drizzle" });
  await db()
    .insert(projects)
    .values([
      { id: projectId, name: "Profiles", slug: `prof-${projectId}` },
      { id: otherProject, name: "Other", slug: `prof-${otherProject}` },
    ]);
  ids.first = await connection(projectId, "anthropic", "ai");
  ids.second = await connection(projectId, "openai", "ai");
  ids.disabled = await connection(projectId, "google", "ai", "disabled");
  ids.mail = await connection(projectId, "smtp", "outbound");
  ids.foreign = await connection(otherProject, "anthropic", "ai");
});
afterAll(async () => {
  await db().delete(configChanges).where(eq(configChanges.projectId, projectId));
  await db().delete(audit).where(eq(audit.projectId, projectId));
  await db().delete(aiRuns).where(eq(aiRuns.projectId, projectId));
  await db().delete(aiBudgets).where(eq(aiBudgets.projectId, projectId));
  await db().delete(projects).where(eq(projects.id, projectId));
  await db().delete(projects).where(eq(projects.id, otherProject));
  await sqlClient().end();
});
beforeEach(reset);
const refusal = async (promise: Promise<unknown>) => {
  const error = await promise.catch((e: unknown) => e);
  expect(error).toBeInstanceOf(ZodError);
  return (error as ZodError).issues.map((issue) => `${issue.path.join("/")}: ${issue.message}`);
};
describe("reading the profiles", () => {
  it("lists every task, with version 0 and the defaults where none was set", async () => {
    const listed = await listAiProfiles(reader, projectId);
    expect(
      listed.map((entry) => {
        expect(entry.lastTest).toBeNull();
        return Object.fromEntries(Object.entries(entry).filter(([key]) => key !== "lastTest"));
      }),
    ).toEqual([
      {
        task: "reply.draft",
        version: 0,
        connectionId: null,
        model: null,
        fallbackConnectionId: null,
        fallbackModel: null,
        enabled: false,
        ...aiDefaults,
      },
      {
        task: "note.draft",
        version: 0,
        connectionId: null,
        model: null,
        fallbackConnectionId: null,
        fallbackModel: null,
        enabled: false,
        ...aiDefaults,
      },
      {
        task: "image.read",
        version: 0,
        connectionId: null,
        model: null,
        fallbackConnectionId: null,
        fallbackModel: null,
        enabled: false,
        ...aiDefaults,
      },
      {
        task: "agent.respond",
        version: 0,
        connectionId: null,
        model: null,
        fallbackConnectionId: null,
        fallbackModel: null,
        enabled: false,
        ...aiDefaults,
      },
      {
        task: "intake.extract",
        version: 0,
        connectionId: null,
        model: null,
        fallbackConnectionId: null,
        fallbackModel: null,
        enabled: false,
        ...aiDefaults,
      },
      {
        task: "intake.junk",
        version: 0,
        connectionId: null,
        model: null,
        fallbackConnectionId: null,
        fallbackModel: null,
        enabled: false,
        ...aiDefaults,
      },
      {
        task: "message.translate",
        version: 0,
        connectionId: null,
        model: null,
        fallbackConnectionId: null,
        fallbackModel: null,
        enabled: false,
        ...aiDefaults,
      },
      {
        task: "template.translate",
        version: 0,
        connectionId: null,
        model: null,
        fallbackConnectionId: null,
        fallbackModel: null,
        enabled: false,
        ...aiDefaults,
      },
    ]);
  });
  it("needs config.read and shows nothing of another project", async () => {
    await expect(listAiProfiles({ ...reader, grants: [] }, projectId)).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(
      listAiProfiles(
        { ...reader, grants: [{ projectId: otherProject, actions: read }] },
        projectId,
      ),
    ).rejects.toMatchObject({ code: "not_found" });
  });
});
describe("testing a saved profile", () => {
  it("records the exact saved profile snapshot and never calls a provider while the profile is off", async () => {
    await setAiProfile(writer, projectId, "image.read", body({ model: "vision-model" }));
    const generator = vi.fn((..._args: Parameters<NonNullable<AiDeps["generate"]>>) =>
      Promise.reject(new Error("a disabled profile must never call a provider")),
    );
    const result = await testAiProfile(writer, projectId, "image.read", { generate: generator });
    expect(result).toMatchObject({
      status: "failed",
      code: "ai_disabled",
      profileVersion: 1,
      profileModel: "vision-model",
      profileConnectionId: ids.first,
    });
    expect(generator).not.toHaveBeenCalled();
    expect(await profile("image.read")).toMatchObject({
      lastTest: {
        status: "failed",
        code: "ai_disabled",
        profileVersion: 1,
        profileModel: "vision-model",
        profileConnectionId: ids.first,
      },
    });
  });
  it("requires a human with config.write", async () => {
    await expect(testAiProfile(reader, projectId, "image.read")).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(testAiProfile(agent, projectId, "image.read")).rejects.toMatchObject({
      code: "forbidden",
    });
  });
  it("tests image reading with the built-in red PNG and marks its result stale after a model change", async () => {
    const [provider] = await db()
      .select({ secretCiphertext: connections.secretCiphertext })
      .from(connections)
      .where(eq(connections.id, ids.first));
    const ciphertext = seal(JSON.stringify({ apiKey: "synthetic-test-key" }), env().ENCRYPTION_KEY);
    await db()
      .update(connections)
      .set({ secretCiphertext: ciphertext })
      .where(eq(connections.id, ids.first));
    try {
      await setAiProfile(
        manager,
        projectId,
        "image.read",
        body({ model: "vision-model", enabled: true }),
      );
      const calls: Call[] = [];
      const generate: NonNullable<AiDeps["generate"]> = (call) => {
        calls.push(call);
        return Promise.resolve({
          text: "red",
          finishReason: "stop",
          usage: { inputTokens: 20, outputTokens: 1, totalTokens: 21 },
        });
      };
      const result = await testAiProfile(manager, projectId, "image.read", { generate });
      expect(result).toMatchObject({
        status: "succeeded",
        code: null,
        profileVersion: 1,
        profileModel: "vision-model",
        profileConnectionId: ids.first,
        model: "vision-model",
      });
      expect(calls).toHaveLength(1);
      const call = calls[0];
      if (!call) throw new Error("The fake model was not called");
      expect(call.maxOutputTokens).toBe(64);
      expect(call.tools).toBeUndefined();
      expect(call.system).toContain("synthetic vision check");
      expect(call.prompt).toBe("Name the colour of the attached uniform square.");
      expect(call.files).toHaveLength(1);
      const image = call.files?.[0];
      if (!image) throw new Error("The synthetic image was not attached");
      expect(image.mediaType).toBe("image/png");
      const png = Buffer.from(image.data);
      expect(png.subarray(1, 4).toString("ascii")).toBe("PNG");
      expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([8, 8]);
      const compressed: Buffer[] = [];
      let offset = 8;
      while (offset < png.length) {
        const length = png.readUInt32BE(offset);
        const kind = png.toString("ascii", offset + 4, offset + 8);
        if (kind === "IDAT") compressed.push(png.subarray(offset + 8, offset + 8 + length));
        offset += length + 12;
      }
      const pixels = inflateSync(Buffer.concat(compressed));
      expect(pixels).toHaveLength(200);
      for (let y = 0; y < 8; y += 1) {
        expect(pixels[y * 25]).toBe(0);
        for (let x = 0; x < 8; x += 1)
          expect(Array.from(pixels.subarray(y * 25 + 1 + x * 3, y * 25 + 4 + x * 3))).toEqual([
            255, 0, 0,
          ]);
      }
      expect(await profile("image.read")).toMatchObject({
        lastTest: { status: "succeeded", profileVersion: 1, profileModel: "vision-model" },
      });

      await setAiProfile(
        manager,
        projectId,
        "image.read",
        body({ expectedVersion: 1, model: "vision-model-next", enabled: true }),
      );
      expect(await profile("image.read")).toMatchObject({
        version: 2,
        model: "vision-model-next",
        lastTest: {
          status: "succeeded",
          profileVersion: 1,
          profileModel: "vision-model",
          profileConnectionId: ids.first,
        },
      });
    } finally {
      await db()
        .update(connections)
        .set({ secretCiphertext: provider?.secretCiphertext ?? null })
        .where(eq(connections.id, ids.first));
    }
  });
});
describe("setting a profile that is off", () => {
  it("is applied for a person with config.write, raises the version and says what changed", async () => {
    const created = await setAiProfile(writer, projectId, "reply.draft", body());
    expect(created).toMatchObject({ outcome: "applied", target: "reply.draft", version: 1 });
    expect(created.diff.map((entry) => entry.pointer).sort()).toEqual(
      [
        "connectionId",
        "dailyTokenBudget",
        "enabled",
        "fallbackConnectionId",
        "fallbackModel",
        "maxOutputTokens",
        "model",
        "timeoutSeconds",
      ].map((field) => `/aiProfiles/reply.draft/${field}`),
    );
    expect(await profile()).toMatchObject({
      version: 1,
      connectionId: ids.first,
      model: "model-one",
      enabled: false,
      ...aiDefaults,
    });
    // The same again changes nothing; a change raises the version.
    expect(
      await setAiProfile(writer, projectId, "reply.draft", body({ expectedVersion: 1 })),
    ).toMatchObject({
      outcome: "unchanged",
    });
    const changed = await setAiProfile(
      writer,
      projectId,
      "reply.draft",
      body({ expectedVersion: 1, model: "model-two", timeoutSeconds: 30, dailyTokenBudget: 5000 }),
    );
    expect(changed).toMatchObject({ outcome: "applied", version: 2 });
    expect(changed.diff.map((entry) => entry.pointer)).toEqual([
      "/aiProfiles/reply.draft/model",
      "/aiProfiles/reply.draft/timeoutSeconds",
      "/aiProfiles/reply.draft/dailyTokenBudget",
    ]);
    // The other task is untouched.
    expect(await profile("note.draft")).toMatchObject({ version: 0, connectionId: null });
  });
  it("refuses a stale version, also for the first write", async () => {
    await expect(
      setAiProfile(writer, projectId, "reply.draft", body({ expectedVersion: 3 })),
    ).rejects.toMatchObject({
      code: "stale_version",
    });
    await setAiProfile(writer, projectId, "reply.draft", body());
    await expect(setAiProfile(writer, projectId, "reply.draft", body())).rejects.toMatchObject({
      code: "stale_version",
    });
  });
  it("names the field that is wrong", async () => {
    expect(await refusal(setAiProfile(writer, projectId, "translate", body()))).toEqual([
      "task: One of reply.draft, note.draft, image.read, agent.respond, intake.extract, intake.junk, message.translate, template.translate",
    ]);
    expect(
      await refusal(setAiProfile(writer, projectId, "reply.draft", body({ model: "bad model!" }))),
    ).toEqual(["model: A model name has letters, digits and . _ : / -"]);
    for (const [field, value] of [
      ["timeoutSeconds", 0],
      ["timeoutSeconds", 301],
      ["maxOutputTokens", 16_001],
      ["dailyTokenBudget", 0],
    ] as const)
      expect(
        (
          await refusal(setAiProfile(writer, projectId, "reply.draft", body({ [field]: value })))
        )[0],
      ).toContain(field);
    expect(
      await refusal(setAiProfile(writer, projectId, "reply.draft", body({ extra: true }))),
    ).toHaveLength(1);
  });
  it("accepts only an enabled connection to a model provider of the project, and says which field", async () => {
    const wrong = [
      [ids.foreign, "Not a connection to a model provider of this project"],
      [ids.mail, "Not a connection to a model provider of this project"],
      [randomUUID(), "Not a connection to a model provider of this project"],
      [ids.disabled, "This connection is disabled"],
    ] as const;
    for (const [connectionId, message] of wrong)
      expect(
        await refusal(setAiProfile(writer, projectId, "reply.draft", body({ connectionId }))),
      ).toEqual([`connectionId: ${message}`]);
    expect(await profile()).toMatchObject({ version: 0 });
  });
  it("needs config.write, and config.read to see it at all", async () => {
    await expect(setAiProfile(reader, projectId, "reply.draft", body())).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(
      setAiProfile({ ...writer, grants: [] }, projectId, "reply.draft", body()),
    ).rejects.toMatchObject({ code: "not_found" });
  });
  it("is proposed by an agent under the review policy, and applied by one under direct", async () => {
    const proposed = await setAiProfile(agent, projectId, "reply.draft", body());
    expect(proposed).toMatchObject({ outcome: "proposed" });
    expect(await profile()).toMatchObject({ version: 0 });
    await setPolicy("direct");
    expect(await setAiProfile(agent, projectId, "reply.draft", body())).toMatchObject({
      outcome: "applied",
      version: 1,
    });
  });
});
describe("switching a profile on", () => {
  it("is applied at once only by a person with config.approve", async () => {
    expect(
      await setAiProfile(manager, projectId, "reply.draft", body({ enabled: true })),
    ).toMatchObject({
      outcome: "applied",
      version: 1,
    });
    expect(await profile()).toMatchObject({ enabled: true });
  });
  it("is a proposal for a person without config.approve, under every policy", async () => {
    for (const policy of ["review", "direct"] as const) {
      await reset();
      await setPolicy(policy);
      const answer = await setAiProfile(writer, projectId, "reply.draft", body({ enabled: true }));
      expect(answer, policy).toMatchObject({ outcome: "proposed" });
      expect(await profile(), policy).toMatchObject({ version: 0, enabled: false });
    }
  });
  it("is a proposal for an agent, also under direct, and a person decides", async () => {
    await setPolicy("direct");
    const proposed = await setAiProfile(agent, projectId, "reply.draft", body({ enabled: true }));
    expect(proposed).toMatchObject({ outcome: "proposed" });
    expect(await profile()).toMatchObject({ enabled: false });
    // An agent cannot decide, a person without the right cannot, one with it can.
    await expect(
      decideConfigChange(agent, proposed.changeId ?? "", { decision: "approve" }),
    ).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(
      decideConfigChange(writer, proposed.changeId ?? "", { decision: "approve" }),
    ).rejects.toMatchObject({
      code: "forbidden",
    });
    await decideConfigChange(manager, proposed.changeId ?? "", { decision: "approve" });
    expect(await profile()).toMatchObject({ enabled: true, version: 1, connectionId: ids.first });
  });
  it("is checked as a proposal says: a stale one is superseded and one for a connection that is gone is refused", async () => {
    const stale = await setAiProfile(agent, projectId, "reply.draft", body({ enabled: true }));
    await setAiProfile(writer, projectId, "reply.draft", body({ model: "newer" }));
    await expect(
      decideConfigChange(manager, stale.changeId ?? "", { decision: "approve" }),
    ).rejects.toMatchObject({
      code: "stale_version",
    });
    expect(
      (await listConfigChanges(manager, projectId, "superseded")).map((entry) => entry.id),
    ).toContain(stale.changeId);
    expect(await profile()).toMatchObject({ enabled: false, model: "newer" });
    const lost = await connection(projectId, "anthropic", "ai");
    const proposal = await setAiProfile(
      agent,
      projectId,
      "reply.draft",
      body({ expectedVersion: 1, connectionId: lost, enabled: true }),
    );
    await db().update(connections).set({ status: "disabled" }).where(eq(connections.id, lost));
    expect(
      await refusal(decideConfigChange(manager, proposal.changeId ?? "", { decision: "approve" })),
    ).toEqual(["connectionId: This connection is disabled"]);
    expect(await profile()).toMatchObject({ enabled: false });
  });
  it("is reported by a check that writes nothing, as applied for a person who may approve and as a proposal for others", async () => {
    expect(
      await setAiProfile(manager, projectId, "reply.draft", body({ enabled: true }), {
        validate: true,
      }),
    ).toMatchObject({ outcome: "applied", validated: true, changeId: null });
    expect(
      await setAiProfile(writer, projectId, "reply.draft", body({ enabled: true }), {
        validate: true,
      }),
    ).toMatchObject({ outcome: "proposed", validated: true, changeId: null });
    expect(await profile()).toMatchObject({ version: 0 });
    expect(
      await db().select().from(configChanges).where(eq(configChanges.projectId, projectId)),
    ).toHaveLength(0);
  });
});
describe("a profile that is on", () => {
  beforeEach(async () => {
    await setAiProfile(manager, projectId, "reply.draft", body({ enabled: true }));
  });
  it("cannot be pointed at another provider except by a person who may approve", async () => {
    await setPolicy("direct");
    const change = body({ expectedVersion: 1, connectionId: ids.second, enabled: true });
    expect(await setAiProfile(agent, projectId, "reply.draft", change)).toMatchObject({
      outcome: "proposed",
    });
    expect(await setAiProfile(writer, projectId, "reply.draft", change)).toMatchObject({
      outcome: "proposed",
    });
    expect(await profile()).toMatchObject({ connectionId: ids.first });
    expect(await setAiProfile(manager, projectId, "reply.draft", change)).toMatchObject({
      outcome: "applied",
      version: 2,
    });
    expect(await profile()).toMatchObject({ connectionId: ids.second, enabled: true });
  });
  it("follows the approval policy for the model and the limits, which send nothing elsewhere", async () => {
    const tuned = body({
      expectedVersion: 1,
      enabled: true,
      model: "model-two",
      dailyTokenBudget: 1000,
    });
    expect(await setAiProfile(agent, projectId, "reply.draft", tuned)).toMatchObject({
      outcome: "proposed",
    });
    await setPolicy("direct");
    expect(await setAiProfile(agent, projectId, "reply.draft", tuned)).toMatchObject({
      outcome: "applied",
      version: 2,
    });
    expect(await profile()).toMatchObject({
      model: "model-two",
      dailyTokenBudget: 1000,
      enabled: true,
    });
  });
  it("can be switched off by anyone who may write, and then needs approval to be switched on again", async () => {
    expect(
      await setAiProfile(
        writer,
        projectId,
        "reply.draft",
        body({ expectedVersion: 1, enabled: false }),
      ),
    ).toMatchObject({ outcome: "applied", version: 2 });
    expect(await profile()).toMatchObject({ enabled: false });
    expect(
      await setAiProfile(
        writer,
        projectId,
        "reply.draft",
        body({ expectedVersion: 2, enabled: true }),
      ),
    ).toMatchObject({ outcome: "proposed" });
    expect(
      await setAiProfile(
        agent,
        projectId,
        "reply.draft",
        body({ expectedVersion: 1, enabled: false }),
      ).catch((e: unknown) => e),
    ).toMatchObject({ code: "stale_version" });
  });
});
describe("the fallback model", () => {
  const withFallback = (overrides: Record<string, unknown> = {}) =>
    body({ fallbackConnectionId: ids.second, fallbackModel: "model-two", ...overrides });
  it("is named with its connection and its model together, or not at all", async () => {
    for (const overrides of [{ fallbackConnectionId: ids.second }, { fallbackModel: "model-two" }])
      expect(
        await refusal(setAiProfile(writer, projectId, "reply.draft", body(overrides))),
        JSON.stringify(overrides),
      ).toEqual([
        "fallbackModel: Name the connection and the model of the fallback together, or neither",
      ]);
    expect(
      await refusal(
        setAiProfile(
          writer,
          projectId,
          "reply.draft",
          withFallback({ fallbackModel: "bad model!" }),
        ),
      ),
    ).toEqual(["fallbackModel: A model name has letters, digits and . _ : / -"]);
  });
  it("accepts only an enabled connection to a model provider of the project, and says which field", async () => {
    for (const [fallbackConnectionId, message] of [
      [ids.foreign, "Not a connection to a model provider of this project"],
      [ids.mail, "Not a connection to a model provider of this project"],
      [randomUUID(), "Not a connection to a model provider of this project"],
      [ids.disabled, "This connection is disabled"],
    ] as const)
      expect(
        await refusal(
          setAiProfile(writer, projectId, "reply.draft", withFallback({ fallbackConnectionId })),
        ),
        fallbackConnectionId,
      ).toEqual([`fallbackConnectionId: ${message}`]);
    expect(await profile()).toMatchObject({ version: 0, fallbackConnectionId: null });
  });
  it("is refused at once for a proposal as well, not only when it is decided", async () => {
    await setAiProfile(manager, projectId, "reply.draft", body({ enabled: true }));
    for (const fallbackConnectionId of [ids.disabled, ids.foreign, ids.mail])
      expect(
        await refusal(
          setAiProfile(
            agent,
            projectId,
            "reply.draft",
            withFallback({ expectedVersion: 1, enabled: true, fallbackConnectionId }),
          ),
        ),
        fallbackConnectionId,
      ).toHaveLength(1);
    expect(await listConfigChanges(manager, projectId, "pending")).toHaveLength(0);
  });
  it("is set on a profile that is off by a person who may write, and shown in the diff and the list", async () => {
    const created = await setAiProfile(writer, projectId, "reply.draft", withFallback());
    expect(created).toMatchObject({ outcome: "applied", version: 1 });
    expect(await profile()).toMatchObject({
      fallbackConnectionId: ids.second,
      fallbackModel: "model-two",
    });
    const cleared = await setAiProfile(
      writer,
      projectId,
      "reply.draft",
      body({ expectedVersion: 1, fallbackConnectionId: null, fallbackModel: null }),
    );
    expect(cleared.diff.map((entry) => entry.pointer)).toEqual([
      "/aiProfiles/reply.draft/fallbackConnectionId",
      "/aiProfiles/reply.draft/fallbackModel",
    ]);
    expect(await profile()).toMatchObject({ fallbackConnectionId: null, fallbackModel: null });
  });
  it("needs approval on a profile that is on when it names another connection, and not when it only names another model or is removed", async () => {
    await setPolicy("direct");
    await setAiProfile(manager, projectId, "reply.draft", body({ enabled: true }));
    const named = withFallback({ expectedVersion: 1, enabled: true });
    expect(await setAiProfile(agent, projectId, "reply.draft", named)).toMatchObject({
      outcome: "proposed",
    });
    expect(await setAiProfile(writer, projectId, "reply.draft", named)).toMatchObject({
      outcome: "proposed",
    });
    expect(await profile()).toMatchObject({ fallbackConnectionId: null });
    expect(await setAiProfile(manager, projectId, "reply.draft", named)).toMatchObject({
      outcome: "applied",
      version: 2,
    });
    // The same connection with another model sends content to the same place.
    expect(
      await setAiProfile(
        agent,
        projectId,
        "reply.draft",
        withFallback({ expectedVersion: 2, enabled: true, fallbackModel: "model-three" }),
      ),
    ).toMatchObject({ outcome: "applied", version: 3 });
    // Another connection is another place.
    const third = await connection(projectId, "google", "ai");
    expect(
      await setAiProfile(
        agent,
        projectId,
        "reply.draft",
        withFallback({ expectedVersion: 3, enabled: true, fallbackConnectionId: third }),
      ),
    ).toMatchObject({ outcome: "proposed" });
    // Taking it away sends nothing anywhere.
    expect(
      await setAiProfile(
        agent,
        projectId,
        "reply.draft",
        body({
          expectedVersion: 3,
          enabled: true,
          fallbackConnectionId: null,
          fallbackModel: null,
        }),
      ),
    ).toMatchObject({ outcome: "applied", version: 4 });
    expect(await profile()).toMatchObject({ fallbackConnectionId: null, fallbackModel: null });
  });
  it("is checked again when a proposal is decided", async () => {
    const lost = await connection(projectId, "openai", "ai");
    await setAiProfile(manager, projectId, "reply.draft", body({ enabled: true }));
    const proposal = await setAiProfile(
      agent,
      projectId,
      "reply.draft",
      withFallback({ expectedVersion: 1, enabled: true, fallbackConnectionId: lost }),
    );
    expect(proposal).toMatchObject({ outcome: "proposed" });
    await db().update(connections).set({ status: "disabled" }).where(eq(connections.id, lost));
    expect(
      await refusal(decideConfigChange(manager, proposal.changeId ?? "", { decision: "approve" })),
    ).toEqual(["fallbackConnectionId: This connection is disabled"]);
    expect(await profile()).toMatchObject({ fallbackConnectionId: null });
    // A proposal that is approved carries the fallback with it.
    const good = await setAiProfile(
      agent,
      projectId,
      "reply.draft",
      withFallback({ expectedVersion: 1, enabled: true }),
    );
    await decideConfigChange(manager, good.changeId ?? "", { decision: "approve" });
    expect(await profile()).toMatchObject({
      fallbackConnectionId: ids.second,
      fallbackModel: "model-two",
    });
  });
});
describe("records of a change", () => {
  it("keeps each change in the audit, and a repeated request has the effect of one", async () => {
    const key = randomUUID();
    const first = await setAiProfile(
      writer,
      projectId,
      "reply.draft",
      body({ idempotencyKey: key }),
    );
    const again = await setAiProfile(
      writer,
      projectId,
      "reply.draft",
      body({ idempotencyKey: key }),
    );
    expect(again).toMatchObject({ outcome: "applied", changeId: first.changeId, version: 1 });
    await expect(
      setAiProfile(manager, projectId, "reply.draft", body({ idempotencyKey: key })),
    ).rejects.toMatchObject({ code: "idempotency_conflict" });
    const entries = await db().select().from(audit).where(eq(audit.projectId, projectId));
    const sets = entries.filter((entry) => entry.action === "ai_profile.set");
    expect(sets).toHaveLength(1);
    expect(sets[0]).toMatchObject({ actorId: writer.id, targetId: "reply.draft" });
    expect(sets[0]?.detail).toMatchObject({ enabled: false });
    const proposed = await setAiProfile(
      agent,
      projectId,
      "reply.draft",
      body({ expectedVersion: 1, model: "x", enabled: true }),
    );
    const kept = await listConfigChanges(manager, projectId, "pending");
    expect(kept.find((entry) => entry.id === proposed.changeId)).toMatchObject({
      kind: "ai_profile.set",
      target: "reply.draft",
      proposedBy: agent.id,
    });
  });
});
