"use client";

import { useRef, useState } from "react";
import { AlertDialog } from "@base-ui/react/alert-dialog";
import { Check, RotateCcw, Trash2 } from "lucide-react";
import { useTranslations } from "next-intl";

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

// Opening a resolved ticket again asks nothing: it can be resolved again at
// once, and no message goes out. A ticket that changed meanwhile is reloaded.
function ReopenTicket({
  ticket,
  compact,
  onChanged,
}: {
  ticket: Ticket;
  compact: boolean;
  onChanged: () => void;
}) {
  const t = useTranslations();
  const [problem, setProblem] = useState<"stale" | "error" | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const label = t("reopenTicketButton");

  async function reopen() {
    if (submitting) return;
    setSubmitting(true);
    setProblem(null);
    try {
      const response = await fetch(`/api/v1/tickets/${ticket.id}/status`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ status: "open", expectedRevision: ticket.revision }),
      });
      if (response.ok) {
        onChanged();
      } else if (response.status === 409) {
        setProblem("stale");
        onChanged();
      } else {
        setProblem("error");
      }
    } catch {
      setProblem("error");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <>
      <button
        type="button"
        className={compact ? "icon-button" : "secondary"}
        aria-label={compact ? t("reopenTicketNamed", { subject: ticket.subject }) : undefined}
        title={compact ? label : undefined}
        disabled={submitting}
        onClick={() => void reopen()}
      >
        <RotateCcw size={16} aria-hidden="true" />
        {!compact && <span className="ticket-action-label">{label}</span>}
      </button>
      {problem && (
        <span className="error" role="alert">
          {t(problem === "stale" ? "reopenTicketStale" : "error")}
        </span>
      )}
    </>
  );
}

function MoveTicketToTrash({
  ticket,
  compact,
  onTrashed,
}: {
  ticket: Ticket;
  compact: boolean;
  onTrashed: () => void;
}) {
  const t = useTranslations();
  const [open, setOpen] = useState(false);
  const [failed, setFailed] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const cancel = useRef<HTMLButtonElement>(null);
  const label = t("trashMoveButton");

  async function move() {
    if (submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    setFailed(false);
    try {
      const response = await fetch(`/api/v1/tickets/${ticket.id}/trash`, {
        method: "POST",
      });
      if (!response.ok) {
        setFailed(true);
        return;
      }
      setOpen(false);
      onTrashed();
    } catch {
      setFailed(true);
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  }

  return (
    <AlertDialog.Root
      open={open}
      onOpenChange={(next) => {
        if (submittingRef.current) return;
        if (next) setFailed(false);
        setOpen(next);
      }}
    >
      <AlertDialog.Trigger
        className={compact ? "icon-button" : "secondary"}
        aria-label={compact ? t("trashMoveNamed", { subject: ticket.subject }) : undefined}
        title={compact ? label : undefined}
      >
        <Trash2 size={16} aria-hidden="true" />
        {!compact && <span className="ticket-action-label">{label}</span>}
      </AlertDialog.Trigger>
      <AlertDialog.Portal>
        <AlertDialog.Backdrop className="modal-backdrop" />
        <AlertDialog.Popup className="modal ticket-confirmation-modal" initialFocus={cancel}>
          <AlertDialog.Title render={<h2 />}>{t("trashMoveTitle")}</AlertDialog.Title>
          <AlertDialog.Description>
            {t("trashMoveDescription", { subject: ticket.subject })}
          </AlertDialog.Description>
          {failed && (
            <p className="error" role="alert">
              {t("trashError")}
            </p>
          )}
          <div className="modal-actions">
            <AlertDialog.Close ref={cancel} className="secondary" disabled={submitting}>
              {t("cancel")}
            </AlertDialog.Close>
            <button
              type="button"
              className="primary"
              disabled={submitting}
              onClick={() => void move()}
            >
              {t(submitting ? "trashMoving" : "trashMoveConfirm")}
            </button>
          </div>
        </AlertDialog.Popup>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}

export function TicketQuickActions({
  ticket,
  canClose,
  canReopen = false,
  canTrash,
  compact = false,
  onClosed,
  onTrashed,
}: {
  ticket: Ticket;
  canClose: boolean;
  /** The ticket is resolved and the operator may open it again. */
  canReopen?: boolean;
  canTrash: boolean;
  compact?: boolean;
  onClosed: () => void;
  onTrashed: () => void;
}) {
  if (!canClose && !canReopen && !canTrash) return null;
  return (
    <div className={compact ? "ticket-quick-actions compact" : "ticket-quick-actions"}>
      {canClose && <CloseTicket ticket={ticket} compact={compact} onChanged={onClosed} />}
      {canReopen && <ReopenTicket ticket={ticket} compact={compact} onChanged={onClosed} />}
      {canTrash && <MoveTicketToTrash ticket={ticket} compact={compact} onTrashed={onTrashed} />}
    </div>
  );
}
