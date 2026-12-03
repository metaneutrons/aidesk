"use client";

import { useEffect, useRef, useState } from "react";
import { AlertDialog } from "@base-ui/react/alert-dialog";
import { Trash2 } from "lucide-react";
import { useTranslations } from "next-intl";
import { z } from "zod";
import { erasurePreview } from "../domain/erasure";
import { ErasureSummary } from "./erasure-summary";

export function EraseTicket({
  ticketId,
  subject,
  compact = false,
  disabled = false,
  requireJunk = false,
  labelKey,
  onStale,
  onErased,
}: {
  ticketId: string;
  subject: string;
  compact?: boolean;
  disabled?: boolean;
  requireJunk?: boolean;
  labelKey?: string;
  onStale?: () => void;
  onErased: () => void;
}) {
  const t = useTranslations();
  const [open, setOpen] = useState(false);
  const [preview, setPreview] = useState<z.infer<typeof erasurePreview> | null>(null);
  const [problem, setProblem] = useState<"stale" | "error" | null>(null);
  const [retry, setRetry] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const cancel = useRef<HTMLButtonElement>(null);
  const path = `/api/v1/tickets/${ticketId}`;
  const label = t(labelKey ?? "eraseTicketButton");

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    void fetch(`${path}/erasure`, { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error("preview_unavailable");
        const next = erasurePreview.parse(await response.json());
        if (!controller.signal.aborted) setPreview(next);
      })
      .catch(() => {
        if (!controller.signal.aborted) setProblem("error");
      });
    return () => {
      controller.abort();
    };
  }, [open, path, retry]);

  async function erase() {
    if (!preview || submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    setProblem(null);
    try {
      const response = await fetch(`${path}/erase`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          expected: preview.counts,
          ...(requireJunk ? { requireJunk: true } : {}),
        }),
      });
      if (response.ok) {
        setOpen(false);
        onErased();
      } else {
        const detail: unknown = await response
          .clone()
          .json()
          .catch(() => null);
        const code =
          typeof detail === "object" && detail !== null && "error" in detail ? detail.error : null;
        if (requireJunk && (response.status === 404 || code === "conflict")) {
          setOpen(false);
          onStale?.();
        } else if (response.status === 409) {
          setPreview(null);
          setProblem("stale");
          setRetry((attempt) => attempt + 1);
        } else setProblem("error");
      }
    } catch {
      setProblem("error");
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  }

  return (
    <AlertDialog.Root
      open={open}
      onOpenChange={(next) => {
        if (submitting) return;
        if (next) {
          setPreview(null);
          setProblem(null);
        }
        setOpen(next);
      }}
    >
      <AlertDialog.Trigger
        className={compact ? "icon-button" : "secondary"}
        aria-label={compact ? t("eraseTicketNamed", { subject }) : undefined}
        title={compact ? label : undefined}
        disabled={disabled}
      >
        <Trash2 size={16} aria-hidden="true" />
        {!compact && <span className="ticket-action-label">{label}</span>}
      </AlertDialog.Trigger>
      <AlertDialog.Portal>
        <AlertDialog.Backdrop className="modal-backdrop" />
        <AlertDialog.Popup className="modal ticket-confirmation-modal" initialFocus={cancel}>
          <AlertDialog.Title render={<h2 />}>{t("eraseTicketGroup")}</AlertDialog.Title>
          <AlertDialog.Description>{subject}</AlertDialog.Description>
          {problem && (
            <p className="error" role="alert">
              {t(problem === "stale" ? "eraseStale" : "error")}
            </p>
          )}
          {preview ? (
            <ErasureSummary counts={preview.counts} reach={preview.outOfReach} />
          ) : (
            problem !== "error" && <p role="status">{t("loading")}</p>
          )}
          <div className="modal-actions">
            <AlertDialog.Close ref={cancel} className="secondary" disabled={submitting}>
              {t("eraseCancel")}
            </AlertDialog.Close>
            {preview && (
              <button
                type="button"
                className="secondary danger"
                disabled={submitting}
                onClick={() => void erase()}
              >
                {t(submitting ? "loading" : "eraseConfirm")}
              </button>
            )}
          </div>
        </AlertDialog.Popup>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}
