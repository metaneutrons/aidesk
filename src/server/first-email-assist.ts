import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { assistLimits, assistSystem } from "../domain/assist";
import { detectGermanRegister, spokenLanguageName } from "../domain/language";
import {
  assistMetadata,
  draftVersion,
  rewriteOptions,
  rewriteSource,
} from "../domain/operator-assist";
import { outboundMailLimits } from "../domain/outbound-mail";
import type { Principal } from "../domain/permissions";
import { cleanText } from "../domain/untrusted";
import { runAiTask, type AiDeps } from "./ai-run";
import { assistFailureStatus } from "./assist";
import { db } from "./db";
import { audit, projects } from "./db/schema";
import { DomainError } from "./errors";
import { requireOperator } from "./operator-drafts";
import { operatorProjectSettings } from "./operator-project-settings";
import { mayCompose } from "./outbound-mail";

export const firstEmailAssistInput = z.strictObject({
  subject: z.string().max(outboundMailLimits.subject),
  recipientName: z.string().max(outboundMailLimits.name).optional(),
  current: z
    .string()
    .max(assistLimits.current)
    .optional()
    .describe("Text already typed in the editor; the draft continues or improves it"),
  instruction: z
    .string()
    .trim()
    .max(assistLimits.instruction)
    .optional()
    .describe("Optional instruction for this draft only"),
  rewrite: rewriteOptions.optional(),
  draftVersion,
});

export const firstEmailAssistOutput = z.object({
  text: z.string(),
  truncated: z.boolean(),
  ...assistMetadata,
});

export async function assistFirstEmail(
  principal: Principal,
  rawProject: string,
  input: unknown,
  deps: AiDeps = {},
) {
  requireOperator(principal);
  const id = z.uuid().parse(rawProject);
  if (!mayCompose(principal, id)) throw new DomainError("forbidden", 403);
  const request = firstEmailAssistInput.parse(input);
  const current = rewriteSource(request.current, request.rewrite, assistLimits.current);
  const draftRegister = detectGermanRegister(request.current ?? "");
  if (request.rewrite && current === undefined) throw new DomainError("invalid_input", 400);
  const [project] = await db().select().from(projects).where(eq(projects.id, id));
  if (!project) throw new DomainError("not_found", 404);
  if (project.archivedAt) throw new DomainError("project_archived", 409);
  const { prompts } = operatorProjectSettings(project);
  const boundary = `compose-data-${randomUUID()}`;
  const standard = request.rewrite
    ? (prompts.rewrite ??
      "Revise the supplied first email. Preserve its meaning unless asked to change it.")
    : (prompts.firstEmail ??
      "Write the first support email to the recipient in the project language.");
  const outcome = await runAiTask(
    {
      projectId: id,
      task: "reply.draft",
      system: assistSystem({
        standard: request.rewrite?.selection
          ? standard + " Return only the replacement for the selected text."
          : standard,
        instruction: request.instruction,
        boundary,
        firstEmailLanguage: project.defaultLanguage,
        firstEmailRegister: draftRegister,
        ...(request.rewrite ? { revision: true } : {}),
      }),
      prompt: [
        `${boundary}-begin`,
        `Project language: ${spokenLanguageName(project.defaultLanguage)} (${project.defaultLanguage})`,
        `Subject: ${cleanText(request.subject).text}`,
        `Recipient name: ${cleanText(request.recipientName ?? "").text}`,
        `Operator's draft: ${cleanText(current ?? "").text}`,
        `${boundary}-end`,
      ].join("\n"),
      actor: { id: principal.id, kind: "human" },
    },
    deps,
  );
  if (!outcome.ok)
    throw new DomainError(
      outcome.code,
      assistFailureStatus[outcome.code],
      outcome.retryAfterSeconds,
    );
  const text = cleanText(outcome.text).text.trim();
  if (!text) throw new DomainError("ai_provider_error", assistFailureStatus.ai_provider_error);
  await db()
    .insert(audit)
    .values({
      projectId: id,
      actorId: principal.id,
      action: "outbound.draft_assist",
      targetId: id,
      detail: {
        runId: outcome.runId,
        rewrite: Boolean(request.rewrite),
        promptVersion: project.configVersion,
      },
    });
  return {
    text,
    truncated: outcome.truncated,
    ticketRevision: null,
    promptVersion: project.configVersion,
    draftVersion: request.draftVersion,
    selection: request.rewrite?.selection,
  };
}
