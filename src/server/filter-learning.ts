import { and, asc, eq } from "drizzle-orm";
import { z } from "zod";
import type { Tx } from "./changes";
import { db } from "./db";
import { connections, ingress, jobs, messages } from "./db/schema";
import { checkResult, noFilter, protectionOf } from "../domain/inbound-protection";
import { learnFilter, type FilterDeps } from "./spam-filter";
import { getObject } from "./storage";
// A person's decision about a mail teaches the filter service that judged it: moving a ticket to junk says
// spam, restoring a mail or a ticket says not spam. Only a mail that a filter service checked is reported,
// to the service of the connection that received it, with the project as the user of the statistics. The
// report is a job, so that a service that is away neither blocks nor loses the decision.
export const filterLearnJobType = "filter.learn";
const payload = z.object({ ingressId: z.uuid(), verdict: z.enum(["spam", "ham"]) });
const authentication = new Set(["spf", "dkim", "dmarc", "arc"]);
// Whether a filter service judged the mail (and answered), as stored with it.
function checkedByFilter(classification: Record<string, unknown> | null | undefined): boolean {
  const results = (classification?.checks as { results?: unknown } | undefined)?.results;
  const parsed = z.array(checkResult).safeParse(results);
  return (
    parsed.success &&
    parsed.data.some((entry) => !authentication.has(entry.source) && entry.failure === null)
  );
}
// Queues the report in the transaction of the decision, when a filter service checked the mail.
export async function queueFilterLearning(
  tx: Tx,
  entry: Pick<typeof ingress.$inferSelect, "id" | "projectId" | "classification">,
  verdict: "spam" | "ham",
) {
  if (!checkedByFilter(entry.classification)) return;
  await tx.insert(jobs).values({
    projectId: entry.projectId,
    type: filterLearnJobType,
    // Each decision is reported, also a second one that takes the first back.
    dedupKey: `filter-learn:${entry.id}:${verdict}:${String(Date.now())}`,
    payload: { ingressId: entry.id, verdict },
  });
}
// The mail with which a ticket started, for a decision about the whole ticket.
export async function firstIngressOf(tx: Tx, ticketId: string, projectId: string) {
  const [first] = await tx
    .select({ rawObjectKey: messages.rawObjectKey })
    .from(messages)
    .where(and(eq(messages.ticketId, ticketId), eq(messages.authorType, "customer")))
    .orderBy(asc(messages.createdAt))
    .limit(1);
  if (!first?.rawObjectKey) return null;
  const [entry] = await tx
    .select({
      id: ingress.id,
      projectId: ingress.projectId,
      classification: ingress.classification,
    })
    .from(ingress)
    .where(and(eq(ingress.projectId, projectId), eq(ingress.rawObjectKey, first.rawObjectKey)))
    .limit(1);
  return entry ?? null;
}
export async function runFilterLearning(
  data: unknown,
  deps: FilterDeps = {},
): Promise<"learned" | "known" | "skipped"> {
  const { ingressId, verdict } = payload.parse(data);
  const [entry] = await db().select().from(ingress).where(eq(ingress.id, ingressId));
  if (!entry) throw new Error("ingress_missing");
  if (!entry.connectionId) return "skipped";
  const [connection] = await db()
    .select({ config: connections.config })
    .from(connections)
    .where(eq(connections.id, entry.connectionId));
  const filter = protectionOf(connection?.config).filter ?? noFilter;
  if (filter.service === "none" || !filter.learn) return "skipped";
  const raw = await getObject(entry.rawObjectKey);
  const outcome = await learnFilter(raw, entry.projectId, verdict, deps);
  return outcome === "not_configured" ? "skipped" : outcome;
}
