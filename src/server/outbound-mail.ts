import { createHash, randomUUID } from "node:crypto";
import { and, desc, eq, ilike, inArray, isNull, or, sql } from "drizzle-orm";
import { z } from "zod";
import {
  outboundMailActions,
  outboundMailInput,
  outboundStartKind,
  recipientQuery,
} from "../domain/outbound-mail";
import { allowedProjectIds, permits, type Principal } from "../domain/permissions";
import { signed } from "../domain/profile";
import { workspaceControls } from "./controls";
import { db } from "./db";
import { audit, connections, jobs, messages, projects, tickets, user } from "./db/schema";
import { DomainError } from "./errors";
import { emitEvent } from "./webhooks";

function mayCompose(principal: Principal, projectId: string): boolean {
  return (
    principal.kind === "human" &&
    outboundMailActions.every((action) => permits(principal, projectId, action))
  );
}

function requireCompose(principal: Principal, projectId: string): void {
  if (!mayCompose(principal, projectId)) throw new DomainError("forbidden", 403);
}

const senderAddress = sql<string>`${connections.config}->>'from'`;
const composeConnection = and(
  sql`jsonb_typeof(${connections.config}->'from') = 'string' and ${senderAddress} <> ''`,
  eq(connections.projectId, projects.id),
  eq(connections.direction, "outbound"),
  eq(connections.status, "ready"),
  sql`${connections.id}::text = ${projects.settings}->>'outboundConnectionId'`,
);
const composeProject = and(
  isNull(projects.archivedAt),
  sql`(${projects.settings}->'pauseOutgoing') is distinct from 'true'::jsonb`,
);

export async function listOutboundProjects(principal: Principal) {
  const allowed = allowedProjectIds(principal, "ticket.reply").filter((project) =>
    mayCompose(principal, project),
  );
  if (!allowed.length || (await workspaceControls()).pauseOutgoing) return [];
  return db()
    .select({ id: projects.id, name: projects.name, from: senderAddress })
    .from(projects)
    .innerJoin(connections, composeConnection)
    .where(and(inArray(projects.id, allowed), composeProject))
    .orderBy(projects.name, projects.id);
}

export async function findRecipients(principal: Principal, project: string, query: unknown) {
  const projectId = z.uuid().parse(project);
  requireCompose(principal, projectId);
  const { query: needle } = recipientQuery.parse({ query });
  const pattern = `%${needle.replace(/[\\%_]/g, "\\$&")}%`;
  const address = sql<string>`lower(${tickets.requesterEmail})`;
  const latest = db()
    .selectDistinctOn([address], {
      email: address.as("email"),
      name: tickets.requesterName,
      updatedAt: tickets.updatedAt,
    })
    .from(tickets)
    .innerJoin(projects, eq(projects.id, tickets.projectId))
    .where(
      and(
        eq(tickets.projectId, projectId),
        isNull(projects.archivedAt),
        isNull(tickets.junkAt),
        or(ilike(tickets.requesterEmail, pattern), ilike(tickets.requesterName, pattern)),
      ),
    )
    .orderBy(address, desc(tickets.updatedAt), tickets.id)
    .as("recent_recipients");
  const recipients = await db()
    .select({ email: latest.email, name: latest.name })
    .from(latest)
    .orderBy(desc(latest.updatedAt), latest.email)
    .limit(10);
  return { recipients };
}

export async function queueOutboundMail(principal: Principal, project: string, input: unknown) {
  const projectId = z.uuid().parse(project);
  requireCompose(principal, projectId);
  const values = outboundMailInput.parse(input);
  const dedupKey = `outbound:${projectId}:${principal.id}:${values.idempotencyKey}`;
  const fingerprint = createHash("sha256").update(JSON.stringify(values)).digest("hex");
  return db().transaction(async (tx) => {
    // Retries of this request are serialized before a new ticket is created.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${dedupKey}, 0))`);
    const [existing] = await tx
      .select({ payload: jobs.payload })
      .from(jobs)
      .where(and(eq(jobs.projectId, projectId), eq(jobs.dedupKey, dedupKey)));
    if (existing) {
      const ticketId = z.uuid().safeParse(existing.payload.ticketId);
      if (existing.payload.fingerprint !== fingerprint || !ticketId.success)
        throw new DomainError("conflict", 409);
      return { ticketId: ticketId.data, duplicate: true };
    }
    const [sender] = await tx
      .select({ id: connections.id, language: projects.defaultLanguage })
      .from(projects)
      .innerJoin(connections, composeConnection)
      .where(and(eq(projects.id, projectId), composeProject))
      .for("share", { of: [projects, connections] });
    if (!sender || (await workspaceControls(tx)).pauseOutgoing)
      throw new DomainError("conflict", 409);
    const [operator] = await tx
      .select({ name: user.name, displayName: user.displayName, signature: user.signature })
      .from(user)
      .where(eq(user.id, principal.id));
    if (!operator) throw new DomainError("forbidden", 403);

    const [ticket] = await tx
      .insert(tickets)
      .values({
        projectId,
        subject: values.subject,
        requesterEmail: values.email,
        requesterName: values.name ?? values.email,
        language: sender.language,
      })
      .returning({ id: tickets.id, number: tickets.number, revision: tickets.revision });
    if (!ticket) throw new DomainError("conflict", 409);
    const messageId = randomUUID();
    const markdown = signed(values.markdown, operator.signature);
    await tx.insert(messages).values({
      id: messageId,
      ticketId: ticket.id,
      authorType: "human",
      authorName: operator.displayName ?? operator.name,
      markdown,
      language: sender.language,
      deliveryState: "queued",
      source: { kind: outboundStartKind },
    });
    await tx.insert(jobs).values({
      projectId,
      type: "mail.send",
      dedupKey,
      payload: {
        fingerprint,
        ticketId: ticket.id,
        messageId,
        markdown,
        actorId: principal.id,
        actorKind: "human",
        expectedRevision: ticket.revision,
        connectionId: sender.id,
        resolve: false,
      },
    });
    await tx.insert(audit).values({
      projectId,
      actorId: principal.id,
      action: "ticket.outbound",
      targetId: ticket.id,
    });
    await emitEvent(tx, projectId, "ticket.created", {
      ticketId: ticket.id,
      number: ticket.number,
      subject: values.subject,
    });
    return { ticketId: ticket.id, duplicate: false };
  });
}
