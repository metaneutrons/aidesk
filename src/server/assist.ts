import { randomUUID } from "node:crypto";
import { and, asc, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import {
  assistInput,
  assistKey,
  assistPrompt,
  assistSystem,
  assistTask,
  type AssistMessage,
} from "../domain/assist";
import { rewriteSource } from "../domain/operator-assist";
import { detectGermanRegister, detectLanguage } from "../domain/language";
import { operatorWorkspaceEnabled } from "./env";
import { operatorProjectSettings } from "./operator-project-settings";
import type { AiFailure } from "../domain/ai";
import { allowedProjectIds, permits, type Principal } from "../domain/permissions";
import { effectiveText } from "../domain/texts";
import { latestIncomingLanguage } from "../domain/translation";
import { cleanText } from "../domain/untrusted";
import { runAiTask, type AiDeps } from "./ai-run";
import { db } from "./db";
import { audit, messages, projects, tickets } from "./db/schema";
import { DomainError } from "./errors";
import { searchKnowledge, type KnowledgeDeps } from "./knowledge";
import { cannedForTicket } from "./canned";
import { activeTexts } from "./texts";
// How a run that ended without an answer is shown to the caller.
export const assistFailureStatus: Record<AiFailure, number> = {
  ai_not_configured: 409,
  ai_disabled: 409,
  ai_paused: 503,
  ai_budget_exceeded: 429,
  ai_timeout: 504,
  ai_quota_exhausted: 402,
  ai_model_unavailable: 409,
  ai_rate_limited: 503,
  ai_provider_error: 502,
};
// A draft of a reply or of an internal note for a ticket, written by the model of the
// project from the conversation. It needs the right to write what it drafts and to
// read the ticket. The conversation and the typed text go to the provider of the task
// as data between markers that cannot be guessed; the standard instruction is the
// text of the project (assist.reply or assist.note) and cannot drop the guard that
// follows it. A reply draft leaves out the internal notes, so that what is private is
// not carried into a text for the customer. The audit entry says that a draft was
// made and under which run, and holds neither the instruction, the typed text nor
// the draft.
export async function assistDraft(
  principal: Principal,
  ticketId: string,
  input: unknown,
  deps: AiDeps = {},
  knowledgeDeps: KnowledgeDeps = {},
  actorKind: Principal["kind"] | "system" = principal.kind,
) {
  const request = assistInput.parse(input);
  const workspace = operatorWorkspaceEnabled();
  if (!workspace && (request.rewrite || request.draftVersion !== undefined))
    throw new DomainError("not_found", 404);
  const readable = allowedProjectIds(principal, "ticket.read");
  if (!readable.length) throw new DomainError("not_found", 404);
  const id = z.uuid().parse(ticketId);
  const [ticket] = await db()
    .select()
    .from(tickets)
    .where(and(eq(tickets.id, id), isNull(tickets.trashedAt)))
    .limit(1);
  if (!ticket || !readable.includes(ticket.projectId)) throw new DomainError("not_found", 404);
  if (
    !permits(principal, ticket.projectId, request.mode === "reply" ? "ticket.reply" : "ticket.note")
  )
    throw new DomainError("forbidden", 403);
  // A ticket in junk gets no public reply, so no draft of one.
  if (request.mode === "reply" && ticket.junkAt) throw new DomainError("conflict", 409);
  const current = rewriteSource(request.current, request.rewrite, 8000);
  if (request.rewrite && current === undefined) throw new DomainError("invalid_input", 400);
  const [project] = await db().select().from(projects).where(eq(projects.id, ticket.projectId));
  if (!project) throw new DomainError("not_found", 404);
  if (project.archivedAt) throw new DomainError("project_archived", 409);
  const settings = operatorProjectSettings(project);
  const rows = await db()
    .select()
    .from(messages)
    .where(eq(messages.ticketId, ticket.id))
    .orderBy(asc(messages.createdAt));
  const lastCustomer = [...rows].reverse().find((row) => row.authorType === "customer");
  const detectedResponseLanguage =
    request.mode === "reply" ? detectLanguage(lastCustomer?.markdown ?? "").language : null;
  const responseLanguage =
    request.mode === "reply"
      ? (detectedResponseLanguage ?? latestIncomingLanguage(rows, ticket.language))
      : ticket.language;
  const conversation: AssistMessage[] = rows.flatMap((row) => {
    // Drafts of agents and discarded ones were not said to the customer.
    if (row.deliveryState === "draft" || row.deliveryState === "discarded") return [];
    if (row.authorType === "system") return [];
    if (row.internal && request.mode === "reply") return [];
    const role = row.internal ? "note" : row.authorType === "customer" ? "customer" : "team";
    return [{ role, name: row.authorName, at: row.createdAt, text: row.markdown }];
  });
  // The sources of the project, asked about the subject and the newest words of the customer. A
  // source that does not answer is left out; the draft is made without it.
  const responseRegister =
    request.mode === "reply" ? detectGermanRegister(lastCustomer?.markdown ?? "") : null;
  const found = request.knowledge
    ? await searchKnowledge(
        principal,
        ticket.id,
        `${ticket.subject} ${lastCustomer?.markdown.slice(0, 150) ?? ""}`.trim().slice(0, 200),
        knowledgeDeps,
      ).catch(() => null)
    : null;
  // The canned replies of the project, filled in for the ticket, for a draft of a reply. A failure leaves them out.
  const canned =
    request.mode === "reply"
      ? (await cannedForTicket(principal, ticket.id, responseLanguage).catch(() => [])).slice(0, 20)
      : [];
  const boundary = `ticket-data-${randomUUID()}`;
  const override = !workspace
    ? null
    : request.rewrite
      ? settings.prompts.rewrite
      : request.mode === "reply"
        ? settings.prompts.reply
        : null;
  const standard =
    override ??
    (request.rewrite
      ? "Revise the text supplied by the operator. Preserve its meaning and tone unless the operator asks for a change."
      : effectiveText(
          assistKey[request.mode],
          responseLanguage,
          await activeTexts(ticket.projectId, responseLanguage),
        ));
  const outcome = await runAiTask(
    {
      projectId: ticket.projectId,
      task: assistTask[request.mode],
      system: assistSystem({
        standard: request.rewrite?.selection
          ? standard + " Return only the replacement for the selected text."
          : standard,
        instruction: request.instruction,
        boundary,
        ...(request.mode === "reply"
          ? {
              replyLanguage: responseLanguage,
              replyRegister: responseRegister,
              replyLanguageIsReliable: detectedResponseLanguage !== null,
            }
          : {}),
        ...(request.rewrite ? { revision: true } : {}),
      }),
      prompt: assistPrompt({
        boundary,
        number: ticket.number,
        subject: ticket.subject,
        customer: ticket.requesterName,
        language: responseLanguage,
        messages: conversation,
        current,
        ...(canned.length ? { canned: canned.map(({ name, text }) => ({ name, text })) } : {}),
        ...(found ? { knowledge: found.passages } : {}),
      }),
      actor: { id: principal.id, kind: actorKind },
    },
    deps,
  );
  if (!outcome.ok)
    throw new DomainError(
      outcome.code,
      assistFailureStatus[outcome.code],
      outcome.retryAfterSeconds,
    );
  // What a model returns is cleaned of invisible characters like any text from outside.
  const text = cleanText(outcome.text).text.trim();
  if (!text) throw new DomainError("ai_provider_error", assistFailureStatus.ai_provider_error);
  await db()
    .insert(audit)
    .values({
      projectId: ticket.projectId,
      actorId: principal.id,
      action: "draft.assist",
      targetId: ticket.id,
      detail: {
        mode: request.mode,
        runId: outcome.runId,
        actorKind,
        withInstruction: Boolean(request.instruction),
        withText: Boolean(request.current),
        knowledgePassages: found?.passages.length ?? 0,
        cannedReplies: canned.length,
        truncated: outcome.truncated,
      },
    });
  return {
    text,
    truncated: outcome.truncated,
    knowledgePassages: found?.passages.length ?? 0,
    ...(request.rewrite || request.draftVersion !== undefined
      ? {
          ticketRevision: ticket.revision,
          promptVersion: project.configVersion,
          draftVersion: request.draftVersion,
          selection: request.rewrite?.selection,
        }
      : {}),
  };
}
