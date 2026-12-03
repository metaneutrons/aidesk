import { reapplyJunkIngress, reapplyTicketErasure } from "./erasure";
import { readErasureJournal, type JournalEntry } from "./erasure-journal";
import { reapplyMessageErasure } from "./message-erasure";
import { reapplyProjectDeletion } from "./project-delete";

// After a restore (see erasure-journal.ts): goes through the journal in the storage, oldest first, and erases again
// what the restored database still holds. Each step is a no-op when there is nothing left, so it can run as often as
// needed; an entry that fails is reported and the others still run.
export interface Reapplied {
  entries: number;
  tickets: number;
  messages: number;
  ingress: number;
  drafts: number;
  portalRecords: number;
  projects: number;
  failed: { id: string; kind: JournalEntry["kind"] }[];
}
export async function reapplyErasures(
  options: { since?: Date; projectIds?: readonly string[] } = {},
): Promise<Reapplied> {
  const entries = (await readErasureJournal(options.since)).filter(
    (entry) => !options.projectIds || options.projectIds.includes(entry.projectId),
  );
  const result: Reapplied = {
    entries: entries.length,
    tickets: 0,
    messages: 0,
    ingress: 0,
    drafts: 0,
    portalRecords: 0,
    projects: 0,
    failed: [],
  };
  for (const entry of entries) {
    try {
      if (entry.kind === "project")
        result.projects += (await reapplyProjectDeletion(entry.projectId)).projects;
      else if (entry.kind === "message" && entry.messageId)
        result.messages += (await reapplyMessageErasure(entry.messageId)).messages;
      else if (entry.kind === "junk-ingress") {
        const ingressId = entry.ingressIds[0];
        if (!ingressId) throw new Error("junk_ingress_id_missing");
        result.ingress += (await reapplyJunkIngress(entry.projectId, ingressId)).ingress;
      } else if (entry.kind === "tickets" || entry.kind === "requester") {
        const replayed = await reapplyTicketErasure(entry.projectId, entry);
        result.tickets += replayed.tickets;
        result.ingress += replayed.ingress;
        result.drafts += replayed.drafts;
        result.portalRecords += replayed.portalRecords;
      }
    } catch {
      result.failed.push({ id: entry.id, kind: entry.kind });
    }
  }
  return result;
}
