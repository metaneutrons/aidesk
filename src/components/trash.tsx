"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { AlertDialog } from "@base-ui/react/alert-dialog";
import { Trash2, Undo2 } from "lucide-react";
import { useTranslations } from "next-intl";
import { z } from "zod";
import { trashEntry } from "../domain/trash";
import { useZone } from "./time-zone";

const itemSchema = trashEntry;
type Item = z.infer<typeof trashEntry>;

function trashUrl(projectIds: string[]): string {
  const query = new URLSearchParams();
  for (const projectId of projectIds) query.append("project", projectId);
  return `/api/v1/trash${query.size ? `?${query.toString()}` : ""}`;
}

export function Trash({
  projects,
  projectFilter,
  linkedTicket,
  locale,
  onChanged,
}: {
  projects: { id: string; name: string }[];
  projectFilter: string[];
  linkedTicket: string | null;
  locale: string;
  onChanged: (id: string) => void;
}) {
  const t = useTranslations();
  const zone = useZone();
  const [items, setItems] = useState<Item[] | null>(null);
  const [itemsFor, setItemsFor] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [stale, setStale] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const busyRef = useRef<string | null>(null);
  const [eraseTarget, setEraseTarget] = useState<Item | null>(null);
  const [eraseProblem, setEraseProblem] = useState<"error" | null>(null);
  const [emptyOpen, setEmptyOpen] = useState(false);
  const [emptyProblem, setEmptyProblem] = useState<"error" | null>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const request = useRef(0);
  const filterKey = JSON.stringify([projectFilter, linkedTicket]);

  const load = useCallback(async () => {
    const requestId = ++request.current;
    setItems(null);
    setItemsFor(null);
    setFailed(false);
    try {
      const response = await fetch(trashUrl(linkedTicket ? [] : projectFilter));
      const parsed = response.ok ? z.array(itemSchema).safeParse(await response.json()) : null;
      if (requestId !== request.current) return;
      setItemsFor(filterKey);
      if (parsed?.success)
        setItems(
          parsed.data.filter(
            (item) =>
              item.id === linkedTicket ||
              !projectFilter.length ||
              projectFilter.includes(item.projectId),
          ),
        );
      else setFailed(true);
    } catch {
      if (requestId === request.current) {
        setItemsFor(filterKey);
        setFailed(true);
      }
    }
  }, [filterKey, linkedTicket, projectFilter]);

  useEffect(() => {
    void load();
  }, [load]);

  async function restore(item: Item) {
    const key = `restore:${item.id}`;
    if (busyRef.current) return;
    busyRef.current = key;
    setBusy(key);
    setStale(false);
    setFailed(false);
    try {
      const response = await fetch(`/api/v1/trash/${item.id}/restore`, {
        method: "POST",
      });
      if (!response.ok) {
        if (response.status === 404 || response.status === 409) {
          setStale(true);
          await load();
          return;
        }
        setFailed(true);
        return;
      }
      await load();
      onChanged(item.id);
    } catch {
      setFailed(true);
    } finally {
      busyRef.current = null;
      setBusy(null);
    }
  }

  async function erase() {
    const item = eraseTarget;
    if (!item || busyRef.current) return;
    const key = `erase:${item.id}`;
    busyRef.current = key;
    setBusy(key);
    setEraseProblem(null);
    setStale(false);
    try {
      const response = await fetch(`/api/v1/trash/${item.id}/erase`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedTrashedAt: item.trashedAt }),
      });
      if (response.status === 404 || response.status === 409) {
        setEraseTarget(null);
        setStale(true);
        await load();
        return;
      }
      if (!response.ok) {
        setEraseProblem("error");
        return;
      }
      setEraseTarget(null);
      await load();
      onChanged(item.id);
    } catch {
      setEraseProblem("error");
    } finally {
      busyRef.current = null;
      setBusy(null);
    }
  }

  // Erases what the list shows and the person may erase, each only if it is still in the bin as shown.
  async function emptyAll(erasable: Item[]) {
    if (!erasable.length || busyRef.current) return;
    busyRef.current = "empty";
    setBusy("empty");
    setEmptyProblem(null);
    setStale(false);
    try {
      const response = await fetch("/api/v1/trash/empty", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          entries: erasable.map((item) => ({
            ticketId: item.id,
            expectedTrashedAt: item.trashedAt,
          })),
        }),
      });
      const parsed = response.ok
        ? z.object({ erased: z.number(), skipped: z.number() }).safeParse(await response.json())
        : null;
      if (!parsed?.success) {
        setEmptyProblem("error");
        return;
      }
      setEmptyOpen(false);
      if (parsed.data.skipped > 0) setStale(true);
      await load();
      const erased = erasable.map((item) => item.id);
      onChanged(linkedTicket && erased.includes(linkedTicket) ? linkedTicket : (erased[0] ?? ""));
    } catch {
      setEmptyProblem("error");
    } finally {
      busyRef.current = null;
      setBusy(null);
    }
  }

  const projectName = (id: string) => projects.find((project) => project.id === id)?.name ?? "";
  const busyAction = busy !== null;
  const shownItems = itemsFor === filterKey ? items : null;
  const shownFailure = itemsFor === filterKey && failed;
  const erasable = (shownItems ?? []).filter((item) => item.canErase);
  useEffect(() => {
    if (linkedTicket && shownItems?.some((item) => item.id === linkedTicket))
      document.getElementById(`trashed-${linkedTicket}`)?.scrollIntoView({ block: "nearest" });
  }, [linkedTicket, shownItems]);

  return (
    <>
      <section className="trash" aria-label={t("trash")}>
        <div className="trash-list">
          {shownFailure && (
            <p className="error" role="alert">
              {t("trashError")}{" "}
              <button type="button" className="secondary" onClick={() => void load()}>
                {t("retryLoad")}
              </button>
            </p>
          )}
          {stale && (
            <p className="error" role="alert">
              {t("trashStale")}
            </p>
          )}
          <p className="muted">{t("trashHint")}</p>
          {erasable.length > 0 && (
            <p>
              <button
                type="button"
                className="secondary danger"
                disabled={busyAction}
                onClick={() => {
                  setEmptyProblem(null);
                  setEmptyOpen(true);
                }}
              >
                <Trash2 size={16} aria-hidden="true" />
                {t("trashEmptyButton")}
              </button>
            </p>
          )}
          {shownItems === null ? (
            !shownFailure && <p className="muted">{t("trashLoading")}</p>
          ) : shownItems.length === 0 ? (
            <div className="trash-empty">
              <Trash2 size={32} aria-hidden="true" />
              <p>{t("trashEmpty")}</p>
            </div>
          ) : (
            <ul>
              {shownItems.map((item) => (
                <li
                  id={`trashed-${item.id}`}
                  className="trash-row"
                  key={item.id}
                  aria-current={item.id === linkedTicket ? "true" : undefined}
                >
                  <div className="trash-row-info">
                    <strong>{item.subject || t("noSubject")}</strong>
                    <span className="ticket-meta">
                      <span>{projectName(item.projectId)}</span>
                      {item.number !== null && <span>#{item.number}</span>}
                    </span>
                    <span className="ticket-meta">
                      {t("trashMovedAt", {
                        date: new Intl.DateTimeFormat(locale, {
                          ...zone,
                          dateStyle: "medium",
                          timeStyle: "short",
                        }).format(new Date(item.trashedAt)),
                      })}
                    </span>
                  </div>
                  <div className="trash-row-actions">
                    {item.canErase ? (
                      <>
                        <button
                          type="button"
                          className="secondary"
                          disabled={busyAction}
                          onClick={() => void restore(item)}
                        >
                          <Undo2 size={16} aria-hidden="true" />
                          {t("trashRestore")}
                        </button>
                        <button
                          type="button"
                          className="secondary danger"
                          disabled={busyAction}
                          onClick={() => {
                            setEraseProblem(null);
                            setEraseTarget(item);
                          }}
                        >
                          <Trash2 size={16} aria-hidden="true" />
                          {t("trashEraseButton")}
                        </button>
                      </>
                    ) : (
                      <span className="muted">{t("trashReadOnly")}</span>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      </section>
      <AlertDialog.Root
        open={eraseTarget !== null}
        onOpenChange={(open) => {
          if (busyRef.current?.startsWith("erase:")) return;
          if (!open) {
            setEraseTarget(null);
            setEraseProblem(null);
          }
        }}
      >
        <AlertDialog.Portal>
          <AlertDialog.Backdrop className="modal-backdrop" />
          <AlertDialog.Popup className="modal ticket-confirmation-modal" initialFocus={cancel}>
            <AlertDialog.Title render={<h2 />}>{t("trashEraseTitle")}</AlertDialog.Title>
            <AlertDialog.Description>
              {t("trashEraseDescription", { subject: eraseTarget?.subject ?? "" })}
            </AlertDialog.Description>
            {eraseProblem && (
              <p className="error" role="alert">
                {t("trashError")}
              </p>
            )}
            <div className="modal-actions">
              <AlertDialog.Close ref={cancel} className="secondary" disabled={busyAction}>
                {t("cancel")}
              </AlertDialog.Close>
              <button
                type="button"
                className="secondary danger"
                disabled={busyAction}
                onClick={() => void erase()}
              >
                {t(busyAction ? "trashErasing" : "trashEraseConfirm")}
              </button>
            </div>
          </AlertDialog.Popup>
        </AlertDialog.Portal>
      </AlertDialog.Root>
      <AlertDialog.Root
        open={emptyOpen}
        onOpenChange={(open) => {
          if (busyRef.current === "empty") return;
          if (!open) {
            setEmptyOpen(false);
            setEmptyProblem(null);
          }
        }}
      >
        <AlertDialog.Portal>
          <AlertDialog.Backdrop className="modal-backdrop" />
          <AlertDialog.Popup className="modal ticket-confirmation-modal" initialFocus={cancel}>
            <AlertDialog.Title render={<h2 />}>{t("trashEmptyTitle")}</AlertDialog.Title>
            <AlertDialog.Description>
              {t("trashEmptyDescription", { count: erasable.length })}
            </AlertDialog.Description>
            {emptyProblem && (
              <p className="error" role="alert">
                {t("trashError")}
              </p>
            )}
            <div className="modal-actions">
              <AlertDialog.Close ref={cancel} className="secondary" disabled={busyAction}>
                {t("cancel")}
              </AlertDialog.Close>
              <button
                type="button"
                className="secondary danger"
                disabled={busyAction}
                onClick={() => void emptyAll(erasable)}
              >
                {t(busyAction ? "trashErasing" : "trashEmptyConfirm")}
              </button>
            </div>
          </AlertDialog.Popup>
        </AlertDialog.Portal>
      </AlertDialog.Root>
    </>
  );
}
