"use client";
import { useFormatter, useTranslations } from "next-intl";
import { BellRing, FileClock } from "lucide-react";
import { textOn } from "../domain/branding";
import type { DeskQueueItem } from "../domain/desk-queue";

export function TicketBadge({
  project,
  number,
}: {
  project?: { shortLabel?: string; name: string; color: string } | undefined;
  number?: number | null;
}) {
  if (!project) return number ? <span>#{number}</span> : null;
  return (
    <span
      className="operator-project-badge"
      title={project.name}
      style={{ backgroundColor: project.color, color: textOn(project.color) }}
    >
      {project.shortLabel ?? project.name}
      {number == null ? "" : ` #${String(number)}`}
    </span>
  );
}

export function OperatorAttention({
  item,
}: {
  item?: Pick<DeskQueueItem, "reasons" | "dueAt"> | undefined;
}) {
  const t = useTranslations();
  const format = useFormatter();
  if (!item) return null;
  const reminder = item.reasons.includes("due_snooze");
  const stale = item.reasons.includes("stale_draft");
  if (!(reminder || stale)) return null;
  const when = item.dueAt
    ? format.dateTime(new Date(item.dueAt), { dateStyle: "medium", timeStyle: "short" })
    : "";
  return (
    <span className="operator-attention" title={when || undefined}>
      {reminder && (
        <span>
          <BellRing size={14} aria-hidden />
          {t("operatorReminderDue")}
        </span>
      )}
      {stale && (
        <span>
          <FileClock size={14} aria-hidden />
          {t("operatorStaleDraft")}
        </span>
      )}
    </span>
  );
}
