import { createHash } from "node:crypto";
import { and, eq, inArray, isNotNull, isNull, or, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import {
  erasureConfirm,
  requesterConfirm,
  requesterQuery,
  type ErasureCounts,
} from "../domain/erasure";
import { allowedProjectIds, permits, type Principal } from "../domain/permissions";
import { db } from "./db";
import {
  agentRuns,
  attachments,
  audit,
  ingress,
  issueDrafts,
  jobs,
  messages,
  operatorDrafts,
  participants,
  portalBranding,
  projectExports,
  tickets,
  ticketIssues,
  translations,
} from "./db/schema";
import { DomainError } from "./errors";
import { deleteObjects } from "./storage";
import { exportJournalSoon, journalErasure } from "./erasure-journal";
// Erasing a ticket, or everything about one requester, from the database and the storage. It needs `data.erase` in
// the project, which no preset holds and the owner has only if the owner was given it as a member. Two steps: a
// preview names what would be removed and what cannot be reached any more; the confirmation sends the numbers back,
// and a different number now is a conflict. The removal is one transaction under a lock on the tickets; the files are
// removed afterwards, and only those that no other row still names (files are named by their content, so two
// messages can share one). The audit keeps counts and, for a requester, only a digest of the address; entries of the
// audit that name an erased ticket lose their detail. What was sent to a webhook, to a provider of mail or of models
// or into an export stays with them, and the result says so.
type Tx = Parameters<Parameters<ReturnType<typeof db>["transaction"]>[0]>[0];
export type ErasureTransaction = Tx;
type Reader = Pick<Tx, "select" | "execute">;
const id = z.uuid();
function eraser(principal: Principal, projectId: string): string {
  if (principal.kind !== "human" || !principal.active) throw new DomainError("forbidden", 403);
  const project = id.parse(projectId);
  if (!permits(principal, project, "data.erase")) throw new DomainError("not_found", 404);
  return project;
}
const digest = (email: string) => createHash("sha256").update(email).digest("hex");
interface Scope {
  project: string;
  ticketIds: string[];
  // The address of a requester, for what no ticket holds.
  email: string | null;
}
const list = (values: readonly string[]) =>
  sql`array[${sql.join(
    values.map((value) => sql`${value}`),
    sql`, `,
  )}]::text[]`;
// Ticket, requester and individual-message erasures share this lock. They
// otherwise acquire job and ticket rows in different orders and can deadlock
// when two confirmations affect the same project at once.
export async function lockErasureProject(tx: ErasureTransaction, project: string) {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtext('aidesk-erasure'), hashtext(${project}))`,
  );
}
async function measure(tx: Reader, scope: Scope) {
  const { project, ticketIds, email } = scope;
  const ids = ticketIds.length ? ticketIds : [];
  const messageRows = ids.length
    ? await tx
        .select({ id: messages.id, rawObjectKey: messages.rawObjectKey })
        .from(messages)
        .where(inArray(messages.ticketId, ids))
    : [];
  const messageIds = messageRows.map((row) => row.id);
  const attachmentRows = messageIds.length
    ? await tx
        .select({ id: attachments.id, objectKey: attachments.objectKey })
        .from(attachments)
        .where(inArray(attachments.messageId, messageIds))
    : [];
  const ingressRows = await tx
    .select({ id: ingress.id, rawObjectKey: ingress.rawObjectKey })
    .from(ingress)
    .where(
      and(
        eq(ingress.projectId, project),
        or(
          ids.length ? inArray(ingress.ticketId, ids) : undefined,
          email ? sql`lower(${ingress.parsed}->>'from') = ${email}` : undefined,
        ),
      ),
    );
  const count = async (query: Promise<{ count: number }[]>) => (await query)[0]?.count ?? 0;
  const translationCount = messageIds.length
    ? await count(
        tx
          .select({ count: sql<number>`count(*)::int` })
          .from(translations)
          .where(inArray(translations.messageId, messageIds)),
      )
    : 0;
  const issueLinks = ids.length
    ? (await count(
        tx
          .select({ count: sql<number>`count(*)::int` })
          .from(ticketIssues)
          .where(inArray(ticketIssues.ticketId, ids)),
      )) +
      (await count(
        tx
          .select({ count: sql<number>`count(*)::int` })
          .from(issueDrafts)
          .where(inArray(issueDrafts.ticketId, ids)),
      ))
    : 0;
  const portal = await count(
    tx
      .select({ count: sql<number>`count(*)::int` })
      .from(participants)
      .where(
        or(
          ids.length ? inArray(participants.ticketId, ids) : undefined,
          email
            ? and(
                sql`lower(${participants.email}) = ${email}`,
                inArray(
                  participants.ticketId,
                  tx.select({ id: tickets.id }).from(tickets).where(eq(tickets.projectId, project)),
                ),
              )
            : undefined,
        ),
      ),
  );
  const runs = ids.length
    ? await count(
        tx
          .select({ count: sql<number>`count(*)::int` })
          .from(agentRuns)
          .where(inArray(agentRuns.ticketId, ids)),
      )
    : 0;
  const jobRows = await tx.execute<{ id: string; type: string; status: string }>(sql`
    select id, type, status from ${jobs}
    where project_id = ${project} and (
      ${ids.length ? sql`payload->>'ticketId' = any(${list(ids)}) or payload->'event'->'data'->>'ticketId' = any(${list(ids)})` : sql`false`}
      ${messageIds.length ? sql`or payload->>'messageId' = any(${list(messageIds)})` : sql``}
      ${ingressRows.length ? sql`or payload->>'ingressId' = any(${list(ingressRows.map((row) => row.id))})` : sql``}
    )`);
  const draftIds =
    ids.length || email
      ? await tx
          .select({ id: operatorDrafts.id })
          .from(operatorDrafts)
          .where(
            and(
              eq(operatorDrafts.projectId, project),
              or(
                ids.length ? inArray(operatorDrafts.ticketId, ids) : undefined,
                email ? sql`lower(${operatorDrafts.recipientEmail}) = ${email}` : undefined,
              ),
            ),
          )
      : [];
  const counts: ErasureCounts = {
    tickets: ids.length,
    messages: messageIds.length,
    attachments: attachmentRows.filter((row) => row.objectKey !== null).length,
    // The original of a mail is one file, named by the message and by the entry of the mail that it came in with.
    originals: new Set([
      ...messageRows.flatMap((row) => (row.rawObjectKey ? [row.rawObjectKey] : [])),
      ...ingressRows.map((row) => row.rawObjectKey),
    ]).size,
    translations: translationCount,
    issueLinks,
    portalRecords: portal,
    runs,
    jobs: jobRows.length,
    ingress: ingressRows.length,
    ...(draftIds.length ? { compositionDrafts: draftIds.length } : {}),
  };
  const delivered = jobRows.filter(
    (row) => row.type === "webhook.deliver" && row.status === "succeeded",
  ).length;
  const created = ids.length
    ? await count(
        tx
          .select({ count: sql<number>`count(*)::int` })
          .from(ticketIssues)
          .where(and(inArray(ticketIssues.ticketId, ids), eq(ticketIssues.origin, "created"))),
      )
    : 0;
  const exports = await count(
    tx
      .select({ count: sql<number>`count(*)::int` })
      .from(projectExports)
      .where(eq(projectExports.projectId, project)),
  );
  return {
    counts,
    outOfReach: { webhookEvents: delivered, issuesCreated: created, exports },
    messageIds,
    draftIds: draftIds.map((draft) => draft.id),
    attachmentKeys: attachmentRows.flatMap((row) => (row.objectKey ? [row.objectKey] : [])),
    originalKeys: [
      ...messageRows.flatMap((row) => (row.rawObjectKey ? [row.rawObjectKey] : [])),
      ...ingressRows.map((row) => row.rawObjectKey),
    ],
    ingressIds: ingressRows.map((row) => row.id),
    jobIds: jobRows.map((row) => row.id),
  };
}
async function ticketsOf(tx: Reader, project: string, where: SQL) {
  return tx
    .select({ id: tickets.id, number: tickets.number, subject: tickets.subject })
    .from(tickets)
    .where(and(eq(tickets.projectId, project), where));
}
export async function previewTicketErasure(principal: Principal, ticketId: string) {
  const [row] = await db()
    .select({ projectId: tickets.projectId })
    .from(tickets)
    .where(eq(tickets.id, id.parse(ticketId)));
  if (!row) throw new DomainError("not_found", 404);
  const project = eraser(principal, row.projectId);
  const found = await ticketsOf(db(), project, eq(tickets.id, ticketId));
  const measured = await measure(db(), {
    project,
    ticketIds: found.map((entry) => entry.id),
    email: null,
  });
  return { counts: measured.counts, outOfReach: measured.outOfReach, tickets: found };
}
export async function previewRequesterErasure(
  principal: Principal,
  projectId: string,
  query: unknown,
) {
  const project = eraser(principal, projectId);
  const { email } = requesterQuery.parse(query);
  const found = await ticketsOf(db(), project, sql`lower(${tickets.requesterEmail}) = ${email}`);
  const measured = await measure(db(), {
    project,
    ticketIds: found.map((entry) => entry.id),
    email,
  });
  return { counts: measured.counts, outOfReach: measured.outOfReach, tickets: found };
}
// The files that no row names any more are removed; the others are shared with a message or a ticket that stays.
export async function removeObjects(keys: readonly string[]) {
  let shared = 0;
  const removable: string[] = [];
  const unique = [...new Set(keys)];
  if (unique.length) {
    const [attachmentUse, messageUse, ingressUse, exportUse, logoUse] = await Promise.all([
      db()
        .select({ key: attachments.objectKey })
        .from(attachments)
        .where(inArray(attachments.objectKey, unique)),
      db()
        .select({ key: messages.rawObjectKey })
        .from(messages)
        .where(inArray(messages.rawObjectKey, unique)),
      db()
        .select({ key: ingress.rawObjectKey })
        .from(ingress)
        .where(inArray(ingress.rawObjectKey, unique)),
      db()
        .select({ key: projectExports.objectKey })
        .from(projectExports)
        .where(inArray(projectExports.objectKey, unique)),
      db()
        .select({ key: portalBranding.logoKey })
        .from(portalBranding)
        .where(and(isNotNull(portalBranding.logoKey), inArray(portalBranding.logoKey, unique))),
    ]);
    const used = new Set(
      [...attachmentUse, ...messageUse, ...ingressUse, ...exportUse, ...logoUse].flatMap((row) =>
        row.key ? [row.key] : [],
      ),
    );
    for (const key of unique) {
      if (used.has(key)) shared += 1;
      else removable.push(key);
    }
  }
  const failed = removable.length ? await deleteObjects(removable) : [];
  return { removed: removable.length - failed.length, shared, failed: failed.length };
}
// The removal itself. A person confirms it with the counts they were shown (`expected`); the retention of a project
// removes what is due without a confirmation (`expected` null) and writes its own entry.
async function run(
  actor: string,
  project: string,
  scopeOf: (tx: Tx) => Promise<Scope>,
  expected: ErasureCounts | null,
  detail: Record<string, unknown>,
  action = "data.erase",
  options: { requireJunk?: boolean } = {},
) {
  const outcome = await db().transaction(async (tx) => {
    await lockErasureProject(tx, project);
    // The tickets are locked first, so that nothing is added while they are counted and removed.
    const scope = await scopeOf(tx);
    const lockedTickets = scope.ticketIds.length
      ? await tx
          .select({ id: tickets.id, junkAt: tickets.junkAt })
          .from(tickets)
          .where(inArray(tickets.id, scope.ticketIds))
          .for("update")
      : [];
    if (options.requireJunk && (lockedTickets.length !== 1 || !lockedTickets[0]?.junkAt))
      throw new DomainError("conflict", 409);
    const measured = await measure(tx, scope);
    if (expected && JSON.stringify(measured.counts) !== JSON.stringify(expected))
      throw new DomainError("stale_version", 409);
    if (measured.jobIds.length) await tx.delete(jobs).where(inArray(jobs.id, measured.jobIds));
    // The detail of the audit entries about these tickets and their messages goes; the entries stay as facts.
    const named = [...scope.ticketIds, ...measured.messageIds];
    if (named.length)
      await tx
        .update(audit)
        .set({ detail: {} })
        .where(and(eq(audit.projectId, project), inArray(audit.targetId, named)));
    // The portal records of the address in this project only; the address may be a requester elsewhere as well.
    if (scope.email)
      await tx
        .delete(participants)
        .where(
          and(
            sql`lower(${participants.email}) = ${scope.email}`,
            inArray(
              participants.ticketId,
              tx.select({ id: tickets.id }).from(tickets).where(eq(tickets.projectId, project)),
            ),
          ),
        );
    if (measured.ingressIds.length)
      await tx.delete(ingress).where(inArray(ingress.id, measured.ingressIds));
    if (measured.draftIds.length)
      await tx.delete(operatorDrafts).where(inArray(operatorDrafts.id, measured.draftIds));
    // The rest follows the tickets: messages with their files and translations, links to issues, participants, runs.
    if (scope.ticketIds.length)
      await tx.delete(tickets).where(inArray(tickets.id, scope.ticketIds));
    await tx.insert(audit).values({
      projectId: project,
      actorId: actor,
      action,
      targetId: project,
      detail: { ...detail, counts: measured.counts, outOfReach: measured.outOfReach },
    });
    // What a person erased is done again after a restore (see erasure-journal.ts). The retention needs no entry:
    // it finds what is due again by itself.
    if (action === "data.erase")
      await journalErasure(tx, project, detail.scope === "requester" ? "requester" : "tickets", {
        ticketIds: scope.ticketIds,
        ...(scope.email ? { requester: digest(scope.email) } : {}),
      });
    return measured;
  });
  await exportJournalSoon();
  // The files, after the commit: the ones that no row names any more.
  const objects = await removeObjects([...outcome.attachmentKeys, ...outcome.originalKeys]);
  return { counts: outcome.counts, objects, outOfReach: outcome.outOfReach };
}
// After a restore: erases again the tickets of an entry of the journal that the restored database still holds, and the
// portal records of the requester of the entry, whose address is known only by its digest.
export async function reapplyTicketErasure(
  project: string,
  ticketIds: readonly string[],
  requester: string | null,
) {
  const present = ticketIds.length
    ? (
        await db()
          .select({ id: tickets.id })
          .from(tickets)
          .where(and(eq(tickets.projectId, project), inArray(tickets.id, [...ticketIds])))
      ).map((row) => row.id)
    : [];
  if (requester)
    await db()
      .delete(participants)
      .where(
        and(
          sql`encode(sha256(convert_to(lower(${participants.email}), 'UTF8')), 'hex') = ${requester}`,
          inArray(
            participants.ticketId,
            db().select({ id: tickets.id }).from(tickets).where(eq(tickets.projectId, project)),
          ),
        ),
      );
  if (!present.length) return { tickets: 0 };
  await run(
    "system",
    project,
    () => Promise.resolve({ project, ticketIds: present, email: null }),
    null,
    { scope: requester ? "requester" : "ticket" },
    "erasure.reapply",
  );
  return { tickets: present.length };
}
// For the retention of a project: erases tickets that are due, as the system, without a confirmation.
export const eraseTicketsAsSystem = (
  project: string,
  ticketIds: string[],
  detail: Record<string, unknown>,
) =>
  run(
    "system",
    project,
    () => Promise.resolve({ project, ticketIds, email: null }),
    null,
    detail,
    "retention.erase",
  );
export async function eraseTicket(principal: Principal, ticketId: string, input: unknown) {
  const { expected, requireJunk } = erasureConfirm.parse(input);
  const [row] = await db()
    .select({ projectId: tickets.projectId })
    .from(tickets)
    .where(eq(tickets.id, id.parse(ticketId)));
  if (!row) throw new DomainError("not_found", 404);
  const project = eraser(principal, row.projectId);
  const [numbered] = await db()
    .select({ number: tickets.number })
    .from(tickets)
    .where(eq(tickets.id, ticketId));
  return run(
    principal.id,
    project,
    () => Promise.resolve({ project, ticketIds: [ticketId], email: null }),
    expected,
    { scope: "ticket", ticket: numbered?.number ?? null },
    "data.erase",
    { requireJunk: requireJunk === true },
  );
}
export async function eraseRequester(principal: Principal, projectId: string, input: unknown) {
  const project = eraser(principal, projectId);
  const { email, expected } = requesterConfirm.parse(input);
  return run(
    principal.id,
    project,
    async (tx) => ({
      project,
      ticketIds: (
        await ticketsOf(tx, project, sql`lower(${tickets.requesterEmail}) = ${email}`)
      ).map((entry) => entry.id),
      email,
    }),
    expected,
    { scope: "requester", requester: digest(email) },
  );
}

// Permanently removes one quarantined inbound mail. The ingress row lock serializes with restore and processing;
// the project lock follows the same order as other erasures, and the raw object is removed only after commit and only
// if no remaining row refers to its key.
export async function eraseJunkIngress(principal: Principal, ingressId: string) {
  if (principal.kind !== "human" || !principal.active) throw new DomainError("forbidden", 403);
  const mailId = id.parse(ingressId);
  const allowed = allowedProjectIds(principal, "data.erase");
  if (allowed.length === 0) throw new DomainError("not_found", 404);
  const [candidate] = await db()
    .select({ projectId: ingress.projectId })
    .from(ingress)
    .where(and(eq(ingress.id, mailId), inArray(ingress.projectId, allowed)));
  if (!candidate) throw new DomainError("not_found", 404);
  const rawObjectKey = await db().transaction(async (tx) => {
    await lockErasureProject(tx, candidate.projectId);
    const [entry] = await tx
      .select({
        id: ingress.id,
        projectId: ingress.projectId,
        state: ingress.state,
        ticketId: ingress.ticketId,
        rawObjectKey: ingress.rawObjectKey,
      })
      .from(ingress)
      .where(and(eq(ingress.id, mailId), eq(ingress.projectId, candidate.projectId)))
      .for("update");
    if (!entry) throw new DomainError("not_found", 404);
    if (entry.state !== "junk" || entry.ticketId !== null) throw new DomainError("conflict", 409);
    const [job] = await tx
      .select({ id: jobs.id })
      .from(jobs)
      .where(
        and(eq(jobs.projectId, entry.projectId), sql`${jobs.payload}->>'ingressId' = ${entry.id}`),
      )
      .limit(1);
    if (job)
      await tx
        .delete(jobs)
        .where(
          and(
            eq(jobs.projectId, entry.projectId),
            sql`${jobs.payload}->>'ingressId' = ${entry.id}`,
          ),
        );
    const [deleted] = await tx
      .delete(ingress)
      .where(and(eq(ingress.id, entry.id), eq(ingress.state, "junk"), isNull(ingress.ticketId)))
      .returning({ id: ingress.id });
    if (!deleted) throw new DomainError("conflict", 409);
    await tx.insert(audit).values({
      projectId: entry.projectId,
      actorId: principal.id,
      action: "data.erase",
      targetId: entry.id,
      detail: { scope: "junk-ingress" },
    });
    return entry.rawObjectKey;
  });
  const objects = await removeObjects([rawObjectKey]);
  return { erased: true as const, objects };
}
