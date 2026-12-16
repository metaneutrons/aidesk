"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { z } from "zod";
import {
  operatorDraftResponse,
  operatorDraftSyncResponse,
  operatorDraftWrite,
  type OperatorDraft,
  type OperatorDraftWrite,
} from "../domain/operator-drafts";
import { emptyDraftCache, readDraftCache, writeDraftCache, type DraftCache } from "./draft-cache";

type Status = "loading" | "ready" | "offline" | "unavailable";
const conflictReply = z.object({ draft: operatorDraftResponse });
function without<T>(values: Record<string, T>, id: string): Record<string, T> {
  return Object.fromEntries(Object.entries(values).filter(([key]) => key !== id));
}
const localIndex = (id: string) => `/api/v1/me/drafts/${id}`;

export function draftWriteFrom(draft: OperatorDraft): OperatorDraftWrite {
  const shared = {
    projectId: draft.projectId,
    expectedVersion: draft.version,
    contentMarkdown: draft.contentMarkdown,
    attachments: draft.attachments,
    snoozedUntil: draft.snoozedUntil,
  };
  if (draft.kind === "firstEmail")
    return {
      ...shared,
      kind: "firstEmail",
      recipientName: draft.recipientName ?? "",
      recipientEmail: draft.recipientEmail ?? "",
      subject: draft.subject ?? "",
    };
  if (!draft.ticketId || !draft.baseTicketRevision) throw new Error("invalid_ticket_draft");
  return {
    ...shared,
    kind: draft.kind,
    ticketId: draft.ticketId,
    baseTicketRevision: draft.baseTicketRevision,
  };
}

function sameContent(server: OperatorDraft, local: OperatorDraftWrite) {
  const compared = operatorDraftWrite.safeParse({ ...local, attachments: local.attachments ?? [] });
  return (
    compared.success &&
    JSON.stringify(
      operatorDraftWrite.parse({
        ...draftWriteFrom(server),
        attachments: server.attachments ?? [],
        expectedVersion: null,
      }),
    ) === JSON.stringify({ ...compared.data, expectedVersion: null })
  );
}

export function useCompositionDrafts(operator: string, enabled: boolean) {
  const current = useRef<DraftCache>(emptyDraftCache);
  const [cache, setCache] = useState<DraftCache>(emptyDraftCache);
  const [status, setStatus] = useState<Status>(enabled ? "loading" : "unavailable");
  const [storageUnavailable, setStorageUnavailable] = useState(false);
  const [ready, setReady] = useState(false);
  const [revision, retry] = useState(0);
  const cursor = useRef<string | null>(null);
  const writing = useRef<Promise<void>>(Promise.resolve());
  const flight = useRef<AbortController | null>(null);
  const queued = useRef(false);
  const localSaves = useRef(new WeakSet());

  const update = useCallback(
    (value: DraftCache) => {
      const before = current.current;
      current.current = value;
      setCache(value);
      writing.current = writing.current
        .then(() => writeDraftCache(operator, before, value))
        .catch(() => {
          setStorageUnavailable(true);
        });
    },
    [operator],
  );

  useEffect(() => {
    if (!enabled) return;
    let active = true;
    void readDraftCache(operator)
      .then((value) => {
        if (!active) return;
        current.current = value;
        setCache(value);
      })
      .catch(() => {
        if (active) setStorageUnavailable(true);
      })
      .finally(() => {
        if (active) setReady(true);
      });
    return () => {
      active = false;
    };
  }, [enabled, operator]);

  const sync = useCallback(async () => {
    if (!enabled || !ready || flight.current) {
      if (flight.current) queued.current = true;
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    const aborted = () => controller.signal.aborted;
    const pendingNow = (id: string) => current.current.pending[id];
    flight.current = controller;
    try {
      await writing.current;
      const params = new URLSearchParams();
      if (cursor.current) params.set("cursor", cursor.current);
      const response = await fetch(`/api/v1/me/drafts/changes?${params.toString()}`, { signal });
      if ([401, 403, 404].includes(response.status)) {
        setStatus("unavailable");
        return;
      }
      if (!response.ok) throw new Error("draft_sync_unavailable");
      const received = operatorDraftSyncResponse.parse(await response.json());
      if (aborted()) return;
      const allowed = new Set(received.activeIds);
      const remote = Object.fromEntries(
        Object.entries(received.reset ? {} : current.current.remote).filter(([id]) =>
          allowed.has(id),
        ),
      );
      for (const draft of received.changes)
        if (!draft.discardedAt && allowed.has(draft.id)) remote[draft.id] = draft;
      cursor.current = received.cursor;
      update({ ...current.current, remote });
      for (const [id, pending] of Object.entries(current.current.pending)) {
        if (aborted()) return;
        if (!pending || pending.conflict || current.current.pending[id] !== pending) continue;
        const body = operatorDraftWrite.safeParse(pending.write);
        if (!pending.discarded && !body.success) continue;
        if (
          !pending.discarded &&
          pending.write.expectedVersion === null &&
          pending.write.kind !== "firstEmail" &&
          !remote[id]
        ) {
          const { kind, ticketId } = pending.write;
          const otherCopy = Object.values(remote).find(
            (candidate) => candidate?.kind === kind && candidate.ticketId === ticketId,
          );
          if (otherCopy) {
            const writes = sameContent(otherCopy, pending.write)
              ? without(current.current.pending, id)
              : { ...current.current.pending, [id]: { ...pending, conflict: otherCopy } };
            update({ ...current.current, pending: writes });
            continue;
          }
        }
        let expectedVersion = pending.write.expectedVersion;
        if (pending.discarded && expectedVersion === null) {
          const saved = remote[id];
          if (!saved) {
            update({ ...current.current, pending: without(current.current.pending, id) });
            continue;
          }
          if (!sameContent(saved, pending.write)) {
            update({
              ...current.current,
              pending: { ...current.current.pending, [id]: { ...pending, conflict: saved } },
            });
            continue;
          }
          expectedVersion = saved.version;
        }
        const result = await fetch(localIndex(id), {
          signal,
          method: pending.discarded ? "DELETE" : "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(pending.discarded ? { expectedVersion } : pending.write),
        });
        if (aborted()) return;
        if (result.status === 409) {
          const conflict = conflictReply.safeParse(await result.json());
          if (!conflict.success) throw new Error("draft_sync_conflict");
          const latest = pendingNow(id);
          if (latest)
            update({
              ...current.current,
              pending: {
                ...current.current.pending,
                [id]: { ...latest, conflict: conflict.data.draft },
              },
            });
          continue;
        }
        // A rejected file affects only this draft. Keep the local copy editable and
        // continue syncing the other drafts even if they belong to the same project.
        if (result.status === 422 && !pending.discarded && pending.write.attachments?.length) {
          if (pendingNow(id) === pending && !pending.attachmentRejected)
            update({
              ...current.current,
              pending: {
                ...current.current.pending,
                [id]: { ...pending, attachmentRejected: true },
              },
            });
          continue;
        }
        if (!result.ok && !(result.status === 404 && pending.discarded))
          throw new Error("draft_sync_unavailable");
        const saved = result.ok ? operatorDraftResponse.parse(await result.json()) : null;
        if (saved && !saved.discardedAt) localSaves.current.add(saved);
        const changed = pendingNow(id);
        const writes =
          changed === pending
            ? without(current.current.pending, id)
            : { ...current.current.pending };
        if (changed !== pending && changed && saved)
          writes[id] = { ...changed, write: { ...changed.write, expectedVersion: saved.version } };
        const copies =
          saved && !saved.discardedAt
            ? { ...current.current.remote, [id]: saved }
            : without(current.current.remote, id);
        update({ remote: copies, pending: writes });
      }
      setStatus("ready");
    } catch {
      if (!aborted()) setStatus(navigator.onLine ? "unavailable" : "offline");
    } finally {
      if (flight.current === controller) flight.current = null;
      if (queued.current && !aborted()) {
        queued.current = false;
        retry((number) => number + 1);
      }
    }
  }, [enabled, ready, update]);

  useEffect(() => {
    if (!enabled || !ready) return;
    const timer = window.setTimeout(
      () => {
        void sync();
      },
      revision ? 350 : 0,
    );
    return () => {
      window.clearTimeout(timer);
    };
  }, [enabled, ready, revision, sync]);

  useEffect(() => {
    if (!enabled || !ready) return;
    const refresh = () => {
      void sync();
    };
    const timer = window.setInterval(refresh, 20_000);
    const offline = () => {
      setStatus("offline");
    };
    window.addEventListener("offline", offline);
    window.addEventListener("online", refresh);
    window.addEventListener("focus", refresh);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("offline", offline);
      window.removeEventListener("online", refresh);
      window.removeEventListener("focus", refresh);
      flight.current?.abort();
    };
  }, [enabled, ready, sync]);

  function edit(id: string, draft: OperatorDraftWrite) {
    if (!enabled || !ready) return;
    const previous = current.current.pending[id];
    // An edit can beat the effect displaying our first successful save. Only advance
    // a new draft to our own acknowledgement, never to a version read from another client.
    const acknowledged = current.current.remote[id];
    const expectedVersion = previous
      ? previous.write.expectedVersion
      : draft.expectedVersion === null && acknowledged && localSaves.current.has(acknowledged)
        ? acknowledged.version
        : draft.expectedVersion;
    update({
      ...current.current,
      pending: {
        ...current.current.pending,
        [id]: {
          write: { ...draft, expectedVersion },
          discarded: false,
          editedAt: new Date().toISOString(),
          ...(previous?.conflict ? { conflict: previous.conflict } : {}),
        },
      },
    });
    retry((number) => number + 1);
  }
  function discard(
    id: string,
    expectedContent?: string,
    expectedFiles?: OperatorDraftWrite["attachments"],
  ) {
    const previous = current.current.pending[id];
    const remote = current.current.remote[id];
    const write = previous?.write ?? (remote ? draftWriteFrom(remote) : undefined);
    if (
      !write ||
      (expectedFiles &&
        JSON.stringify(write.attachments ?? []) !== JSON.stringify(expectedFiles)) ||
      (expectedContent !== undefined && write.contentMarkdown !== expectedContent)
    )
      return;
    update({
      ...current.current,
      pending: {
        ...current.current.pending,
        [id]: {
          write,
          discarded: true,
          ...(previous?.conflict ? { conflict: previous.conflict } : {}),
        },
      },
    });
    retry((number) => number + 1);
  }
  function resolve(id: string, choice: "local" | "server") {
    const pending = current.current.pending[id];
    const conflict = pending?.conflict;
    if (!conflict) return;
    const writes = without(current.current.pending, id);
    const remote = conflict.discardedAt
      ? without(current.current.remote, conflict.id)
      : { ...current.current.remote, [conflict.id]: conflict };
    const resolvedId =
      choice === "local" && conflict.discardedAt && !pending.discarded
        ? crypto.randomUUID()
        : conflict.id;
    if (choice === "local") {
      if (!pending.discarded || !conflict.discardedAt)
        writes[resolvedId] = {
          discarded: pending.discarded,
          editedAt: pending.editedAt ?? new Date().toISOString(),
          write: {
            ...pending.write,
            expectedVersion: conflict.discardedAt ? null : conflict.version,
          },
        };
    }
    update({ pending: writes, remote });
    retry((number) => number + 1);
    return conflict.discardedAt && !writes[resolvedId] ? null : resolvedId;
  }
  return { cache, ready, enabled, status, storageUnavailable, edit, discard, resolve };
}

export type CompositionDrafts = ReturnType<typeof useCompositionDrafts>;
