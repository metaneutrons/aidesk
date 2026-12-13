import { and, desc, eq } from "drizzle-orm";
import { z, ZodError } from "zod";
import { aiDefaults, aiProfileWrite, aiTasks, isAiTask, type AiTask } from "../domain/ai";
import type { ConfigDiffEntry } from "../domain/configuration";
import { permits, type Principal } from "../domain/permissions";
import { submitChange, type ChangeOutcome, type Tx } from "./changes";
import { db } from "./db";
import { aiProfiles, audit, connections } from "./db/schema";
import { DomainError } from "./errors";
import { runAiTask, type AiDeps } from "./ai-run";
const id = z.uuid();
const redSquarePng =
  "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP4z8CAFWEXHbQSACj/P8Fu7N9hAAAAAElFTkSuQmCC";
type Row = typeof aiProfiles.$inferSelect;
function readable(principal: Principal, project: string): void {
  if (!permits(principal, project, "config.read")) throw new DomainError("not_found", 404);
}
function invalid(path: string[], message: string): never {
  throw new ZodError([{ code: "custom", path, message }]);
}
function parseTask(value: string): AiTask {
  if (!isAiTask(value)) invalid(["task"], `One of ${aiTasks.join(", ")}`);
  return value;
}
// The profile of every task of the product: the one that was set, or version 0 with
// the defaults and no connection or model.
export async function listAiProfiles(principal: Principal, projectId: string) {
  const project = id.parse(projectId);
  readable(principal, project);
  const [rows, tests] = await Promise.all([
    db().select().from(aiProfiles).where(eq(aiProfiles.projectId, project)),
    db()
      .selectDistinctOn([audit.targetId], {
        task: audit.targetId,
        detail: audit.detail,
        createdAt: audit.createdAt,
      })
      .from(audit)
      .where(and(eq(audit.projectId, project), eq(audit.action, "ai_profile.test")))
      .orderBy(audit.targetId, desc(audit.createdAt)),
  ]);
  const lastTests = new Map<
    AiTask,
    {
      status: "succeeded" | "failed";
      code: string | null;
      createdAt: string;
      profileVersion: number;
      profileModel: string | null;
      profileConnectionId: string | null;
      model: string | null;
    }
  >();
  for (const row of tests) {
    if (!row.task || !isAiTask(row.task) || lastTests.has(row.task)) continue;
    lastTests.set(row.task, {
      status: row.detail.status === "succeeded" ? "succeeded" : "failed",
      code: typeof row.detail.code === "string" ? row.detail.code : null,
      createdAt: row.createdAt.toISOString(),
      profileVersion: typeof row.detail.profileVersion === "number" ? row.detail.profileVersion : 0,
      profileModel: typeof row.detail.profileModel === "string" ? row.detail.profileModel : null,
      profileConnectionId:
        typeof row.detail.profileConnectionId === "string" ? row.detail.profileConnectionId : null,
      model: typeof row.detail.model === "string" ? row.detail.model : null,
    });
  }
  return aiTasks.map((task) => {
    const row = rows.find((entry) => entry.task === task);
    return {
      task,
      version: row?.version ?? 0,
      connectionId: row?.connectionId ?? null,
      model: row?.model ?? null,
      fallbackConnectionId: row?.fallbackConnectionId ?? null,
      fallbackModel: row?.fallbackModel ?? null,
      timeoutSeconds: row?.timeoutSeconds ?? aiDefaults.timeoutSeconds,
      maxOutputTokens: row?.maxOutputTokens ?? aiDefaults.maxOutputTokens,
      dailyTokenBudget: row?.dailyTokenBudget ?? aiDefaults.dailyTokenBudget,
      enabled: row?.enabled ?? false,
      lastTest: lastTests.get(task) ?? null,
    };
  });
}

// An explicit, administrator-started check of one saved task profile. The
// provider receives only a fixed synthetic prompt; it cannot send mail, change
// tickets, call tools, or start another product action.
export async function testAiProfile(
  principal: Principal,
  projectId: string,
  taskName: string,
  deps: AiDeps = {},
) {
  const project = id.parse(projectId);
  readable(principal, project);
  if (
    principal.kind !== "human" ||
    principal.deviceId ||
    !permits(principal, project, "config.write")
  )
    throw new DomainError("forbidden", 403);
  const task = parseTask(taskName);
  let usedProfile: { version: number; connectionId: string | null; model: string | null } = {
    version: 0,
    connectionId: null,
    model: null,
  };
  const visionTest = task === "image.read";
  const outcome = await runAiTask(
    {
      projectId: project,
      task,
      system: visionTest
        ? "This is an explicit synthetic vision check. Do not send messages, change records, use tools, or perform any product action. The attached picture is a uniform solid square. Return exactly one word naming its colour."
        : [
            `This is an explicit synthetic model invocation check for the ${task} profile.`,
            "Do not send messages, change records, use tools, or perform any product action.",
            "Return exactly: PostAIngang test OK",
          ].join(" "),
      prompt: visionTest
        ? "Name the colour of the attached uniform square."
        : "Return the exact confirmation requested in the system message.",
      ...(visionTest
        ? { files: [{ mediaType: "image/png", data: Buffer.from(redSquarePng, "base64") }] }
        : {}),
      maxOutputTokens: 64,
      actor: { id: principal.id, kind: "human" },
    },
    {
      ...deps,
      profileSnapshot: (profile) => {
        usedProfile = profile;
        deps.profileSnapshot?.(profile);
      },
    },
  );
  const succeeded =
    outcome.ok &&
    (visionTest
      ? outcome.text.trim().toLowerCase() === "red"
      : outcome.text.trim() === "PostAIngang test OK");
  const status = succeeded ? "succeeded" : "failed";
  const code = outcome.ok ? (succeeded ? null : "unexpected_response") : outcome.code;
  await db()
    .insert(audit)
    .values({
      projectId: project,
      actorId: principal.id,
      action: "ai_profile.test",
      targetId: task,
      detail: {
        status,
        code,
        runId: outcome.runId,
        model: outcome.ok ? outcome.model : null,
        profileVersion: usedProfile.version,
        profileModel: usedProfile.model,
        profileConnectionId: usedProfile.connectionId,
      },
    });
  return {
    status,
    code,
    runId: outcome.runId,
    model: outcome.ok ? outcome.model : null,
    profileVersion: usedProfile.version,
    profileModel: usedProfile.model,
    profileConnectionId: usedProfile.connectionId,
  };
}
// A profile may name only a connection to a model provider of its own project that
// is not disabled. Checked when the change is made and again when a proposal is
// decided, since the connection can have changed in between.
async function checkConnection(
  tx: Tx,
  project: string,
  connectionId: string,
  path: string[] = ["connectionId"],
): Promise<void> {
  const [connection] = await tx
    .select({ direction: connections.direction, status: connections.status })
    .from(connections)
    .where(and(eq(connections.id, connectionId), eq(connections.projectId, project)));
  if (connection?.direction !== "ai")
    invalid(path, "Not a connection to a model provider of this project");
  if (connection.status === "disabled") invalid(path, "This connection is disabled");
}
const fields = [
  "connectionId",
  "model",
  "fallbackConnectionId",
  "fallbackModel",
  "timeoutSeconds",
  "maxOutputTokens",
  "dailyTokenBudget",
  "enabled",
] as const;
export async function setAiProfile(
  principal: Principal,
  projectId: string,
  taskName: string,
  input: unknown,
  options: { validate?: boolean } = {},
): Promise<ChangeOutcome> {
  const project = id.parse(projectId);
  readable(principal, project);
  if (!permits(principal, project, "config.write")) throw new DomainError("forbidden", 403);
  const task = parseTask(taskName);
  const request = aiProfileWrite.parse(input);
  return submitChange(
    principal,
    project,
    {
      kind: "ai_profile.set",
      idempotencyKey: request.idempotencyKey,
      prepare: async (tx) => {
        const [row] = await tx
          .select()
          .from(aiProfiles)
          .where(and(eq(aiProfiles.projectId, project), eq(aiProfiles.task, task)))
          .for("update");
        if (request.expectedVersion !== (row?.version ?? 0))
          throw new DomainError("stale_version", 409);
        await checkConnection(tx, project, request.connectionId);
        if (request.fallbackConnectionId)
          await checkConnection(tx, project, request.fallbackConnectionId, [
            "fallbackConnectionId",
          ]);
        const payload = {
          task,
          connectionId: request.connectionId,
          model: request.model,
          fallbackConnectionId: request.fallbackConnectionId,
          fallbackModel: request.fallbackModel,
          timeoutSeconds: request.timeoutSeconds,
          maxOutputTokens: request.maxOutputTokens,
          dailyTokenBudget: request.dailyTokenBudget,
          enabled: request.enabled,
        };
        const diff: ConfigDiffEntry[] = fields
          .filter((field) => row?.[field] !== payload[field])
          .map((field) => ({
            pointer: `/aiProfiles/${task}/${field}`,
            from: row?.[field] ?? null,
            to: payload[field],
          }));
        // Switching a profile on, or pointing a profile that is on at another
        // provider, decides where ticket content goes. Only a person who may
        // approve applies that; everyone else proposes it, also under `direct`.
        // A fallback at another provider decides where content goes as well.
        const approval =
          request.enabled &&
          (!row?.enabled ||
            row.connectionId !== request.connectionId ||
            (request.fallbackConnectionId !== null &&
              row.fallbackConnectionId !== request.fallbackConnectionId));
        return {
          target: task,
          version: row?.version ?? 0,
          payload,
          diff,
          approval,
        };
      },
      apply: (tx, change) =>
        applyAiProfilePayload(tx, project, change.payload, principal.id, change.diff),
    },
    options,
  );
}
// Whether a proposal was made on a version of the profile that has been replaced.
export async function aiProfileProposalStale(
  tx: Tx,
  project: string,
  target: string | null,
  baseVersion: number,
): Promise<boolean> {
  const [row] = await tx
    .select({ version: aiProfiles.version })
    .from(aiProfiles)
    .where(and(eq(aiProfiles.projectId, project), eq(aiProfiles.task, target ?? "")))
    .for("update");
  return (row?.version ?? 0) !== baseVersion;
}
export async function applyAiProfilePayload(
  tx: Tx,
  project: string,
  payload: Record<string, unknown>,
  actor: string,
  diff: ConfigDiffEntry[],
): Promise<{ target: string; version: number }> {
  const task = parseTask(String(payload.task));
  const values = {
    connectionId: String(payload.connectionId),
    model: String(payload.model),
    fallbackConnectionId:
      typeof payload.fallbackConnectionId === "string" ? payload.fallbackConnectionId : null,
    fallbackModel: typeof payload.fallbackModel === "string" ? payload.fallbackModel : null,
    timeoutSeconds: Number(payload.timeoutSeconds),
    maxOutputTokens: Number(payload.maxOutputTokens),
    dailyTokenBudget: Number(payload.dailyTokenBudget),
    enabled: payload.enabled === true,
  };
  await checkConnection(tx, project, values.connectionId);
  if (values.fallbackConnectionId)
    await checkConnection(tx, project, values.fallbackConnectionId, ["fallbackConnectionId"]);
  const [current]: (Row | undefined)[] = await tx
    .select()
    .from(aiProfiles)
    .where(and(eq(aiProfiles.projectId, project), eq(aiProfiles.task, task)))
    .for("update");
  const [saved] = current
    ? await tx
        .update(aiProfiles)
        .set({ ...values, version: current.version + 1, updatedAt: new Date() })
        .where(eq(aiProfiles.id, current.id))
        .returning({ version: aiProfiles.version })
    : await tx
        .insert(aiProfiles)
        .values({ projectId: project, task, ...values })
        .returning({ version: aiProfiles.version });
  if (!saved) throw new DomainError("conflict", 409);
  await tx.insert(audit).values({
    projectId: project,
    actorId: actor,
    action: "ai_profile.set",
    targetId: task,
    detail: { enabled: values.enabled, diff },
  });
  return { target: task, version: saved.version };
}
