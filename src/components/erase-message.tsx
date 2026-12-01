"use client";

import { useEffect, useRef, useState, type RefObject } from "react";
import { useTranslations } from "next-intl";
import { AlertDialog } from "@base-ui/react/alert-dialog";
import { Trash2 } from "lucide-react";
import { messageErasurePreview, messageErasureSnapshot } from "../domain/message-erasure";
import type { z } from "zod";
import { ErasureCountsList } from "./erasure-summary";

type Preview = z.infer<typeof messageErasurePreview>;

export function EraseMessage({
  messageId,
  messageList,
  onErased,
}: {
  messageId: string;
  messageList: RefObject<HTMLDivElement | null>;
  onErased: () => void;
}) {
  const t = useTranslations();
  const [open, setOpen] = useState(false);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [retry, setRetry] = useState(0);
  const [problem, setProblem] = useState<"conflict" | "error" | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const cancel = useRef<HTMLButtonElement>(null);
  const erased = useRef(false);
  const path = `/api/v1/messages/${messageId}`;

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    void fetch(`${path}/erasure`, { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error("preview_unavailable");
        const next = messageErasurePreview.parse(await response.json());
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
    if (!preview || submitting) return;
    setSubmitting(true);
    setProblem(null);
    try {
      const response = await fetch(`${path}/erase`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expected: messageErasureSnapshot.parse(preview) }),
      });
      if (response.ok) {
        erased.current = true;
        setOpen(false);
        onErased();
      } else {
        setPreview(null);
        setProblem(response.status === 409 ? "conflict" : "error");
      }
    } catch {
      setPreview(null);
      setProblem("error");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <AlertDialog.Root
      open={open}
      onOpenChange={(next) => {
        if (submitting) return;
        if (next) {
          erased.current = false;
          setPreview(null);
          setProblem(null);
        }
        setOpen(next);
      }}
    >
      <AlertDialog.Trigger
        className="icon-button erase-message-trigger"
        aria-label={t("eraseMessageButton")}
        title={t("eraseMessageButton")}
      >
        <Trash2 size={15} aria-hidden="true" />
      </AlertDialog.Trigger>
      <AlertDialog.Portal>
        <AlertDialog.Backdrop className="modal-backdrop" />
        <AlertDialog.Popup
          className="modal erase-message-modal"
          initialFocus={cancel}
          finalFocus={() => (erased.current ? messageList.current : true)}
        >
          <AlertDialog.Title render={<h2 />}>{t("eraseMessageTitle")}</AlertDialog.Title>
          <AlertDialog.Description>{t("eraseMessageDescription")}</AlertDialog.Description>
          {problem && (
            <p className="error" role="alert">
              {t(problem === "conflict" ? "eraseMessageConflict" : "error")}
            </p>
          )}
          {preview ? (
            <div className="erase-message-summary">
              <ErasureCountsList counts={{ ...preview.counts, messages: 1 }} />
              {preview.pendingReplies > 0 && (
                <p>{t("eraseMessagePendingReplies", { count: preview.pendingReplies })}</p>
              )}
              <p>{t("eraseMessageCopies")}</p>
              <ul>
                {preview.outOfReach.mail !== "not_sent" && (
                  <li>{t(`eraseMessageMail_${preview.outOfReach.mail}`)}</li>
                )}
                {preview.outOfReach.webhooks > 0 && (
                  <li>{t("eraseMessageWebhooks", { count: preview.outOfReach.webhooks })}</li>
                )}
                {preview.outOfReach.projectExports > 0 && (
                  <li>{t("eraseMessageExports", { count: preview.outOfReach.projectExports })}</li>
                )}
                <li>{t("eraseReach_backups")}</li>
              </ul>
            </div>
          ) : (
            !problem && <p role="status">{t("loading")}</p>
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
            {problem && (
              <button
                type="button"
                className="secondary"
                onClick={() => {
                  setProblem(null);
                  setRetry((n) => n + 1);
                }}
              >
                {t("retryLoad")}
              </button>
            )}
          </div>
        </AlertDialog.Popup>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}
