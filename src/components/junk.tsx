"use client";
import { useCallback, useEffect, useEffectEvent, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";
import { AlertDialog } from "@base-ui/react/alert-dialog";
import { ShieldCheck, Trash2, Undo2 } from "lucide-react";
import { useTranslations } from "next-intl";
import { z } from "zod";
import { junkErasureResult } from "../domain/erasure";
import { EraseTicket } from "./erase-ticket";
import { checkReasons } from "./check-reasons";
import { useZone } from "./time-zone";
const itemSchema = z.object({
  kind: z.enum(["ticket", "mail"]),
  id: z.uuid(),
  projectId: z.uuid(),
  subject: z.string(),
  from: z.string(),
  at: z.string(),
  reason: z.string(),
  canRestore: z.boolean(),
  // Older servers omit this permission. In that case, keep permanent erasure unavailable.
  canErase: z.boolean().optional().default(false),
  mailbox: z.string().nullable(),
});
const mailSchema = z.object({
  subject: z.string(),
  from: z.string(),
  receivedAt: z.string(),
  reason: z.string(),
  attachments: z.number(),
  html: z.string(),
});
const ticketSchema = z.object({
  ticket: z.object({ subject: z.string(), requesterEmail: z.string() }),
  messages: z.array(z.object({ id: z.string(), authorName: z.string(), html: z.string() })),
});
type Item = z.infer<typeof itemSchema>;
interface Preview {
  subject: string;
  from: string;
  html: string[];
}
const mailboxStates: Record<string, string> = {
  pending: "junkMailboxPending",
  retrying: "junkMailboxPending",
  done: "junkMailboxDone",
  failed: "junkMailboxFailed",
};
const reasons: Record<string, string> = {
  operator: "junkReasonOperator",
  spam_flag: "junkReasonSpamFilter",
  spam_status: "junkReasonSpamFilter",
  advertising: "junkReasonAdvertising",
  phishing: "junkReasonPhishing",
  newsletter: "junkReasonNewsletter",
  automated: "junkReasonAutomated",
  other: "junkReasonAiOther",
  blocked_sender: "junkReasonBlockedSender",
  bulk_mail: "junkReasonBulk",
  // What the checks of the inbound connection found (SPF, DKIM, DMARC).
  ...checkReasons,
};
type JunkErasureObjects = z.infer<typeof junkErasureResult>["objects"];

function EraseJunkMail({
  ingressId,
  subject,
  compact = false,
  disabled = false,
  onStale,
  onErased,
}: {
  ingressId: string;
  subject: string;
  compact?: boolean;
  disabled?: boolean;
  onStale: () => void;
  onErased: (objects: JunkErasureObjects) => void;
}) {
  const t = useTranslations();
  const [open, setOpen] = useState(false);
  const [problem, setProblem] = useState<"error" | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const cancel = useRef<HTMLButtonElement>(null);

  async function erase() {
    if (submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    setProblem(null);
    try {
      const response = await fetch(`/api/v1/junk/${ingressId}/erase`, { method: "POST" });
      if (!response.ok) {
        if (response.status === 409 || response.status === 404) {
          setOpen(false);
          onStale();
        } else setProblem("error");
        return;
      }
      const result = junkErasureResult.parse(await response.json());
      setOpen(false);
      onErased(result.objects);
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
        if (submittingRef.current) return;
        if (next) setProblem(null);
        setOpen(next);
      }}
    >
      <AlertDialog.Trigger
        className={compact ? "icon-button" : "secondary junk-erase-trigger"}
        aria-label={compact ? t("junkEraseMailNamed", { subject }) : undefined}
        title={compact ? t("junkEraseMailButton") : undefined}
        disabled={disabled}
      >
        <Trash2 size={16} aria-hidden="true" />
        {!compact && <span>{t("junkEraseMailButton")}</span>}
      </AlertDialog.Trigger>
      <AlertDialog.Portal>
        <AlertDialog.Backdrop className="modal-backdrop" />
        <AlertDialog.Popup
          className="modal ticket-confirmation-modal junk-erase-modal"
          initialFocus={cancel}
        >
          <AlertDialog.Title render={<h2 />}>{t("junkEraseMailTitle")}</AlertDialog.Title>
          <AlertDialog.Description>
            {t("junkEraseMailDescription", { subject })}
          </AlertDialog.Description>
          <p className="muted">{t("junkEraseMailWarning")}</p>
          {problem && (
            <p className="error" role="alert">
              {t("error")}
            </p>
          )}
          <div className="modal-actions">
            <AlertDialog.Close ref={cancel} className="secondary" disabled={submitting}>
              {t("eraseCancel")}
            </AlertDialog.Close>
            <button
              type="button"
              className="secondary danger"
              disabled={submitting}
              onClick={() => void erase()}
            >
              {t(submitting ? "loading" : "eraseConfirm")}
            </button>
          </div>
        </AlertDialog.Popup>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}

// Junk: tickets moved there by a person and mail classified as junk on
// arrival. Neither appears in the inbox until it is restored here.
export function Junk({
  projects,
  projectFilter,
  linkedTicket,
  locale,
  onRestored,
}: {
  projects: { id: string; name: string }[];
  projectFilter: string[];
  linkedTicket: string | null;
  locale: string;
  onRestored: (id: string) => void;
}) {
  const t = useTranslations();
  const zone = useZone();
  const [items, setItems] = useState<Item[] | null>(null);
  const [selected, setSelected] = useState<Item | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [failed, setFailed] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const actionRef = useRef<string | null>(null);
  const [revealedActionId, setRevealedActionId] = useState<string | null>(null);
  const swipeStart = useRef<{ id: string; pointerId: number; x: number; y: number } | null>(null);
  const swipedRow = useRef<string | null>(null);
  const [stale, setStale] = useState(false);
  const [eraseResult, setEraseResult] = useState<JunkErasureObjects | null>(null);
  const load = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const query = new URLSearchParams(
          linkedTicket ? [] : projectFilter.map((id) => ["project", id]),
        );
        const response = await fetch(query.size ? `/api/v1/junk?${query}` : "/api/v1/junk", {
          signal: signal ?? null,
        });
        if (signal?.aborted) return;
        if (!response.ok) {
          setFailed(true);
          return;
        }
        const parsed = z.array(itemSchema).safeParse(await response.json());
        if (signal?.aborted) return;
        if (parsed.success) {
          setItems(
            parsed.data.filter(
              (item) =>
                !projectFilter.length ||
                projectFilter.includes(item.projectId) ||
                (item.kind === "ticket" && item.id === linkedTicket),
            ),
          );
          setFailed(false);
        } else setFailed(true);
      } catch {
        if (!signal?.aborted) setFailed(true);
      }
    },
    [linkedTicket, projectFilter],
  );
  useEffect(() => {
    const controller = new AbortController();
    setItems(null);
    setSelected(null);
    setPreview(null);
    void load(controller.signal);
    return () => {
      controller.abort();
    };
  }, [load]);
  async function open(item: Item) {
    if (busyAction) return;
    setRevealedActionId(null);
    setStale(false);
    setEraseResult(null);
    setSelected(item);
    setPreview(null);
    try {
      const response = await fetch(
        item.kind === "mail" ? `/api/v1/junk/${item.id}` : `/api/v1/tickets/${item.id}`,
      );
      const body: unknown = response.ok ? await response.json() : null;
      if (item.kind === "mail") {
        const mail = mailSchema.safeParse(body);
        if (mail.success)
          setPreview({ subject: mail.data.subject, from: mail.data.from, html: [mail.data.html] });
        else setFailed(true);
      } else {
        const ticket = ticketSchema.safeParse(body);
        if (ticket.success)
          setPreview({
            subject: ticket.data.ticket.subject,
            from: ticket.data.ticket.requesterEmail,
            html: ticket.data.messages.map((message) => message.html),
          });
        else setFailed(true);
      }
    } catch {
      setFailed(true);
    }
  }
  const openLinked = useEffectEvent((rows: Item[], id: string) => {
    const matched = rows.find((item) => item.kind === "ticket" && item.id === id);
    if (matched && selected?.id !== id) void open(matched);
  });
  useEffect(() => {
    if (items && linkedTicket) openLinked(items, linkedTicket);
  }, [items, linkedTicket]);

  async function restore(item: Item) {
    const key = `restore:${item.kind}:${item.id}`;
    if (actionRef.current) return;
    actionRef.current = key;
    setBusyAction(key);
    setFailed(false);
    try {
      const response = await fetch(
        item.kind === "mail"
          ? `/api/v1/junk/${item.id}/restore`
          : `/api/v1/tickets/${item.id}/restore`,
        { method: "POST", headers: { "content-type": "application/json" }, body: "{}" },
      );
      if (!response.ok) {
        setFailed(true);
        return;
      }
      setSelected(null);
      setPreview(null);
      setRevealedActionId(null);
      setStale(false);
      setEraseResult(null);
      await load();
      onRestored(item.id);
    } catch {
      setFailed(true);
    } finally {
      actionRef.current = null;
      setBusyAction(null);
    }
  }
  async function completeErasure(itemId: string) {
    setSelected((current) => (current?.id === itemId ? null : current));
    setPreview(null);
    setRevealedActionId(null);
    await load();
    onRestored(itemId);
  }
  async function refreshAfterStale(itemId: string) {
    setStale(true);
    await completeErasure(itemId);
  }
  function pointerDown(event: ReactPointerEvent<HTMLButtonElement>, item: Item) {
    if (event.pointerType !== "touch" && event.pointerType !== "pen") return;
    swipeStart.current = {
      id: item.id,
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
    };
    swipedRow.current = null;
  }
  function pointerUp(event: ReactPointerEvent<HTMLButtonElement>, item: Item) {
    const start = swipeStart.current;
    swipeStart.current = null;
    if (start?.id !== item.id || start.pointerId !== event.pointerId) return;
    const deltaX = event.clientX - start.x;
    const deltaY = event.clientY - start.y;
    if (Math.abs(deltaX) < 52 || Math.abs(deltaY) >= Math.abs(deltaX) || busyAction) return;
    if (deltaX < 0 && (item.canRestore || item.canErase)) setRevealedActionId(item.id);
    else if (deltaX > 0) setRevealedActionId(null);
    else return;
    swipedRow.current = item.id;
    window.setTimeout(() => {
      if (swipedRow.current === item.id) swipedRow.current = null;
    }, 350);
  }
  const projectName = (id: string) => projects.find((project) => project.id === id)?.name ?? "";
  return (
    <section
      className={`junk${items !== null && items.length === 0 ? " junk-none" : ""}`}
      aria-label={t("junk")}
    >
      <div className="junk-list">
        {failed && (
          <p className="error" role="alert">
            {t("junkError")}
          </p>
        )}
        {stale && (
          <p className="error" role="alert">
            {t("junkEraseStale")}
          </p>
        )}
        {eraseResult && (
          <p className="status junk-erasure-result" role="status">
            {t("junkErasedResult", eraseResult)}
          </p>
        )}
        <p className="muted">{t("junkHint")}</p>
        {items === null ? (
          <p className="muted">{t("junkLoading")}</p>
        ) : items.length === 0 ? (
          <div className="junk-empty">
            <ShieldCheck size={32} aria-hidden />
            <p>{t("junkEmpty")}</p>
          </div>
        ) : (
          <ul>
            {items.map((item) => (
              <li
                key={`${item.kind}-${item.id}`}
                className="junk-list-item"
                data-actions-open={revealedActionId === item.id ? "true" : undefined}
              >
                <div className="junk-row-actions" role="group" aria-label={t("junkRowActions")}>
                  {item.canRestore && (
                    <button
                      type="button"
                      className="icon-button"
                      aria-label={t("notJunk")}
                      title={t("notJunk")}
                      disabled={busyAction !== null}
                      onClick={() => void restore(item)}
                    >
                      <Undo2 size={18} aria-hidden="true" />
                    </button>
                  )}
                  {item.kind === "mail" && item.canErase && (
                    <EraseJunkMail
                      key={`list-${item.id}`}
                      compact
                      disabled={busyAction !== null}
                      ingressId={item.id}
                      subject={item.subject}
                      onStale={() => void refreshAfterStale(item.id)}
                      onErased={(objects) => {
                        setEraseResult(objects);
                        setStale(false);
                        void completeErasure(item.id);
                      }}
                    />
                  )}
                  {item.kind === "ticket" && item.canErase && (
                    <div className="ticket-quick-actions compact">
                      <EraseTicket
                        ticketId={item.id}
                        subject={item.subject}
                        compact
                        disabled={busyAction !== null}
                        requireJunk
                        onStale={() => void refreshAfterStale(item.id)}
                        onErased={() => {
                          setEraseResult(null);
                          void completeErasure(item.id);
                        }}
                      />
                    </div>
                  )}
                </div>
                <button
                  type="button"
                  className={`ticket-row ${selected?.id === item.id ? "selected" : ""}`}
                  disabled={busyAction !== null}
                  onPointerDown={(event) => {
                    pointerDown(event, item);
                  }}
                  onPointerUp={(event) => {
                    pointerUp(event, item);
                  }}
                  onPointerCancel={() => {
                    swipeStart.current = null;
                  }}
                  onClick={() => {
                    if (swipedRow.current === item.id) {
                      swipedRow.current = null;
                      return;
                    }
                    void open(item);
                  }}
                >
                  <span className="ticket-meta">
                    <span>{item.from}</span>
                    <time dateTime={item.at}>
                      {new Intl.DateTimeFormat(locale, {
                        ...zone,
                        dateStyle: "medium",
                        timeStyle: "short",
                      }).format(new Date(item.at))}
                    </time>
                  </span>
                  <strong>{item.subject || t("noSubject")}</strong>
                  <span className="ticket-meta">
                    <span>{projectName(item.projectId)}</span>
                    <span>{t(reasons[item.reason] ?? "junkReasonClassified")}</span>
                  </span>
                  {item.mailbox && (
                    <span className="ticket-meta">
                      <span>{t(mailboxStates[item.mailbox] ?? "junkMailboxPending")}</span>
                    </span>
                  )}
                  <span className="visually-hidden">{t("junkSwipeHint")}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
      {selected && (
        <article className="junk-preview" aria-label={t("junkPreview")}>
          <header>
            <h2>{preview?.subject ?? selected.subject}</h2>
            <p>{preview?.from ?? selected.from}</p>
            <div className="junk-preview-actions">
              {selected.canRestore && (
                <button
                  type="button"
                  className="primary"
                  disabled={busyAction !== null}
                  onClick={() => {
                    void restore(selected);
                  }}
                >
                  {t("notJunk")}
                </button>
              )}
              {selected.kind === "mail" && selected.canErase && (
                <EraseJunkMail
                  key={`preview-${selected.id}`}
                  disabled={busyAction !== null}
                  ingressId={selected.id}
                  subject={preview?.subject ?? selected.subject}
                  onStale={() => void refreshAfterStale(selected.id)}
                  onErased={(objects) => {
                    setEraseResult(objects);
                    setStale(false);
                    void completeErasure(selected.id);
                  }}
                />
              )}
              {selected.kind === "ticket" && selected.canErase && (
                <div className="ticket-quick-actions">
                  <EraseTicket
                    ticketId={selected.id}
                    subject={preview?.subject ?? selected.subject}
                    disabled={busyAction !== null}
                    requireJunk
                    onStale={() => void refreshAfterStale(selected.id)}
                    onErased={() => {
                      setEraseResult(null);
                      void completeErasure(selected.id);
                    }}
                  />
                </div>
              )}
            </div>
          </header>
          {preview === null ? (
            <p className="muted">{t("junkLoading")}</p>
          ) : (
            preview.html.map((html, index) => (
              <div key={index} className="prose" dangerouslySetInnerHTML={{ __html: html }} />
            ))
          )}
        </article>
      )}
    </section>
  );
}
