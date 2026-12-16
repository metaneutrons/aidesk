"use client";
import { useEffect, useRef, useState } from "react";
import type { ComposeFile } from "../domain/compose-attachments";
import type { Mention } from "./mention-picker";
import type { CompositionDrafts } from "./use-composition-drafts";
import { useTicketDraft } from "./ticket-draft";

interface Ticket {
  id: string;
  projectId: string;
  revision: number;
}
type Audience = "reply" | "note";

export function useWorkspaceTicketDraft(
  operator: string,
  ticketId: string | null,
  ticket: Ticket | null,
  drafts: CompositionDrafts,
) {
  const local = useTicketDraft(operator, ticketId);
  const localIds = useRef(new Map<string, string>());
  const matchesTicket = ticket?.id === ticketId;
  const syncable = drafts.enabled && matchesTicket;
  const { pending, remote } = drafts.cache;
  const [picked, setPicked] = useState<{ ticketId: string; audience: Audience; id: string }>();
  const [opening, setOpening] = useState<{
    ticketId: string;
    audience: Audience;
    id: string;
  } | null>(null);
  useEffect(() => {
    if (opening?.ticketId !== ticketId || !local.ready) return;
    local.setAudience(opening.audience);
    setOpening(null);
  }, [opening, ticketId, local.ready, local.setAudience]);
  function choices(audience: Audience) {
    const pendingIds = Object.entries(pending).flatMap(([id, candidate]) =>
      candidate?.write.kind === audience && candidate.write.ticketId === ticketId ? [id] : [],
    );
    const serverIds = Object.values(remote)
      .flatMap((candidate) =>
        candidate?.kind === audience && candidate.ticketId === ticketId ? [candidate] : [],
      )
      .sort((left, right) => right.lastHumanEditAt.localeCompare(left.lastHumanEditAt))
      .map((candidate) => candidate.id);
    const ids = [...new Set([...pendingIds, ...serverIds])];
    const active = ids.filter((copyId) => !pending[copyId]?.discarded);
    const chosen = picked?.ticketId === ticketId && picked.audience === audience ? picked.id : "";
    const id = active.includes(chosen) ? chosen : (active[0] ?? ids[0]);
    const copies = active.map((copyId) => ({
      id: copyId,
      text: pending[copyId]?.write.contentMarkdown ?? remote[copyId]?.contentMarkdown ?? "",
    }));
    return {
      id,
      copies,
      existing: id ? pending[id] : undefined,
      server: id ? remote[id] : undefined,
    };
  }
  const audience = local.internal ? "note" : "reply";
  const { id, existing, server, copies } = choices(audience);
  const text =
    local.needsAudience || !syncable
      ? local.text
      : existing?.discarded
        ? ""
        : (existing?.write.contentMarkdown ?? server?.contentMarkdown ?? local.text);

  const [localFiles, setLocalFiles] = useState<Record<string, ComposeFile[]>>({});
  const fileKey = JSON.stringify([operator, ticketId, audience]);
  const attachments = syncable
    ? existing?.discarded
      ? []
      : (existing?.write.attachments ?? server?.attachments ?? [])
    : (localFiles[fileKey] ?? []);
  function edit(value: string, files = attachments) {
    if (!syncable || !drafts.ready || local.needsAudience) {
      local.edit(value);
      return;
    }
    const key = `${ticket.id}:${audience}`;
    const draftId = existing?.discarded
      ? (localIds.current.get(key) ?? crypto.randomUUID())
      : (id ?? localIds.current.get(key) ?? crypto.randomUUID());
    localIds.current.set(key, draftId);
    drafts.edit(draftId, {
      kind: audience,
      ticketId: ticket.id,
      projectId: ticket.projectId,
      expectedVersion: server?.version ?? null,
      // Retain the conversation revision the draft was written against.
      baseTicketRevision:
        existing?.write.kind === audience
          ? existing.write.baseTicketRevision
          : (server?.baseTicketRevision ?? ticket.revision),
      contentMarkdown: value,
      attachments: files,
      snoozedUntil: existing?.write.snoozedUntil ?? server?.snoozedUntil ?? null,
    });
    local.clearSyncedText(audience);
  }

  return {
    ...local,
    attachments,
    attachmentRejected: syncable && existing?.attachmentRejected,
    setAttachments: (files: ComposeFile[]) => {
      if (syncable) edit(text, files);
      else setLocalFiles((prev) => ({ ...prev, [fileKey]: files }));
    },
    text,
    ready: local.ready && (!syncable || drafts.ready),
    edit,
    version: existing?.write.expectedVersion ?? server?.version ?? 0,
    activeDraft: id,
    copies: syncable && !local.needsAudience ? copies : [],
    chooseCopy: (chosen: string) => {
      if (ticketId) setPicked({ ticketId, audience, id: chosen });
    },
    setAudience: (chosen: Audience) => {
      if (syncable && !drafts.ready) return;
      if (syncable && local.needsAudience) {
        drafts.edit(crypto.randomUUID(), {
          kind: chosen,
          projectId: ticket.projectId,
          ticketId: ticket.id,
          baseTicketRevision: ticket.revision,
          expectedVersion: null,
          contentMarkdown: local.text,
          snoozedUntil: null,
        });
      }
      local.setAudience(chosen);
    },
    addMention: (person: Mention) => {
      local.addMention(person);
      if (syncable) edit(`${text}${text && !/\s$/.test(text) ? " " : ""}@${person.name} `);
    },
    clearSent: (sentAudience: Audience, sentText: string) => {
      setLocalFiles((prev) => ({ ...prev, [fileKey]: [] }));
      local.clearSent(sentAudience, sentText, syncable);
      const slot = choices(sentAudience);
      const currentText = slot.existing?.write.contentMarkdown ?? slot.server?.contentMarkdown;
      if (syncable && slot.id && currentText === sentText) {
        localIds.current.delete(`${ticket.id}:${sentAudience}`);
        drafts.discard(slot.id, sentText, attachments);
      }
    },
    conflict: syncable && id ? existing?.conflict : undefined,
    resolve:
      syncable && id
        ? (choice: "local" | "server") => {
            const resolved = drafts.resolve(id, choice);
            localIds.current.delete(`${ticket.id}:${audience}`);
            if (resolved) setPicked({ ticketId: ticket.id, audience, id: resolved });
          }
        : undefined,
    openDraft: (draftTicketId: string, draftAudience: Audience, draftId: string) => {
      const selectedDraft = {
        ticketId: draftTicketId,
        audience: draftAudience,
        id: draftId,
      };
      setPicked(selectedDraft);
      setOpening(selectedDraft);
    },
    status: drafts.status,
    storageUnavailable: drafts.storageUnavailable,
  };
}
