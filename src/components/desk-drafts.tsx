"use client";

import { useEffect, useMemo, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { AlertTriangle, Clock3 } from "lucide-react";
import type { OperatorDraft, OperatorDraftWrite } from "../domain/operator-drafts";
import type { CompositionDrafts } from "./use-composition-drafts";
import type { DraftCache, PendingDraft } from "./draft-cache";
import { TicketBadge } from "./operator-attention";
import { useZone } from "./time-zone";
import { SelectableBadges } from "./selectable-badges";

export interface DeskDraftProject {
  id: string;
  name: string;
  color: string;
  shortLabel?: string;
  draftThresholdHours?: number;
}

interface DraftFolderCommon {
  id: string;
  projectId: string;
  contentMarkdown: string;
  editedAt: string | null;
  snoozedUntil: string | null;
  pending: boolean;
  conflict: boolean;
}

export type DeskTicketDraftItem = DraftFolderCommon & {
  kind: "reply" | "note";
  ticketId: string;
  subject: null;
  recipientEmail: null;
  recipientName: null;
};

export type DeskFirstEmailDraftItem = DraftFolderCommon & {
  kind: "firstEmail";
  ticketId: null;
  subject: string | null;
  recipientEmail: string | null;
  recipientName: string | null;
};

export type DeskDraftFolderItem = DeskTicketDraftItem | DeskFirstEmailDraftItem;

function timeOf(value: string | null | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function sameDraftWrite(write: OperatorDraftWrite, saved: OperatorDraft): boolean {
  if (
    write.kind !== saved.kind ||
    write.projectId !== saved.projectId ||
    write.contentMarkdown !== saved.contentMarkdown ||
    JSON.stringify(write.attachments ?? []) !== JSON.stringify(saved.attachments ?? []) ||
    write.snoozedUntil !== saved.snoozedUntil
  )
    return false;
  if (write.kind === "firstEmail")
    return (
      write.subject === saved.subject &&
      write.recipientEmail === saved.recipientEmail &&
      write.recipientName === saved.recipientName
    );
  return write.ticketId === saved.ticketId && write.baseTicketRevision === saved.baseTicketRevision;
}

function fromRemote(draft: OperatorDraft): DeskDraftFolderItem | null {
  if (draft.kind === "firstEmail") {
    return {
      id: draft.id,
      projectId: draft.projectId,
      kind: "firstEmail",
      ticketId: null,
      contentMarkdown: draft.contentMarkdown,
      subject: draft.subject,
      recipientEmail: draft.recipientEmail,
      recipientName: draft.recipientName,
      editedAt: draft.lastHumanEditAt,
      snoozedUntil: draft.snoozedUntil,
      pending: false,
      conflict: false,
    };
  }
  if (!draft.ticketId || draft.baseTicketRevision === null) return null;
  return {
    id: draft.id,
    projectId: draft.projectId,
    kind: draft.kind,
    ticketId: draft.ticketId,
    contentMarkdown: draft.contentMarkdown,
    subject: null,
    recipientEmail: null,
    recipientName: null,
    editedAt: draft.lastHumanEditAt,
    snoozedUntil: draft.snoozedUntil,
    pending: false,
    conflict: false,
  };
}

function fromPending(
  id: string,
  pending: PendingDraft,
  remote: OperatorDraft | undefined,
): DeskDraftFolderItem | null {
  const { write } = pending;
  const localChanged = !remote || !sameDraftWrite(write, remote);
  const editedAt = pending.editedAt ?? (localChanged ? null : remote.lastHumanEditAt);
  const common = {
    id,
    projectId: write.projectId,
    contentMarkdown: write.contentMarkdown,
    editedAt,
    snoozedUntil: write.snoozedUntil,
    pending: true,
    conflict: Boolean(pending.conflict),
  };
  if (write.kind === "firstEmail")
    return {
      ...common,
      kind: "firstEmail",
      ticketId: null,
      subject: write.subject,
      recipientEmail: write.recipientEmail,
      recipientName: write.recipientName,
    };
  return {
    ...common,
    kind: write.kind,
    ticketId: write.ticketId,
    subject: null,
    recipientEmail: null,
    recipientName: null,
  };
}

export function collectDeskDraftFolderItems(cache: DraftCache): DeskDraftFolderItem[] {
  const byId = new Map<string, DeskDraftFolderItem>();
  for (const draft of Object.values(cache.remote)) {
    if (!draft || draft.discardedAt) continue;
    const item = fromRemote(draft);
    if (item) byId.set(draft.id, item);
  }
  for (const [id, pending] of Object.entries(cache.pending)) {
    if (!pending || pending.discarded) {
      byId.delete(id);
      continue;
    }
    const remote = cache.remote[id] ?? pending.conflict;
    const item = fromPending(id, pending, remote);
    if (item) byId.set(id, item);
  }
  return [...byId.values()].sort(
    (left, right) =>
      (timeOf(right.editedAt) ?? Number.NEGATIVE_INFINITY) -
        (timeOf(left.editedAt) ?? Number.NEGATIVE_INFINITY) || left.id.localeCompare(right.id),
  );
}

function isStale(
  item: DeskDraftFolderItem,
  thresholdHours: number | undefined,
  now: number,
): boolean {
  if (
    thresholdHours === undefined ||
    !item.editedAt ||
    (item.snoozedUntil !== null && (timeOf(item.snoozedUntil) ?? 0) > now)
  )
    return false;
  const editedAt = timeOf(item.editedAt);
  return editedAt !== null && now >= editedAt + thresholdHours * 3_600_000;
}

function preview(markdown: string): string {
  return markdown
    .replace(/[#>*_~]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 180);
}

export function DeskDrafts({
  drafts,
  projects,
  selectedProjectIds,
  selectedDraftId,
  onOpenTicketDraft,
  onOpenFirstEmail,
}: {
  drafts: CompositionDrafts;
  projects: readonly DeskDraftProject[];
  selectedProjectIds: readonly string[];
  selectedDraftId?: string | undefined;
  onOpenTicketDraft: (draft: DeskTicketDraftItem) => void;
  onOpenFirstEmail: (draft: DeskFirstEmailDraftItem) => void;
}) {
  const t = useTranslations();
  const locale = useLocale();
  const zone = useZone();
  const [now, setNow] = useState(() => Date.now());
  const [kindFilter, setKindFilter] = useState<DeskDraftFolderItem["kind"] | "all">("all");

  useEffect(() => {
    const timer = window.setInterval(() => {
      setNow(Date.now());
    }, 60_000);
    return () => {
      window.clearInterval(timer);
    };
  }, []);

  const items = useMemo(() => collectDeskDraftFolderItems(drafts.cache), [drafts.cache]);
  const projectById = useMemo(
    () => new Map(projects.map((project) => [project.id, project])),
    [projects],
  );
  const visible = items.filter(
    (item) =>
      projectById.has(item.projectId) &&
      (!selectedProjectIds.length || selectedProjectIds.includes(item.projectId)) &&
      (kindFilter === "all" || kindFilter === item.kind),
  );
  const dateFormatter = new Intl.DateTimeFormat(locale, {
    ...zone,
    dateStyle: "medium",
    timeStyle: "short",
  });

  return (
    <div className="desk-drafts" aria-busy={drafts.status === "loading" || !drafts.ready}>
      <SelectableBadges
        className="draft-kind-filter"
        label={t("draftTypeFilter")}
        value={kindFilter}
        onChange={setKindFilter}
        options={[
          { value: "all", label: t("draftTypeAll") },
          { value: "reply", label: t("reply"), tone: "reply" },
          { value: "note", label: t("note"), tone: "note" },
          {
            value: "firstEmail",
            label: t("draftTypeFirstEmail"),
            tone: "firstEmail",
          },
        ]}
      />
      {drafts.status === "offline" && (
        <p role="status" className="muted list-heading">
          {t("operatorDraftOffline")}
        </p>
      )}
      {drafts.storageUnavailable && (
        <p role="status" className="muted list-heading">
          {t("operatorDraftStorageUnavailable")}
        </p>
      )}
      {!visible.length ? (
        <p
          className="muted list-heading"
          role={drafts.status === "loading" || !drafts.ready ? "status" : undefined}
        >
          {drafts.status === "loading" || !drafts.ready
            ? t("draftFolderLoading")
            : t("draftFolderEmpty")}
        </p>
      ) : (
        <div>
          {visible.map((item) => {
            const project = projectById.get(item.projectId);
            const stale = isStale(item, project?.draftThresholdHours, now);
            const title =
              item.kind === "firstEmail"
                ? item.subject?.trim()
                  ? item.subject.trim()
                  : t("outboundMailTitle")
                : preview(item.contentMarkdown) || "—";
            const badgeLabel = item.kind === "firstEmail" ? t("draftTypeFirstEmail") : t(item.kind);
            const recipient = item.kind === "firstEmail" ? item.recipientEmail : null;
            const editTime = item.editedAt ? timeOf(item.editedAt) : null;
            const formattedEditTime = editTime === null ? null : dateFormatter.format(editTime);
            const selected = item.id === selectedDraftId;

            return (
              <button
                key={item.id}
                type="button"
                className={"ticket-row" + (selected ? " selected" : "")}
                aria-current={selected ? "true" : undefined}
                onClick={() => {
                  if (item.kind === "firstEmail") onOpenFirstEmail(item);
                  else onOpenTicketDraft(item);
                }}
              >
                <strong className="ticket-row-subject">{title}</strong>
                {recipient && <span className="ticket-row-snippet">{recipient}</span>}
                {item.kind === "firstEmail" && (
                  <span className="ticket-row-snippet">{preview(item.contentMarkdown)}</span>
                )}
                <span className="ticket-row-meta">
                  <span className="draft-kind-badge" data-kind={item.kind}>
                    {badgeLabel}
                  </span>
                  {project && <TicketBadge project={project} />}
                  {stale && (
                    <span className="urgent-text">
                      <AlertTriangle size={13} aria-hidden />
                      {t("operatorStaleDraft")}
                    </span>
                  )}
                  {formattedEditTime !== null && (
                    <time
                      className="muted"
                      dateTime={item.editedAt ?? undefined}
                      aria-label={t("draftFolderEdited", { date: formattedEditTime })}
                    >
                      <Clock3 size={13} aria-hidden />
                      {formattedEditTime}
                    </time>
                  )}
                  {item.pending && <span>{t("operatorDraftWaitingForSync")}</span>}
                  {item.conflict && <span>{t("operatorDraftConflict")}</span>}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
