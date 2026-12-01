"use client";

import { useRef, useState } from "react";
import { AlertDialog } from "@base-ui/react/alert-dialog";
import { Check } from "lucide-react";
import { useTranslations } from "next-intl";
import { EraseTicket } from "./erase-ticket";

interface Ticket {
  id: string;
  subject: string;
  revision: number;
}

function CloseTicket({
  ticket,
  compact,
  onChanged,
}: {
  ticket: Ticket;
  compact: boolean;
  onChanged: () => void;
}) {
  const t = useTranslations();
  const [revision, setRevision] = useState<number | null>(null);
  const [problem, setProblem] = useState<"stale" | "error" | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const cancel = useRef<HTMLButtonElement>(null);
  const label = t("closeTicketButton");

  async function close() {
    if (revision === null || submitting) return;
    setSubmitting(true);
    setProblem(null);
    try {
      const response = await fetch(`/api/v1/tickets/${ticket.id}/status`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ status: "resolved", expectedRevision: revision }),
      });
      if (response.ok) {
        setRevision(null);
        onChanged();
      } else {
        setProblem(response.status === 409 ? "stale" : "error");
      }
    } catch {
      setProblem("error");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <AlertDialog.Root
      open={revision !== null}
      onOpenChange={(open) => {
        if (submitting) return;
        if (!open && problem === "stale") onChanged();
        setProblem(null);
        setRevision(open ? ticket.revision : null);
      }}
    >
      <AlertDialog.Trigger
        className={compact ? "icon-button" : "secondary"}
        aria-label={compact ? t("closeTicketNamed", { subject: ticket.subject }) : undefined}
        title={compact ? label : undefined}
      >
        <Check size={16} aria-hidden="true" />
        {!compact && <span className="ticket-action-label">{label}</span>}
      </AlertDialog.Trigger>
      <AlertDialog.Portal>
        <AlertDialog.Backdrop className="modal-backdrop" />
        <AlertDialog.Popup className="modal ticket-confirmation-modal" initialFocus={cancel}>
          <AlertDialog.Title render={<h2 />}>{t("closeTicketTitle")}</AlertDialog.Title>
          <AlertDialog.Description>
            {t("closeTicketDescription", { subject: ticket.subject })}
          </AlertDialog.Description>
          {problem && (
            <p className="error" role="alert">
              {t(problem === "stale" ? "closeTicketStale" : "error")}
            </p>
          )}
          <div className="modal-actions">
            <AlertDialog.Close ref={cancel} className="secondary" disabled={submitting}>
              {t("cancel")}
            </AlertDialog.Close>
            {problem !== "stale" && (
              <button
                type="button"
                className="primary"
                disabled={submitting}
                onClick={() => void close()}
              >
                {t(submitting ? "loading" : "closeTicketConfirm")}
              </button>
            )}
          </div>
        </AlertDialog.Popup>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}

export function TicketQuickActions({
  ticket,
  canClose,
  canErase,
  compact = false,
  onClosed,
  onErased,
}: {
  ticket: Ticket;
  canClose: boolean;
  canErase: boolean;
  compact?: boolean;
  onClosed: () => void;
  onErased: () => void;
}) {
  if (!canClose && !canErase) return null;
  return (
    <div className={compact ? "ticket-quick-actions compact" : "ticket-quick-actions"}>
      {canClose && <CloseTicket ticket={ticket} compact={compact} onChanged={onClosed} />}
      {canErase && (
        <EraseTicket
          ticketId={ticket.id}
          subject={ticket.subject}
          compact={compact}
          onErased={onErased}
        />
      )}
    </div>
  );
}
