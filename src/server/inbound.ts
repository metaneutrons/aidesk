import { queueInboundSuggestion } from "./operator-suggestions";
import { assertProjectOpen } from "./archive";
import { createHash } from "node:crypto";
import { and, desc, eq, gt, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { simpleParser, type AddressObject } from "mailparser";
import TurndownService from "turndown";
import type { Tx } from "./changes";
import { db } from "./db";
import { attachments, connections, ingress, jobs, messages, projects, tickets } from "./db/schema";
import { getObject, putObject } from "./storage";
import { extractReply } from "../domain/extraction";
import { classifyJunk } from "../domain/junk";
import { matchSender } from "../domain/sender-rules";
import { assemble, textLines, type ExtractResult, type JunkResult } from "../domain/intake";
import type { AiDeps } from "./ai-run";
import { runIntakeAi } from "./intake-ai";
import { attachmentRefusal, safeFilename } from "../domain/attachments";
import {
  acknowledgementInterval,
  acknowledgementText,
  isAutomaticMail,
} from "../domain/acknowledgement";
import {
  isMailjetReference,
  isMessageId,
  mailjetProviderId,
  normalizeSubject,
} from "../domain/threading";
import { activeTexts } from "./texts";
import { queueAgentRun } from "./agent-runs";
import { emitEvent } from "./webhooks";
import { parseDeliveryReport } from "../domain/bounce";
import { recordBounce } from "./delivery-failure";
import { fileRules } from "../domain/limits";
import { getLimits } from "./limits";
import { routeNewTicket } from "./routing";
import { senderPolicyOf } from "./sender-rules";
import {
  acknowledgeable,
  checkResult,
  decisiveCheck,
  deliveringAddress,
  filterVerdict,
  noFilter,
  protectionOf,
  worstVerdict,
  malwareDecision,
  noMalwareScan,
  scanPendingRefusal,
  type CheckResult,
  type MalwareDecision,
} from "../domain/inbound-protection";
import { checkWithFilter } from "./spam-filter";
import { scanMail, type MalwareDeps } from "./malware-scan";
import { queueMalwareRescan } from "./malware-rescan";
import { attachmentObjectKey } from "./attachment-objects";
import { checkAuthentication, checkHeaders, type CheckDeps } from "./inbound-checks";
import { decideLanguage, detectLanguage } from "../domain/language";
import { mayReopen, replyPolicyOf } from "../domain/reply-policy";
// Inbound mail, independent of the adapter that received it. The original is
// stored first, then the ingress record and its processing job are committed
// together. Processing is idempotent and may be retried.
export const maxRawBytes = 25 * 1024 * 1024;
export async function acceptInbound(input: {
  projectId: string;
  connectionId: string | null;
  // Namespaced by the adapter, for example imap:<connection>:<uidvalidity>:<uid>.
  externalKey: string;
  raw: Buffer;
  origin?: Record<string, unknown>;
}): Promise<{ ingressId: string; duplicate: boolean }> {
  if (input.raw.length === 0 || input.raw.length > maxRawBytes) throw new Error("inbound_size");
  // An archived project takes no mail: the adapter counts it as a poll that failed, and the mail stays where it is.
  await assertProjectOpen(input.projectId);
  const checksum = createHash("sha256").update(input.raw).digest("hex");
  const rawObjectKey = `inbound/${input.projectId}/${checksum}.eml`;
  await putObject(rawObjectKey, input.raw, "message/rfc822");
  return db().transaction(async (tx) => {
    const [created] = await tx
      .insert(ingress)
      .values({
        projectId: input.projectId,
        connectionId: input.connectionId,
        externalKey: input.externalKey,
        rawObjectKey,
        checksum,
        origin: input.origin ?? null,
      })
      .onConflictDoNothing({ target: [ingress.projectId, ingress.externalKey] })
      .returning({ id: ingress.id });
    if (!created) {
      const [existing] = await tx
        .select({ id: ingress.id })
        .from(ingress)
        .where(
          and(eq(ingress.projectId, input.projectId), eq(ingress.externalKey, input.externalKey)),
        );
      if (!existing) throw new Error("inbound_conflict");
      return { ingressId: existing.id, duplicate: true };
    }
    await tx.insert(jobs).values({
      projectId: input.projectId,
      type: "mail.ingest",
      dedupKey: `ingest:${created.id}`,
      payload: { ingressId: created.id },
    });
    return { ingressId: created.id, duplicate: false };
  });
}
function firstAddress(value: AddressObject | AddressObject[] | undefined) {
  const list = Array.isArray(value) ? value : value ? [value] : [];
  const entry = list.flatMap((item) => item.value).find((item) => item.address);
  return entry?.address
    ? { address: entry.address.toLowerCase(), name: entry.name || entry.address }
    : null;
}
function referenceIds(inReplyTo: string | undefined, references: string | string[] | undefined) {
  const all = [inReplyTo, ...(Array.isArray(references) ? references : [references])]
    .flatMap((value) => value?.split(/\s+/) ?? [])
    .filter((value) => isMessageId(value));
  return [...new Set(all)];
}
const turndown = new TurndownService({ codeBlockStyle: "fenced", headingStyle: "atx" });
// Signature blocks marked by Gmail and Outlook get the standard "-- "
// delimiter, so the extraction treats them like a plain-text signature.
turndown.addRule("signature", {
  filter: (node) =>
    node.nodeName === "DIV" &&
    (/\bgmail_signature\b/.test(node.getAttribute("class") ?? "") ||
      node.getAttribute("id") === "Signature"),
  replacement: (content) => `\n\n-- \n${content}\n`,
});
// HTML keeps lists, links and code better than the derived text part;
// quoted history becomes "> " lines that the extraction recognises.
export function htmlToMarkdown(html: string): string {
  return turndown.turndown(html);
}
// The ticket that a reply continues: a reference to one of its messages in this project, from the
// requester of the ticket. Claimed identifiers alone, or another sender, find none.
// Mailjet sets the Message-ID of its mails itself and does not document its form. If a reply names a mail
// of Mailjet but the id does not lead to a mail (the form changed, or the id was cut), the ticket is found
// by the sender and the subject: the latest ticket of this sender whose subject matches and that got a mail
// through Mailjet within thirty days.
const mailjetSubjectWindow = 30 * 24 * 3_600_000;
async function findByMailjetSubject(
  reader: Pick<Tx, "select">,
  projectId: string,
  subject: string,
  sender: string,
): Promise<typeof tickets.$inferSelect | undefined> {
  const wanted = normalizeSubject(subject);
  if (!wanted) return undefined;
  const rows = await reader
    .select({ ticket: tickets })
    .from(messages)
    .innerJoin(tickets, eq(tickets.id, messages.ticketId))
    .where(
      and(
        eq(tickets.projectId, projectId),
        isNull(tickets.trashedAt),
        sql`lower(${tickets.requesterEmail}) = ${sender}`,
        eq(messages.deliveryState, "sent"),
        sql`${messages.source}->'sent'->>'transport' = 'mailjet'`,
        gt(messages.createdAt, new Date(Date.now() - mailjetSubjectWindow)),
      ),
    )
    .orderBy(desc(messages.createdAt))
    .limit(50);
  return rows.find((row) => normalizeSubject(row.ticket.subject) === wanted)?.ticket;
}
async function findTarget(
  reader: Pick<Tx, "select">,
  projectId: string,
  references: string[],
  sender: string,
  subject: string,
  note?: (event: string) => void,
): Promise<typeof tickets.$inferSelect | undefined> {
  if (!references.length) return undefined;
  // Mailjet sets the Message-ID of its mails itself, so a reply names a mail that was sent through Mailjet
  // by an id that carries the numeric id of the message in the Mailjet API.
  const providerIds = [
    ...new Set(references.map(mailjetProviderId).filter((id): id is string => id !== null)),
  ];
  const [match] = await reader
    .select({ ticket: tickets })
    .from(messages)
    .innerJoin(tickets, eq(tickets.id, messages.ticketId))
    .where(
      and(
        eq(tickets.projectId, projectId),
        or(
          inArray(messages.receivedMessageId, references),
          inArray(sql<string>`${messages.source}->>'messageId'`, references),
          providerIds.length
            ? and(
                sql`${messages.source}->'sent'->>'transport' = 'mailjet'`,
                inArray(sql<string>`${messages.source}->'sent'->>'providerId'`, providerIds),
              )
            : undefined,
        ),
      ),
    )
    .orderBy(sql`${messages.createdAt} desc`)
    .limit(1);
  if (match)
    return !match.ticket.trashedAt && match.ticket.requesterEmail.toLowerCase() === sender
      ? match.ticket
      : undefined;
  if (!references.some(isMailjetReference)) return undefined;
  const bySubject = await findByMailjetSubject(reader, projectId, subject, sender);
  note?.(bySubject ? "inbound.mailjet_matched_by_subject" : "inbound.mailjet_reference_unresolved");
  return bySubject;
}
// A header value of the parser as text: most are strings, some are objects with a value.
function headerText(value: unknown): string {
  return typeof value === "string" ? value : "";
}
// What the stored results of an earlier run of this mail say, for a mail that is processed again.
function storedAi(classification: Record<string, unknown> | null) {
  const ai = classification?.ai;
  return typeof ai === "object" && ai !== null
    ? (ai as { extract?: ExtractResult; junk?: JunkResult })
    : undefined;
}
// The results of the checks of an earlier run of this mail, for a mail that is processed again.
function storedChecks(classification: Record<string, unknown> | null): CheckResult[] | null {
  const stored = classification?.checks;
  if (typeof stored !== "object" || stored === null || !("results" in stored)) return null;
  const parsed = checkResult.array().safeParse(stored.results);
  return parsed.success ? parsed.data : null;
}
// The checks of the connection that received the mail. A mail that a person restored from junk, and
// one from an allowed sender, is not checked; a mail without a connection, or from a connection that
// has no protection stored, neither. The results are stored before inbound processing decides, so a
// retry neither repeats the lookups nor decides differently.
async function runChecks(
  entry: typeof ingress.$inferSelect,
  raw: Buffer,
  headerLines: readonly { key: string; line: string }[],
  allowed: boolean,
  deps: CheckDeps,
): Promise<CheckResult[]> {
  const stored = storedChecks(entry.classification);
  if (stored) return stored;
  if (entry.classification?.restored || allowed || !entry.connectionId) return [];
  const [connection] = await db()
    .select({ config: connections.config })
    .from(connections)
    .where(eq(connections.id, entry.connectionId));
  const protection = protectionOf(connection?.config);
  const origin = entry.origin ?? {};
  const fromSession = origin.transport === "smtp";
  const text = (value: unknown) => (typeof value === "string" && value ? value : null);
  const headers = checkHeaders(headerLines);
  // The delivering server: from the SMTP session, otherwise from the Received header of a trusted host.
  const session = {
    ip: fromSession ? text(origin.remoteAddress) : null,
    helo: fromSession ? text(origin.helo) : null,
    envelopeFrom: fromSession ? text(origin.envelopeFrom) : null,
  };
  const hop = session.ip
    ? null
    : deliveringAddress(headers.received, protection.authentication.receivedBy);
  const delivery = {
    ...session,
    ip: session.ip ?? hop?.ip ?? null,
    helo: session.helo ?? hop?.helo ?? null,
  };
  const filter = protection.filter ?? noFilter;
  const [authentication, filtered] = await Promise.all([
    checkAuthentication(raw, protection.authentication, delivery, headers, deps),
    filter.service === "none" || filter.mode === "off"
      ? null
      : checkWithFilter(
          raw,
          entry.projectId,
          {
            ...delivery,
            recipients: Array.isArray(origin.recipients)
              ? origin.recipients.filter((value): value is string => typeof value === "string")
              : [],
          },
          deps.filter,
        ),
  ]);
  const filterResult = filtered ? filterVerdict(filter, filtered) : null;
  const results = [...authentication, ...(filterResult ? [filterResult] : [])];
  if (results.length)
    await db()
      .update(ingress)
      .set({
        classification: sql`coalesce(${ingress.classification}, '{}'::jsonb) || ${JSON.stringify({
          checks: { results, at: new Date().toISOString() },
        })}::jsonb`,
      })
      .where(eq(ingress.id, entry.id));
  return results;
}
// How long a mail waits for a scanner that does not answer before it is processed with its files waiting.
// The ingest job retries after one and five minutes; the first attempt after this window goes on.
const scanRetryWindowMs = 15 * 60 * 1000;
// The malware scan of the connection that received the mail. It runs for every mail of a connection that
// scans, an allowed sender's too, because a sender address proves nothing about a file. Nothing is stored
// from it: a retry scans again and decides alike.
async function scanForMalware(
  entry: typeof ingress.$inferSelect,
  raw: Buffer,
  files: readonly Buffer[],
  deps: MalwareDeps & { now?: Date },
): Promise<MalwareDecision | null> {
  if (!entry.connectionId) return null;
  const [connection] = await db()
    .select({ config: connections.config })
    .from(connections)
    .where(eq(connections.id, entry.connectionId));
  const settings = protectionOf(connection?.config).malware ?? noMalwareScan;
  if (settings.scan === "off") return null;
  const found = await scanMail(raw, files, deps);
  const waited = (deps.now ?? new Date()).getTime() - entry.receivedAt.getTime();
  // Within the window the job fails and is tried again; the code says why.
  if ("failure" in found && waited < scanRetryWindowMs) throw new Error(found.failure);
  return malwareDecision(settings, found, files.length, Boolean(entry.classification?.restored));
}
// What the checks say about a mail, kept with its message: the verdict that counted, the reasons of
// every check that found something, and the results themselves.
function checkSummary(results: readonly CheckResult[]) {
  return {
    verdict: worstVerdict(results),
    reasons: [...new Set(results.flatMap((entry) => entry.reasons))],
    failed: results.some((entry) => entry.failure !== null),
    results,
  };
}
export type IngestOutcome =
  "created" | "appended" | "reopened" | "duplicate" | "follow_up" | "junk" | "bounced" | "report";
export async function processIngress(
  ingressId: string,
  deps: AiDeps & { checks?: CheckDeps; malware?: MalwareDeps & { now?: Date } } = {},
): Promise<IngestOutcome | "done"> {
  const [entry] = await db().select().from(ingress).where(eq(ingress.id, ingressId));
  if (!entry) throw new Error("ingress_missing");
  if (entry.state !== "queued") return "done";
  const raw = await getObject(entry.rawObjectKey);
  const mail = await simpleParser(raw);
  const sender = firstAddress(mail.from);
  if (!sender) {
    await db().update(ingress).set({ state: "review" }).where(eq(ingress.id, entry.id));
    throw new Error("inbound_sender_missing");
  }
  const messageId = isMessageId(mail.messageId) ? mail.messageId : null;
  const body =
    typeof mail.html === "string" && mail.html.trim()
      ? htmlToMarkdown(mail.html)
      : (mail.text ?? "");
  const text = body.trim() ? body : "(no text content)";
  const parser = extractReply(text);
  const references = referenceIds(mail.inReplyTo, mail.references);
  const subject = (mail.subject ?? "").trim() || "(no subject)";
  const receivedAt = entry.receivedAt;
  // What is known without a transaction, and what the AI steps of intake need: a mail that the
  // rules keep out, a delivery report and a copy of a mail that is already in are not asked
  // about, and a reply to a ticket is not asked whether it is junk.
  // The lists of senders of the project come first: a blocked sender is kept out, an allowed one is never taken for
  // junk, by the headers or by the model. A mail that a person restored from junk is not classified again.
  const senderPolicy = await senderPolicyOf(entry.projectId);
  const listed = matchSender(senderPolicy.rules, sender.address);
  const ruleVerdict = entry.classification?.restored
    ? null
    : listed?.kind === "block"
      ? { junk: true, reason: "blocked_sender" }
      : listed?.kind === "allow"
        ? null
        : classifyJunk(mail.headers, senderPolicy.sensitivity);
  // The checks of the connection: they run after the lists of senders (an allowed sender is not checked)
  // and before the model, which is not asked about a mail that a check already keeps out.
  const authentication = ruleVerdict?.junk
    ? []
    : await runChecks(entry, raw, mail.headerLines, listed?.kind === "allow", deps.checks ?? {});
  // The scan comes before any file is stored or anything is handed to a model.
  const malware = ruleVerdict?.junk
    ? null
    : await scanForMalware(
        entry,
        raw,
        mail.attachments.map((file) => file.content),
        deps.malware ?? {},
      );
  const checks = [...authentication, ...(malware ? [malware.result] : [])];
  const checkVerdict = worstVerdict(checks);
  const decisive = decisiveCheck(checks);
  const report = parseDeliveryReport(
    mail.headers.get("content-type"),
    mail.text ?? "",
    mail.attachments
      .filter((file) => ["text/rfc822-headers", "message/rfc822"].includes(file.contentType))
      .map((file) => file.content.toString("utf8")),
  );
  const [known] = messageId
    ? await db()
        .select({ id: messages.id })
        .from(messages)
        .innerJoin(tickets, eq(tickets.id, messages.ticketId))
        .where(
          and(eq(tickets.projectId, entry.projectId), eq(messages.receivedMessageId, messageId)),
        )
        .limit(1)
    : [];
  // A mail that the checks keep out costs no model call: one they reject is kept out in any case, one
  // they call spam unless it continues a ticket.
  const checksKeepOut =
    !entry.classification?.restored &&
    (checkVerdict === "reject" ||
      (checkVerdict === "spam" &&
        !(await findTarget(db(), entry.projectId, references, sender.address, subject))));
  const ai =
    ruleVerdict?.junk || report?.originalMessageId || known || checksKeepOut
      ? { extract: null, junk: null }
      : await runIntakeAi(
          {
            projectId: entry.projectId,
            ingressId: entry.id,
            subject,
            from: `${sender.name} <${sender.address}>`,
            body: text,
            attachments: mail.attachments.length,
            signals: [
              // The parser gathers the List-* headers under `list`.
              ...(mail.headers.has("list") ? ["list-unsubscribe"] : []),
              ...(/^(bulk|list|junk)$/i.test(headerText(mail.headers.get("precedence")))
                ? ["precedence-bulk"]
                : []),
              ...(mail.headers.has("auto-submitted") ? ["auto-submitted"] : []),
            ],
            wantJunk:
              !entry.classification?.restored &&
              listed?.kind !== "allow" &&
              !(await findTarget(db(), entry.projectId, references, sender.address, subject)),
            stored: storedAi(entry.classification),
          },
          deps,
        );
  // The new content: what the model chose, from the lines of the mail, when it chose well;
  // otherwise what the parser found. The parser result stays with the message either way.
  const chosen = ai.extract?.state === "ok" ? assemble(textLines(text), ai.extract.keep) : null;
  const extraction =
    ai.extract?.state === "ok" && chosen !== null
      ? { markdown: chosen, trimmed: chosen !== text.trim(), uncertain: ai.extract.uncertain }
      : parser;
  const detection = detectLanguage(extraction.markdown);
  // Files are stored before the transaction, like the original, under their
  // checksum; storing the same file again is harmless. Refused files are not
  // stored at all.
  const rules = fileRules(await getLimits());
  const files = mail.attachments.map((file, index) => {
    const filename = safeFilename(file.filename, index);
    const contentType = (file.contentType || "application/octet-stream").toLowerCase();
    return {
      filename,
      contentType,
      size: file.content.length,
      checksum: createHash("sha256").update(file.content).digest("hex"),
      inline: file.contentDisposition === "inline",
      contentId: file.cid ? file.cid.slice(0, 200) : null,
      // The scan's refusal comes first: an infected file is never stored, one that waits is stored unnamed.
      refusal:
        malware?.refusals.get(index) ??
        attachmentRefusal({ filename, contentType, size: file.content.length }, index, rules),
      content: file.content,
    };
  });
  for (const file of files)
    if (!file.refusal || file.refusal === scanPendingRefusal)
      await putObject(
        attachmentObjectKey(entry.projectId, file.checksum),
        file.content,
        "application/octet-stream",
      );
  return db().transaction(async (tx) => {
    // Serialise processing per project so duplicates and threading decisions
    // see each other's results.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`ingest:${entry.projectId}`}))`);
    const [current] = await tx
      .select({ state: ingress.state })
      .from(ingress)
      .where(eq(ingress.id, entry.id))
      .for("update");
    if (current?.state !== "queued") return "done";
    const finish = async (ticketId: string | null, state: string, outcome: IngestOutcome) => {
      await tx
        .update(ingress)
        .set({
          state,
          ticketId,
          parsed: { messageId, from: sender.address, subject, references, outcome },
        })
        .where(eq(ingress.id, entry.id));
      return outcome;
    };
    if (messageId) {
      const [seen] = await tx
        .select({ ticketId: messages.ticketId })
        .from(messages)
        .innerJoin(tickets, eq(tickets.id, messages.ticketId))
        .where(
          and(eq(tickets.projectId, entry.projectId), eq(messages.receivedMessageId, messageId)),
        )
        .limit(1);
      if (seen) return finish(seen.ticketId, "duplicate", "duplicate");
    }
    // A byte-identical copy of a mail a person restored from junk, such as the
    // original moved back into the polled mailbox, is the same message.
    if (!entry.classification?.restored) {
      const [restoredCopy] = await tx
        .select({ id: ingress.id, ticketId: ingress.ticketId })
        .from(ingress)
        .where(
          and(
            eq(ingress.projectId, entry.projectId),
            eq(ingress.checksum, entry.checksum),
            ne(ingress.id, entry.id),
            sql`${ingress.classification} ? 'restored'`,
          ),
        )
        .limit(1);
      if (restoredCopy) return finish(restoredCopy.ticketId, "duplicate", "duplicate");
    }
    // Junk stays out of the inbox: no ticket, nothing added to an existing
    // ticket, no acknowledgement. A restored mail is not classified again.
    const keepOut = async (reason: string, by: "rules" | "checks" | "ai") => {
      // The original in an IMAP mailbox follows into its junk folder.
      if (entry.origin?.kind === "imap")
        await tx.insert(jobs).values({
          projectId: entry.projectId,
          type: "mail.junk_sync",
          dedupKey: `junk-sync:${entry.id}:junk`,
          payload: { ingressId: entry.id },
        });
      // Merged into what is stored, which holds the results of the AI steps.
      await tx
        .update(ingress)
        .set({
          classification: sql`coalesce(${ingress.classification}, '{}'::jsonb) || ${JSON.stringify({
            verdict: "junk",
            reason,
            source: by,
            at: new Date().toISOString(),
          })}::jsonb`,
        })
        .where(eq(ingress.id, entry.id));
      return finish(null, "junk", "junk");
    };
    if (ruleVerdict?.junk) return keepOut(ruleVerdict.reason ?? "rules", "rules");
    // A delivery report for one of our sent messages belongs to that message,
    // not to a new ticket. It must name our identifier and the recipient we
    // wrote to; anything else is processed like other mail.
    if (report?.originalMessageId) {
      const [sent] = await tx
        .select({ message: messages, ticket: tickets })
        .from(messages)
        .innerJoin(tickets, eq(tickets.id, messages.ticketId))
        .where(
          and(
            eq(tickets.projectId, entry.projectId),
            inArray(messages.deliveryState, ["sent", "review"]),
            sql`${messages.source}->>'messageId' = ${report.originalMessageId}`,
          ),
        )
        .limit(1)
        .for("update", { of: [messages, tickets] });
      const addressed = sent?.ticket.requesterEmail.toLowerCase() === report.recipient;
      if (sent && addressed) {
        // Further reports about a failure already recorded change nothing.
        if (
          sent.ticket.trashedAt ||
          report.action !== "failed" ||
          sent.message.source.deliveryError === "bounced"
        )
          return finish(sent.ticket.id, "processed", "report");
        await recordBounce(tx, sent, {
          status: report.status,
          diagnostic: report.diagnostic,
          at: receivedAt,
        });
        return finish(sent.ticket.id, "processed", "bounced");
      }
    }
    // A reply continues a ticket only through a reference to one of its
    // messages in this project and only from the ticket's requester. Claimed
    // identifiers alone, or another sender, start a separate ticket.
    const candidate = await findTarget(
      tx,
      entry.projectId,
      references,
      sender.address,
      subject,
      (event) => {
        console.log(JSON.stringify({ event, ingressId: entry.id }));
      },
    );
    // A customer reply arriving after a ticket was trashed becomes a new ticket.
    // The row lock orders that decision with a simultaneous move or restoration.
    const [target] = candidate
      ? await tx
          .select()
          .from(tickets)
          .where(and(eq(tickets.id, candidate.id), isNull(tickets.trashedAt)))
          .for("update")
      : [];
    // The model's verdict can only add to the rules: a mail that starts a ticket and that it
    // calls junk stays out of the inbox, where a person can restore it. A reply to a ticket was
    // not asked about, and what it was not sure about is a ticket like any other, marked.
    // What the checks of the connection found: a mail they reject is kept out, a reply to a ticket too; one
    // they call spam is kept out when it starts a ticket. A mail that a person restored is not refused twice.
    if (
      !entry.classification?.restored &&
      (checkVerdict === "reject" || (checkVerdict === "spam" && !target))
    )
      return keepOut(decisive?.reasons[0] ?? `${decisive?.source ?? "check"}_failed`, "checks");
    if (!target && ai.junk?.state === "junk") return keepOut(ai.junk.reason, "ai");
    // What a reply to a resolved ticket does is the project's policy. A mail that a person restored from junk
    // is taken as a reply that reopens within the window, whatever the policy says: it is not refused twice.
    const [policySource] = target
      ? await tx
          .select({ settings: projects.settings })
          .from(projects)
          .where(eq(projects.id, entry.projectId))
      : [];
    const replyPolicy = replyPolicyOf(policySource?.settings ?? {});
    if (
      target?.status === "resolved" &&
      replyPolicy.mode === "refuse" &&
      !entry.classification?.restored
    )
      return keepOut("reply_to_resolved", "rules");
    const usedAi = ai.extract?.state === "ok" && chosen !== null;
    const source = {
      from: sender.address,
      subject,
      extraction: usedAi ? "ai" : "parser",
      trimmed: extraction.trimmed,
      uncertain: extraction.uncertain,
      // What the AI step did, when it ran: the parser result stays, so a person can compare, and
      // a failure says why the parser result was kept.
      ...(ai.extract?.state === "ok" && usedAi
        ? {
            parser: {
              markdown: parser.markdown,
              trimmed: parser.trimmed,
              uncertain: parser.uncertain,
            },
            aiExtraction: { runId: ai.extract.runId },
          }
        : {}),
      ...(ai.extract && !usedAi
        ? {
            extractionFailure: ai.extract.state === "ok" ? "bad_selection" : ai.extract.code,
          }
        : {}),
      attachments: mail.attachments.length,
      languageDetection: { language: detection.language, reason: detection.reason },
      ...(checks.length ? { checks: checkSummary(checks) } : {}),
    };
    // The messages this mail added, announced once the ticket is known.
    const messageIds: string[] = [];
    const insertMessage = async (
      ticketId: string,
      language: string,
      followUpOf?: string,
      decision?: object,
    ) => {
      const [message] = await tx
        .insert(messages)
        .values({
          ticketId,
          authorType: "customer",
          authorName: sender.name,
          authorEmail: sender.address,
          markdown: extraction.markdown,
          language,
          receivedMessageId: messageId,
          rawObjectKey: entry.rawObjectKey,
          deliveryState: "received",
          source: { ...source, ...(followUpOf ? { followUpOf } : {}), ...decision },
          createdAt: receivedAt,
        })
        .returning({ id: messages.id });
      if (!message) throw new Error("message_creation_failed");
      messageIds.push(message.id);
      if (files.length)
        await tx.insert(attachments).values(
          files.map((file, position) => ({
            messageId: message.id,
            position,
            projectId: entry.projectId,
            filename: file.filename,
            contentType: file.contentType,
            size: file.size,
            checksum: file.checksum,
            objectKey: file.refusal ? null : attachmentObjectKey(entry.projectId, file.checksum),
            inline: file.inline,
            contentId: file.contentId,
            refusal: file.refusal,
          })),
        );
      if (files.some((file) => file.refusal === scanPendingRefusal))
        await queueMalwareRescan(tx, entry.projectId, message.id);
    };
    const recentlyResolved =
      target?.status === "resolved" &&
      mayReopen(
        replyPolicy.mode === "refuse" ? { ...replyPolicy, mode: "reopen" } : replyPolicy,
        target.resolvedAt,
        receivedAt,
      );
    if (target && (target.status !== "resolved" || recentlyResolved)) {
      // The ticket keeps its language; the message records what it was written in.
      await insertMessage(target.id, detection.language ?? target.language);
      await tx
        .update(tickets)
        .set({
          status: "open",
          resolvedAt: null,
          // The obligation starts at the first still-unanswered message.
          pendingSince: target.pendingSince ?? receivedAt,
          revision: sql`${tickets.revision} + 1`,
          updatedAt: new Date(),
        })
        .where(eq(tickets.id, target.id));
      await emitEvent(tx, entry.projectId, "message.received", {
        ticketId: target.id,
        number: target.number,
        messageId: messageIds[0] ?? null,
        channel: "email",
      });
      if (target.status !== "open")
        await emitEvent(tx, entry.projectId, "ticket.status_changed", {
          ticketId: target.id,
          number: target.number,
          from: target.status,
          to: "open",
        });
      // A managed agent that works the ticket answers the new message.
      await queueAgentRun(tx, target.id, "message");
      return finish(target.id, "processed", recentlyResolved ? "reopened" : "appended");
    }
    const [project] = await tx
      .select({
        name: projects.name,
        slug: projects.slug,
        color: projects.color,
        defaultLanguage: projects.defaultLanguage,
        settings: projects.settings,
      })
      .from(projects)
      .where(eq(projects.id, entry.projectId));
    // A new ticket takes the language of its first message when that is clear,
    // otherwise the project's default. The outcome is kept visible.
    const decision = decideLanguage({
      detection,
      projectDefault: project?.defaultLanguage ?? "en",
    });
    const language = decision.language;
    const [ticket] = await tx
      .insert(tickets)
      .values({
        projectId: entry.projectId,
        subject,
        requesterEmail: sender.address,
        requesterName: sender.name,
        language,
        pendingSince: receivedAt,
      })
      .returning({ id: tickets.id, number: tickets.number, revision: tickets.revision });
    if (!ticket) throw new Error("ticket_creation_failed");
    // A reply to a ticket resolved long ago starts a linked follow-up.
    await insertMessage(ticket.id, language, target?.id, {
      languageDecision: { source: decision.source, undecided: decision.undecided },
      // What the model said about junk, when it was asked: a mail it was not sure about, or
      // that it could not judge, is in the inbox and is not acknowledged.
      ...(ai.junk
        ? {
            junkCheck:
              ai.junk.state === "failed"
                ? { result: "failed", code: ai.junk.code }
                : {
                    result: ai.junk.state === "support" ? "clean" : "uncertain",
                    reason: ai.junk.reason,
                  },
          }
        : {}),
    });
    // An enabled project acknowledges a new ticket through its outgoing
    // connection, never to automatic mail and at most once an hour per sender.
    const connectionId = project?.settings.outboundConnectionId;
    if (
      project?.settings.acknowledgements === true &&
      typeof connectionId === "string" &&
      !isAutomaticMail(mail.headers, sender.address) &&
      // Nor a mail that a check marked, or that a check could not judge: the sender may be forged.
      acknowledgeable(checks) &&
      // A mail that the model could not clear is not answered by the product before a person
      // has looked at it.
      (ai.junk === null || ai.junk.state === "support")
    ) {
      const [recent] = await tx
        .select({ id: messages.id })
        .from(messages)
        .innerJoin(tickets, eq(tickets.id, messages.ticketId))
        .where(
          and(
            eq(tickets.projectId, entry.projectId),
            eq(tickets.requesterEmail, sender.address),
            eq(messages.authorType, "system"),
            sql`${messages.source}->>'kind' = 'acknowledgement'`,
            sql`${messages.createdAt} > now() - make_interval(secs => ${acknowledgementInterval / 1000})`,
          ),
        )
        .limit(1);
      if (!recent) {
        const [acknowledgement] = await tx
          .insert(messages)
          .values({
            ticketId: ticket.id,
            authorType: "system",
            authorName: project.name,
            markdown: acknowledgementText(
              language,
              ticket.number,
              (await activeTexts(entry.projectId, language)).acknowledgement,
            ),
            language,
            deliveryState: "queued",
            source: { kind: "acknowledgement" },
          })
          .returning({ id: messages.id });
        if (!acknowledgement) throw new Error("acknowledgement_creation_failed");
        await tx.insert(jobs).values({
          projectId: entry.projectId,
          type: "mail.send",
          dedupKey: `acknowledgement:${ticket.id}`,
          payload: {
            ticketId: ticket.id,
            messageId: acknowledgement.id,
            connectionId,
            actorId: "system",
            actorKind: "system",
            expectedRevision: ticket.revision,
            resolve: false,
          },
        });
      }
    }
    await emitEvent(tx, entry.projectId, "ticket.created", {
      ticketId: ticket.id,
      number: ticket.number,
      subject,
      language,
    });
    await emitEvent(tx, entry.projectId, "message.received", {
      ticketId: ticket.id,
      number: ticket.number,
      messageId: messageIds[0] ?? null,
      channel: "email",
    });
    // The rules of the project give the new ticket its assignee, its priority and its category.
    await routeNewTicket(
      tx,
      { id: ticket.id, projectId: entry.projectId, number: ticket.number },
      {
        sender: sender.address,
        language,
        subject,
      },
    );
    if (project && (ai.junk === null || ai.junk.state === "support"))
      await queueInboundSuggestion(tx, { ...project, id: entry.projectId }, ticket.id);
    return finish(ticket.id, "processed", target ? "follow_up" : "created");
  });
}
