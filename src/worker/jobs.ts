import { deliveryFiles } from "../server/compose-attachments";
import { locales } from "../domain/locale";
import copy from "../domain/mail-copy.json";
import {
  agentOutboundMailActions,
  outboundMailActions,
  outboundStartKind,
} from "../domain/outbound-mail";
import { randomUUID } from "node:crypto";
import { and, eq, inArray, isNull, lt, sql } from "drizzle-orm";
import { z } from "zod";
import { emailDesignConfig } from "../domain/email-design";
import { workspaceControls } from "../server/controls";
import { db } from "../server/db";
import { actionsOf } from "../server/grants";
import { agents, connections, jobs, messages, projects, tickets, user } from "../server/db/schema";
import { jobOfOpenProject } from "../server/archive";
import { emailTemplateVersion } from "../server/email";
import { renderProjectEmail } from "../server/render-project-email";
import { activeEmailDesign, designForVersion, sampleMarkdown } from "../server/email-design";
import { portalLinkForMail, portalUrl } from "../server/portal";
import { activeTexts } from "../server/texts";
import { emitEvent } from "../server/webhooks";
// The project's own wording of the link line, if it set one.
const ownLine = (text: string | undefined) => (text === undefined ? {} : { portalLinkLine: text });
import { autoResolveOf } from "../domain/reply-policy";
import { threadHeaders } from "../domain/threading";
import { runIdempotentJob } from "../server/jobs";
import { pollImapConnection } from "../server/imap";
import { pollCloudflareConnection } from "../server/cloudflare";
import { demoPairing, env } from "../server/env";
import { hasDemoMailbox } from "../server/demo-mail";
import { claimSlot } from "../server/schedule";
import { eachLimited } from "./limited";
import { deliver } from "./transport";
import { beginMailHandoff, deferMailBeforeHandoff, recoverExpiredClaims } from "./claim";
import { invitationMarkdown, invitationSubject } from "../domain/invitations";
const payloadSchema = z.object({
  ticketId: z.uuid(),
  messageId: z.uuid(),
  connectionId: z.uuid(),
  actorId: z.string(),
  actorKind: z.enum(["human", "agent", "system"]),
  expectedRevision: z.number().int(),
  resolve: z.boolean(),
  waitingSince: z.iso.datetime().optional(),
});
// Before the typed field was added, the generated deduplication key was the
// only place that named the wait cycle. Accept legacy jobs only when its
// ticket prefix and canonical ISO suffix match exactly.
function waitingCycleFromDedupKey(dedupKey: string, ticketId: string): Date | null {
  const prefix = `auto-resolve-reminder:${ticketId}:`;
  if (!dedupKey.startsWith(prefix)) return null;
  const value = dedupKey.slice(prefix.length);
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return null;
  const date = new Date(time);
  return date.toISOString() === value ? date : null;
}
// Records why a reply went to review on the message itself, so every surface
// that shows the message can show the reason.
function deliveryError(code: string) {
  return sql`${messages.source} || ${JSON.stringify({ deliveryError: code })}::jsonb`;
}
// Refusals that happen before anything is handed to a transport. Their codes
// are kept for the review; any other error stays the general code, so that
// internal details never reach the stored reason.
const refusalCodes = new Set([
  "stale_or_paused_dispatch",
  "ticket_changed_before_handoff",
  "dispatch_grant_revoked",
  "acknowledgement_not_enabled",
  "auto_resolve_not_enabled",
  "autonomous_dispatch_not_enabled",
  "outbound_not_ready",
  "development_connection_not_allowed",
  "smtp_tls_required",
]);
// Only the synthetic mailboxes participate. Ordinary isolated queues stay untouched.
export async function runDemoMail(): Promise<boolean> {
  if (!demoPairing()) return false;
  const mailboxes = await db()
    .select({ projectId: projects.id })
    .from(projects)
    .innerJoin(connections, hasDemoMailbox)
    .where(isNull(projects.archivedAt));
  let worked = false;
  for (const mailbox of mailboxes) {
    if (await runNext(mailbox)) worked = true;
  }
  return worked;
}

// A scope limits the run to one project, which lets tests share a database.
export async function runNext(scope?: { projectId: string }): Promise<boolean> {
  const inScope = scope ? eq(jobs.projectId, scope.projectId) : undefined;
  // A mail whose handoff began may have left the service; leave it for review.
  // Safe pre-handoff leases can be retried, but not beyond the shared ceiling.
  await recoverExpiredClaims("mail.send", scope, async (tx, entry) => {
    const messageId = z.uuid().safeParse(entry.payload.messageId);
    if (messageId.success)
      await tx
        .update(messages)
        .set({
          deliveryState: "review",
          source: deliveryError(entry.lastErrorCode ?? "expired_dispatch_lease"),
        })
        .where(eq(messages.id, messageId.data));
  });
  const leaseToken = randomUUID();
  const job = await db().transaction(async (tx) => {
    const [due] = await tx
      .select()
      .from(jobs)
      .where(
        and(
          eq(jobs.status, "queued"),
          eq(jobs.type, "mail.send"),
          sql`${jobs.runAfter} <= now()`,
          jobOfOpenProject,
          inScope,
        ),
      )
      .orderBy(jobs.runAfter)
      .limit(1)
      .for("update", { skipLocked: true });
    if (!due) return null;
    const [claimed] = await tx
      .update(jobs)
      .set({
        status: "running",
        leaseToken,
        leaseUntil: new Date(Date.now() + 120_000),
        attempts: due.attempts + 1,
        payload: { ...due.payload, handoffTracked: true, handoffStartedAt: null },
      })
      .where(eq(jobs.id, due.id))
      .returning();
    return claimed ?? null;
  });
  if (!job) return false;
  let code = "dispatch_needs_review";
  try {
    const payload = payloadSchema.parse(job.payload);
    const [ticket] = await db()
      .select()
      .from(tickets)
      .where(and(eq(tickets.id, payload.ticketId), eq(tickets.projectId, job.projectId)));
    const [message] = await db()
      .select()
      .from(messages)
      .where(and(eq(messages.id, payload.messageId), eq(messages.ticketId, payload.ticketId)));
    const [project] = await db().select().from(projects).where(eq(projects.id, job.projectId));
    const [connection] = await db()
      .select()
      .from(connections)
      .where(
        and(
          eq(connections.id, payload.connectionId),
          eq(connections.projectId, job.projectId),
          eq(connections.direction, "outbound"),
        ),
      );
    if (
      !ticket ||
      !message ||
      message.internal ||
      !project ||
      !connection ||
      // An acknowledgement does not depend on the ticket's later changes.
      (payload.actorKind !== "system" && ticket.revision !== payload.expectedRevision) ||
      ticket.junkAt !== null ||
      ticket.trashedAt !== null ||
      project.settings.pauseOutgoing === true ||
      (await workspaceControls()).pauseOutgoing ||
      project.settings.outboundConnectionId !== connection.id
    )
      throw new Error("stale_or_paused_dispatch");
    if (payload.actorKind === "human") {
      const [operator] = await db().select().from(user).where(eq(user.id, payload.actorId));
      const held = await actionsOf(payload.actorId, job.projectId);
      if (
        !operator?.active ||
        !held?.includes("ticket.reply") ||
        (message.source.kind === outboundStartKind &&
          !outboundMailActions.every((action) => held.includes(action))) ||
        (payload.resolve && !held.includes("ticket.resolve"))
      )
        throw new Error("dispatch_grant_revoked");
    } else if (payload.actorKind === "system") {
      // Only acknowledgements and the reminders before an automatic resolve are sent without a person or an
      // agent. An acknowledgement only while the project still has them on; a reminder only while the project
      // still sends it and the ticket still waits for the customer.
      const kind = message.source.kind;
      if (kind === "auto_resolve_reminder") {
        const expectedWait =
          payload.waitingSince ?? waitingCycleFromDedupKey(job.dedupKey, ticket.id)?.toISOString();
        if (
          autoResolveOf(project.settings).reminderDays === null ||
          ticket.status !== "waiting" ||
          !expectedWait
        )
          throw new Error("auto_resolve_not_enabled");
        if (ticket.waitingSince?.toISOString() !== expectedWait) {
          await db().transaction(async (tx) => {
            const [skipped] = await tx
              .update(jobs)
              .set({
                status: "succeeded",
                leaseUntil: null,
                lastErrorCode: "stale_waiting_cycle",
                updatedAt: new Date(),
              })
              .where(
                and(
                  eq(jobs.id, job.id),
                  eq(jobs.leaseToken, leaseToken),
                  eq(jobs.status, "running"),
                ),
              )
              .returning({ id: jobs.id });
            if (skipped)
              await tx
                .update(messages)
                .set({ deliveryState: "skipped" })
                .where(eq(messages.id, message.id));
          });
          console.log(
            JSON.stringify({ event: "mail.skipped", jobId: job.id, reason: "stale_waiting_cycle" }),
          );
          return true;
        }
      } else if (kind !== "acknowledgement" || project.settings.acknowledgements !== true)
        throw new Error("acknowledgement_not_enabled");
    } else {
      const [agent] = await db().select().from(agents).where(eq(agents.id, payload.actorId));
      if (
        !agent?.active ||
        agent.projectId !== job.projectId ||
        agent.expiresAt <= new Date() ||
        !agent.actions.includes("ticket.reply") ||
        (message.source.kind === outboundStartKind &&
          !agentOutboundMailActions.every((action) => agent.actions.includes(action))) ||
        (payload.resolve && !agent.actions.includes("ticket.resolve")) ||
        ticket.assigneeAgentId !== agent.id ||
        project.settings.approvalPolicy !== "direct" ||
        project.settings.stopAutonomous === true ||
        (await workspaceControls()).stopAutonomous
      )
        throw new Error("autonomous_dispatch_not_enabled");
    }
    if (connection.status !== "ready") throw new Error("outbound_not_ready");
    const automatic = payload.actorKind === "system";
    const design = await activeEmailDesign(project.id, project.settings);
    // A project may add a link to the ticket page; it is the same for every mail
    // about the ticket, and a revoked grant yields none.
    const token = project.settings.portalLinks === true ? await portalLinkForMail(ticket.id) : null;
    const link = token ? await portalUrl(token, project.id) : null;
    const content = await renderProjectEmail({
      projectId: project.id,
      project: project.name,
      markdown: message.markdown,
      language: message.language,
      color: project.color,
      fallbackLanguage: project.defaultLanguage,
      ...(design ? { design: design.config } : {}),
      ...(link ? { portalUrl: link } : {}),
      ...(link ? ownLine((await activeTexts(project.id, message.language)).portalLink) : {}),
    });
    const earlier = await db()
      .select({
        authorType: messages.authorType,
        receivedMessageId: messages.receivedMessageId,
        deliveryState: messages.deliveryState,
        source: messages.source,
      })
      .from(messages)
      .where(
        and(
          eq(messages.ticketId, ticket.id),
          eq(messages.internal, false),
          lt(messages.createdAt, message.createdAt),
        ),
      )
      .orderBy(messages.createdAt);
    const thread = threadHeaders(
      earlier.map((entry) =>
        entry.authorType === "customer"
          ? { messageId: entry.receivedMessageId, fromCustomer: true }
          : {
              messageId: entry.deliveryState === "sent" ? entry.source.messageId : null,
              fromCustomer: false,
            },
      ),
    );
    const subject =
      message.source.kind === outboundStartKind ? ticket.subject : `Re: ${ticket.subject}`;
    const { outgoingId, providerId, sender } = await deliver({
      jobId: job.id,
      project,
      connection,
      localId: message.id,
      to: ticket.requesterEmail,
      subject,
      thread,
      content: { ...content, attachments: await deliveryFiles(project.id, message.id) },
      ticketId: ticket.id,
      automatic,
      beginHandoff: () => beginMailHandoff(job, leaseToken),
      report: (reported) => {
        code = reported;
      },
    });
    await db().transaction(async (tx) => {
      const [owned] = await tx
        .select()
        .from(jobs)
        .where(
          and(eq(jobs.id, job.id), eq(jobs.leaseToken, leaseToken), eq(jobs.status, "running")),
        )
        .for("update");
      if (!owned) throw new Error("dispatch_lease_lost");
      await tx
        .update(messages)
        .set({
          deliveryState: "sent",
          source: {
            ...message.source,
            messageId: outgoingId,
            // What was handed to the transport, kept as sent: later changes to
            // the ticket, the template or the project do not alter it.
            sent: {
              at: new Date().toISOString(),
              transport: connection.kind,
              ...(providerId ? { providerId } : {}),
              to: ticket.requesterEmail,
              ...sender,
              subject,
              language: message.language,
              templateVersion: emailTemplateVersion,
              designVersion: design?.version ?? 0,
              markdown: message.markdown,
              // The link is a credential: the record keeps the mail without it.
              portalLink: link !== null,
              html: link ? content.html.replaceAll(link, "{portal-link}") : content.html,
              text: link ? content.text.replaceAll(link, "{portal-link}") : content.text,
            },
          },
        })
        .where(eq(messages.id, message.id));
      // A newer inbound revision retains its response obligation. An
      // acknowledgement is not an answer and leaves the ticket unchanged.
      if (!automatic) {
        await tx
          .update(tickets)
          .set({
            pendingSince: null,
            status: payload.resolve ? "resolved" : "waiting",
            resolvedAt: payload.resolve ? new Date() : null,
            // The wait for the customer begins with the answer that was sent.
            waitingSince: payload.resolve ? null : new Date(),
            updatedAt: new Date(),
          })
          .where(and(eq(tickets.id, ticket.id), eq(tickets.revision, payload.expectedRevision)));
        if (payload.resolve && ticket.status !== "resolved")
          await emitEvent(tx, job.projectId, "ticket.status_changed", {
            ticketId: ticket.id,
            number: ticket.number,
            from: ticket.status,
            to: "resolved",
          });
      }
      await tx
        .update(jobs)
        .set({ status: "succeeded", leaseUntil: null, updatedAt: new Date() })
        .where(eq(jobs.id, job.id));
    });
    console.log(JSON.stringify({ event: "mail.accepted", jobId: job.id }));
  } catch (error) {
    if (error instanceof Error && error.message === "project_archived_before_handoff") {
      await deferMailBeforeHandoff(job.id, leaseToken);
      console.log(JSON.stringify({ event: "mail.deferred", jobId: job.id, reason: "archived" }));
      return true;
    }
    if (
      code === "dispatch_needs_review" &&
      error instanceof Error &&
      refusalCodes.has(error.message)
    )
      code = error.message;
    await db().transaction(async (tx) => {
      const [failed] = await tx
        .update(jobs)
        .set({ status: "review", lastErrorCode: code, leaseUntil: null, updatedAt: new Date() })
        .where(
          and(eq(jobs.id, job.id), eq(jobs.leaseToken, leaseToken), eq(jobs.status, "running")),
        )
        .returning();
      if (failed && typeof failed.payload.messageId === "string")
        await tx
          .update(messages)
          .set({ deliveryState: "review", source: deliveryError(code) })
          .where(eq(messages.id, failed.payload.messageId));
    });
    console.log(JSON.stringify({ event: "mail.review", jobId: job.id, code }));
  }
  return true;
}
const testPayload = z.object({
  userId: z.string(),
  to: z.email(),
  connectionId: z.uuid(),
  language: z.enum(locales),
  version: z.number().int().min(0).optional(),
  config: emailDesignConfig.optional(),
  // An invitation of an operator goes the same way: it names the person and the one who invited them.
  invitation: z.object({ name: z.string(), inviter: z.string() }).optional(),
});
// Test mails of a design (see sendTestMail). They use the same transport path
// as replies but belong to no ticket and message. An expired dispatch may have
// reached the transport and is not replayed.
export async function runTestSend(scope?: { projectId: string }): Promise<boolean> {
  const inScope = scope ? eq(jobs.projectId, scope.projectId) : undefined;
  await recoverExpiredClaims("mail.test", scope);
  const leaseToken = randomUUID();
  const job = await db().transaction(async (tx) => {
    const [due] = await tx
      .select()
      .from(jobs)
      .where(
        and(
          eq(jobs.status, "queued"),
          eq(jobs.type, "mail.test"),
          sql`${jobs.runAfter} <= now()`,
          jobOfOpenProject,
          inScope,
        ),
      )
      .orderBy(jobs.runAfter)
      .limit(1)
      .for("update", { skipLocked: true });
    if (!due) return null;
    const [claimed] = await tx
      .update(jobs)
      .set({
        status: "running",
        leaseToken,
        leaseUntil: new Date(Date.now() + 120_000),
        attempts: due.attempts + 1,
        payload: { ...due.payload, handoffTracked: true, handoffStartedAt: null },
      })
      .where(eq(jobs.id, due.id))
      .returning();
    return claimed ?? null;
  });
  if (!job) return false;
  let code = "dispatch_needs_review";
  try {
    const payload = testPayload.parse(job.payload);
    const [project] = await db().select().from(projects).where(eq(projects.id, job.projectId));
    const [connection] = await db()
      .select()
      .from(connections)
      .where(
        and(
          eq(connections.id, payload.connectionId),
          eq(connections.projectId, job.projectId),
          eq(connections.direction, "outbound"),
        ),
      );
    if (
      !project ||
      !connection ||
      project.settings.pauseOutgoing === true ||
      (await workspaceControls()).pauseOutgoing ||
      project.settings.outboundConnectionId !== connection.id
    )
      throw new Error("stale_or_paused_dispatch");
    const [operator] = await db().select().from(user).where(eq(user.id, payload.userId));
    const held = await actionsOf(payload.userId, job.projectId);
    if (
      !operator?.active ||
      !held?.includes("project.manage") ||
      (!payload.invitation && operator.email !== payload.to)
    )
      throw new Error("dispatch_grant_revoked");
    if (connection.status !== "ready") throw new Error("outbound_not_ready");
    const chosen = payload.config
      ? { config: payload.config, version: null }
      : await designForVersion(project.id, project.settings, payload.version);
    const content = await renderProjectEmail({
      projectId: project.id,
      project: project.name,
      markdown: payload.invitation
        ? invitationMarkdown(payload.language, {
            ...payload.invitation,
            project: project.name,
            url: env().APP_URL,
          })
        : sampleMarkdown(payload.language),
      language: payload.language,
      color: project.color,
      fallbackLanguage: project.defaultLanguage,
      ...(chosen.config ? { design: chosen.config } : {}),
    });
    await deliver({
      jobId: job.id,
      project,
      connection,
      localId: job.id,
      to: payload.to,
      subject: payload.invitation
        ? invitationSubject(payload.language, project.name)
        : `[Test] ${project.name}, ${
            chosen.version === null
              ? copy.draft[payload.language]
              : copy.version[payload.language].replace("{version}", String(chosen.version))
          }`,
      thread: {},
      content,
      ticketId: job.id,
      automatic: false,
      beginHandoff: () => beginMailHandoff(job, leaseToken),
      report: (reported) => {
        code = reported;
      },
    });
    const done = await db()
      .update(jobs)
      .set({ status: "succeeded", leaseUntil: null, updatedAt: new Date() })
      .where(and(eq(jobs.id, job.id), eq(jobs.leaseToken, leaseToken), eq(jobs.status, "running")))
      .returning({ id: jobs.id });
    if (!done.length) throw new Error("dispatch_lease_lost");
    console.log(JSON.stringify({ event: "mail.test_accepted", jobId: job.id }));
  } catch (error) {
    if (error instanceof Error && error.message === "project_archived_before_handoff") {
      await deferMailBeforeHandoff(job.id, leaseToken);
      console.log(
        JSON.stringify({ event: "mail.test_deferred", jobId: job.id, reason: "archived" }),
      );
      return true;
    }
    if (
      code === "dispatch_needs_review" &&
      error instanceof Error &&
      refusalCodes.has(error.message)
    )
      code = error.message;
    await db()
      .update(jobs)
      .set({ status: "review", lastErrorCode: code, leaseUntil: null, updatedAt: new Date() })
      .where(and(eq(jobs.id, job.id), eq(jobs.leaseToken, leaseToken), eq(jobs.status, "running")));
    console.log(JSON.stringify({ event: "mail.test_review", jobId: job.id, code }));
  }
  return true;
}
export async function runIngest(scope?: { projectId: string }): Promise<boolean> {
  const ran = await runIdempotentJob(scope);
  if (ran) console.log(JSON.stringify({ event: `${ran.type}.ran`, outcome: ran.outcome }));
  return ran !== null;
}
// Inbound mailboxes and Cloudflare buckets are polled; degraded connections
// keep being tried so they recover on their own, and each result updates the
// connection status.
const imapPollMs = Math.max(5, Number(process.env.IMAP_POLL_SECONDS) || 60) * 1000;
let nextImapPoll = 0;
type Poller = (connectionId: string) => Promise<object>;
// The mailboxes of a deployment are independent of each other and a poll mostly waits for the network, so a few are
// polled at once. One after the other, a deployment with many mailboxes (a development stack with the remains of many
// test runs has dozens) spent more than ten seconds in one pass and held back every job that waited for the next one.
export const pollConcurrency = 8;
// The pollers are a parameter so that a test can count the calls. The limit holds across processes (`claimSlot`): a
// platform that calls the worker every minute with a new process each time polls a mailbox as often as
// IMAP_POLL_SECONDS says, and not on every call.
export async function pollMailboxes(
  pollers: { imap: Poller; cloudflare: Poller } = {
    imap: pollImapConnection,
    cloudflare: pollCloudflareConnection,
  },
): Promise<void> {
  if (Date.now() < nextImapPoll) return;
  nextImapPoll = Date.now() + imapPollMs;
  if (!(await claimSlot("mailboxes", imapPollMs))) return;
  const inbound = await db()
    .select({ id: connections.id, kind: connections.kind })
    .from(connections)
    .innerJoin(projects, eq(projects.id, connections.projectId))
    .where(
      and(
        // An archived project takes no mail: its mailbox is not polled and the mail stays in it.
        isNull(projects.archivedAt),
        inArray(connections.kind, ["imap", "cloudflare"]),
        eq(connections.direction, "inbound"),
        inArray(connections.status, ["ready", "degraded"]),
      ),
    );
  await eachLimited(inbound, pollConcurrency, async (connection) => {
    try {
      const result =
        connection.kind === "imap"
          ? await pollers.imap(connection.id)
          : await pollers.cloudflare(connection.id);
      await db()
        .update(connections)
        .set({ status: "ready", lastErrorCode: null, updatedAt: new Date() })
        .where(eq(connections.id, connection.id));
      if (Object.values(result).some(Boolean))
        console.log(
          JSON.stringify({
            event: `${connection.kind}.polled`,
            connectionId: connection.id,
            ...result,
          }),
        );
    } catch (error) {
      const code = error instanceof Error ? error.message.slice(0, 64) : "poll_failed";
      await db()
        .update(connections)
        .set({ status: "degraded", lastErrorCode: code, updatedAt: new Date() })
        .where(eq(connections.id, connection.id));
      console.log(
        JSON.stringify({ event: `${connection.kind}.failed`, connectionId: connection.id, code }),
      );
    }
  });
}
