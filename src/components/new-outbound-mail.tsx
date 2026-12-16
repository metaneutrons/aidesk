"use client";
import type { ComposeFile } from "../domain/compose-attachments";
import { ComposeFiles } from "./compose-files";
import { useEffect, useId, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Dialog } from "@base-ui/react/dialog";
import { z } from "zod";
import { beginDelivery, forgetDelivery } from "./delivery-attempt";
import { draftWriteFrom, type CompositionDrafts } from "./use-composition-drafts";
import { OperatorDraftConflict } from "./operator-draft-conflict";
import {
  CompositionTools,
  DraftSuggestion,
  DraftUndo,
  readDraftSelection,
  type CompositionSuggestion,
} from "./compose-editing";
import { SquarePen, X } from "lucide-react";
import {
  outboundMailLimits,
  outboundMailInput,
  outboundMailResult,
  recipientQuery,
  recipientResults,
} from "../domain/outbound-mail";
import { assistLimits } from "../domain/assist";

interface Project {
  id: string;
  name: string;
  from?: string;
}
interface Recipient {
  email: string;
  name: string;
}
type LookupStatus = "idle" | "searching" | "results" | "empty" | "failed";
type SubmissionError = "error" | "conflict" | "attachment";

// A queued outgoing message starts a ticket in its project. Recipient lookup
// offers known addresses but does not restrict the address that can be entered.
export function NewOutboundMail({
  projects,
  draftProjects,
  onQueued,
  resume,
  drafts,
  operatorId,
}: {
  projects: readonly Project[];
  draftProjects: readonly Project[];
  onQueued: (ticketId: string) => void;
  resume?: { id: string; stamp: number } | null;
  drafts: CompositionDrafts;
  operatorId: string;
}) {
  const t = useTranslations();
  const defaultProject = projects.length === 1 ? (projects[0]?.id ?? "") : "";
  const [open, setOpen] = useState(false);
  const [projectId, setProjectId] = useState(defaultProject);
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [subject, setSubject] = useState("");
  const [importing, setImporting] = useState(false);
  const [attachments, setAttachments] = useState<ComposeFile[]>([]);
  const [markdown, setMarkdown] = useState("");
  const [recipients, setRecipients] = useState<Recipient[]>([]);
  const [lookupStatus, setLookupStatus] = useState<LookupStatus>("idle");
  const [submissionError, setSubmissionError] = useState<SubmissionError | null>(null);
  const [sending, setSending] = useState(false);
  const sendingRef = useRef(false);
  const titleId = useId();
  const projectInput = useRef<HTMLSelectElement>(null);
  const recipientInput = useRef<HTMLInputElement>(null);
  const subjectInput = useRef<HTMLInputElement>(null);
  const selectedSuggestion = useRef<Recipient | null>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const localDraftId = useRef<string | null>(null);
  const visibleVersion = useRef<number | null>(null);
  const lastResume = useRef<number | null>(null);
  const [focused, setFocused] = useState(false);
  const [suggestion, setSuggestion] = useState<CompositionSuggestion | null>(null);
  const [undo, setUndo] = useState<string | null>(null);
  const [assisting, setAssisting] = useState(false);
  const [instruction, setInstruction] = useState("");
  const [assistError, setAssistError] = useState<"assistFailed" | "operatorAssistTooLong" | null>(
    null,
  );
  const [assistStatus, setAssistStatus] = useState<"assistDone" | "assistTruncated" | null>(null);
  const [snooze, setSnooze] = useState<string | null>(null);
  const [sender, setSender] = useState<{
    projectId: string;
    from: { name: string; address: string } | null;
    canSend: boolean;
  } | null>(null);
  const [senderFailed, setSenderFailed] = useState(false);

  const draftProject = editing ? draftProjects.find((project) => project.id === projectId) : null;
  const availableProjects =
    draftProject && !projects.some((project) => project.id === draftProject.id)
      ? [...projects, draftProject]
      : projects;
  const selectedProject = availableProjects.find((project) => project.id === projectId);
  const selectedProjectId = selectedProject?.id ?? "";

  const pending = editing ? drafts.cache.pending[editing] : undefined;
  const remote = editing ? drafts.cache.remote[editing] : undefined;

  function loadFields(saved: ReturnType<typeof draftWriteFrom>) {
    if (saved.kind !== "firstEmail") return;
    visibleVersion.current = saved.expectedVersion;
    setProjectId(saved.projectId);
    setEmail(saved.recipientEmail);
    setName(saved.recipientName);
    setSubject(saved.subject);
    setAttachments(saved.attachments ?? []);
    setMarkdown(saved.contentMarkdown);
    setSnooze(saved.snoozedUntil);
    setInstruction("");
    setAssistError(null);
    setAssistStatus(null);
    setSuggestion(null);
    setUndo(null);
    selectedSuggestion.current = null;
  }

  useEffect(() => {
    if (!resume || lastResume.current === resume.stamp || !drafts.ready) return;
    const stored = drafts.cache.remote[resume.id];
    const saved =
      drafts.cache.pending[resume.id]?.write ?? (stored ? draftWriteFrom(stored) : undefined);
    if (saved?.kind !== "firstEmail") return;
    lastResume.current = resume.stamp;
    localDraftId.current = resume.id;
    setEditing(resume.id);
    loadFields(saved);
    setOpen(true);
  }, [resume, drafts.ready, drafts.cache]);

  useEffect(() => {
    if (!pending && remote?.kind === "firstEmail" && remote.version !== visibleVersion.current)
      loadFields(draftWriteFrom(remote));
  }, [pending, remote]);

  useEffect(() => {
    if (!open || !drafts.enabled || !selectedProjectId) return;
    const controller = new AbortController();
    setSenderFailed(false);
    const schema = z.object({
      from: z.object({ name: z.string(), address: z.string() }).nullable(),
      canSend: z.boolean(),
    });
    void fetch(`/api/v1/projects/${selectedProjectId}/composer-context`, {
      signal: controller.signal,
    })
      .then(async (response) => {
        if (!response.ok) throw new Error("composer_context_unavailable");
        const data = schema.parse(await response.json());
        if (!controller.signal.aborted) setSender({ projectId: selectedProjectId, ...data });
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setSender(null);
          setSenderFailed(true);
        }
      });
    return () => {
      controller.abort();
    };
  }, [open, drafts.enabled, selectedProjectId]);

  function save(
    fields: Partial<{
      projectId: string;
      email: string;
      name: string;
      subject: string;
      attachments: ComposeFile[];
      markdown: string;
      snooze: string | null;
    }>,
  ) {
    if (!drafts.enabled || !drafts.ready) return;
    const destination = fields.projectId ?? selectedProjectId;
    if (!destination) return;
    const content = {
      kind: "firstEmail" as const,
      projectId: destination,
      expectedVersion: visibleVersion.current,
      recipientEmail: fields.email ?? email,
      recipientName: fields.name ?? name,
      subject: fields.subject ?? subject,
      attachments: fields.attachments ?? attachments,
      contentMarkdown: fields.markdown ?? markdown,
      snoozedUntil: fields.snooze === undefined ? snooze : fields.snooze,
    };
    if (
      !localDraftId.current &&
      !content.recipientEmail &&
      !content.subject &&
      !content.attachments.length &&
      !content.contentMarkdown
    )
      return;
    const id = localDraftId.current ?? crypto.randomUUID();
    localDraftId.current = id;
    setEditing(id);
    drafts.edit(id, content);
  }

  useEffect(() => {
    const query = recipientQuery.safeParse({ query: email });
    const normalizedEmail = email.trim().toLowerCase();
    if (
      !open ||
      !selectedProjectId ||
      !query.success ||
      normalizedEmail === selectedSuggestion.current?.email
    ) {
      setRecipients([]);
      setLookupStatus("idle");
      return;
    }

    const controller = new AbortController();
    setRecipients([]);
    setLookupStatus("searching");
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const params = new URLSearchParams({ query: query.data.query });
          const response = await fetch(
            `/api/v1/projects/${encodeURIComponent(selectedProjectId)}/recipients?${params.toString()}`,
            { signal: controller.signal },
          );
          if (!response.ok) throw new Error("recipient_lookup_failed");
          const parsed = recipientResults.safeParse(await response.json());
          if (!parsed.success) throw new Error("recipient_lookup_invalid");
          if (controller.signal.aborted) return;
          const found = parsed.data.recipients.slice(0, 8);
          setRecipients(found);
          setLookupStatus(found.length > 0 ? "results" : "empty");
        } catch {
          if (controller.signal.aborted) return;
          setRecipients([]);
          setLookupStatus("failed");
        }
      })();
    }, 250);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [email, open, selectedProjectId]);

  function edit(field: "name" | "subject" | "markdown", value: string) {
    setSubmissionError(null);
    setAssistError(null);
    setAssistStatus(null);
    const set = { name: setName, subject: setSubject, markdown: setMarkdown };
    set[field](value);
    save({ [field]: value });
  }

  function selectRecipient(recipient: Recipient): void {
    setSubmissionError(null);
    selectedSuggestion.current = recipient;
    setEmail(recipient.email);
    setName(recipient.name);
    save({ email: recipient.email, name: recipient.name });
    setRecipients([]);
    setLookupStatus("idle");
    subjectInput.current?.focus();
  }

  function editEmail(value: string): void {
    setSubmissionError(null);
    const normalized = value.trim().toLowerCase();
    const selected = selectedSuggestion.current;
    const clearName = Boolean(
      selected && normalized !== selected.email.trim().toLowerCase() && name === selected.name,
    );
    if (clearName) setName("");
    if (selected && normalized !== selected.email.trim().toLowerCase())
      selectedSuggestion.current = null;
    setEmail(value);
    save({ email: value, ...(clearName ? { name: "" } : {}) });
  }

  function editProject(value: string): void {
    const selected = selectedSuggestion.current;
    const clearName = selected?.name === name;
    if (clearName) setName("");
    if (value !== selectedProjectId) {
      setAttachments([]);
      localDraftId.current = null;
      visibleVersion.current = null;
      setEditing(null);
      setSnooze(null);
      setInstruction("");
    }
    selectedSuggestion.current = null;
    setSuggestion(null);
    setProjectId(value);
    save({
      projectId: value,
      snooze: null,
      attachments: value === selectedProjectId ? attachments : [],
      ...(clearName ? { name: "" } : {}),
    });
  }

  async function assist(rewrite: boolean) {
    if (!selectedProjectId || assisting || !navigator.onLine) return;
    if (markdown.trim() && markdown.length > assistLimits.current) {
      setAssistError("operatorAssistTooLong");
      setAssistStatus(null);
      return;
    }
    const selection = rewrite ? readDraftSelection(editor.current) : undefined;
    setAssisting(true);
    setAssistError(null);
    setAssistStatus(null);
    setSuggestion(null);
    try {
      const response = await fetch(`/api/v1/projects/${selectedProjectId}/outbound/draft-assist`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          subject,
          recipientName: name,
          ...(markdown.trim() ? { current: markdown } : {}),
          ...(instruction.trim() ? { instruction: instruction.trim() } : {}),
          draftVersion: remote?.version ?? 0,
          ...(rewrite ? { rewrite: selection ? { selection } : {} } : {}),
        }),
      });
      if (!response.ok) throw new Error("draft_assist_unavailable");
      const result = z
        .object({ text: z.string(), truncated: z.boolean().default(false) })
        .parse(await response.json());
      setSuggestion({
        original: markdown,
        replacement: result.text,
        truncated: result.truncated,
        ...(selection ? { selection } : {}),
      });
    } catch {
      setAssistError("assistFailed");
    } finally {
      setAssisting(false);
    }
  }

  function resolve(choice: "local" | "server") {
    if (!editing || !pending?.conflict) return;
    const saved = pending.conflict;
    const resolvedId = drafts.resolve(editing, choice) ?? null;
    localDraftId.current = resolvedId;
    setEditing(resolvedId);
    visibleVersion.current = saved.discardedAt ? null : saved.version;
    if (choice === "server") {
      if (saved.discardedAt) setOpen(false);
      else loadFields(draftWriteFrom(saved));
    }
  }

  async function queue(): Promise<void> {
    if (
      !selectedProjectId ||
      sendingRef.current ||
      pending?.conflict ||
      !navigator.onLine ||
      importing ||
      (drafts.enabled && !canSend)
    )
      return;
    setSubmissionError(null);
    const draft = outboundMailInput.omit({ idempotencyKey: true }).safeParse({
      email,
      ...(name.trim() ? { name } : {}),
      subject,
      markdown,
      ...(attachments.length ? { attachments } : {}),
    });
    if (!draft.success) {
      setSubmissionError("error");
      return;
    }

    sendingRef.current = true;
    setSending(true);
    const scope = `${operatorId}:${selectedProjectId}:${editing ?? "outbound"}`;
    let ticketId: string | null = null;
    try {
      const attempt = await beginDelivery(scope, draft.data);
      const body = outboundMailInput.parse({
        ...draft.data,
        idempotencyKey: attempt.idempotencyKey,
      });
      const response = await fetch(
        `/api/v1/projects/${encodeURIComponent(selectedProjectId)}/outbound`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        },
      );
      if (!response.ok) {
        if (response.status < 500) forgetDelivery(scope);
        setSubmissionError(
          response.status === 422 && attachments.length
            ? "attachment"
            : response.status === 409
              ? "conflict"
              : "error",
        );
      } else {
        const result = outboundMailResult.safeParse(await response.json());
        if (result.success) ticketId = result.data.ticketId;
        else setSubmissionError("error");
      }
    } catch {
      setSubmissionError("error");
    } finally {
      sendingRef.current = false;
      setSending(false);
    }

    if (!ticketId) return;
    forgetDelivery(scope);
    if (editing) drafts.discard(editing, markdown, attachments);
    resetComposition();
    setOpen(false);
    onQueued(ticketId);
  }

  function resetComposition() {
    localDraftId.current = null;
    visibleVersion.current = null;
    selectedSuggestion.current = null;
    setEditing(null);
    setEmail("");
    setName("");
    setSubject("");
    setAttachments([]);
    setMarkdown("");
    setSnooze(null);
    setInstruction("");
    setUndo(null);
    setSuggestion(null);
    setAssistError(null);
    setAssistStatus(null);
    setSubmissionError(null);
    setSenderFailed(false);
  }

  const effective = sender?.projectId === selectedProjectId ? sender : null;
  const canSend = !pending?.attachmentRejected && (!drafts.enabled || Boolean(effective?.canSend));
  const from = effective?.from
    ? `${effective.from.name} <${effective.from.address}>`
    : selectedProject?.from;
  const busy = sending || assisting;
  const disabled = importing || busy || (drafts.enabled && !drafts.ready);
  const fieldsDisabled = disabled || (drafts.enabled && !selectedProjectId);
  if (availableProjects.length === 0) return null;

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && (sendingRef.current || assisting || importing)) return;
        if (nextOpen && !open && drafts.enabled) {
          resetComposition();
          setProjectId(defaultProject);
          setFocused(false);
        }
        setOpen(nextOpen);
      }}
    >
      {projects.length > 0 && (
        <Dialog.Trigger
          className="secondary new-outbound-mail-trigger"
          aria-label={t("newOutboundMail")}
          title={t("newOutboundMail")}
        >
          <SquarePen size={16} aria-hidden />
          <span>{t("newOutboundMail")}</span>
        </Dialog.Trigger>
      )}
      <Dialog.Portal>
        <Dialog.Backdrop className="modal-backdrop" />
        <Dialog.Popup
          className={`modal outbound-mail-modal ${focused ? "operator-compose-focused" : ""}`}
          aria-labelledby={titleId}
          initialFocus={availableProjects.length > 1 ? projectInput : recipientInput}
        >
          <Dialog.Close
            className="icon-button modal-close"
            aria-label={t("close")}
            disabled={disabled}
          >
            <X size={18} aria-hidden="true" />
          </Dialog.Close>
          <Dialog.Title id={titleId}>{t("outboundMailTitle")}</Dialog.Title>
          <Dialog.Description className="muted">{t("outboundMailDescription")}</Dialog.Description>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void queue();
            }}
          >
            <label>
              {t("outboundMailProject")}
              <select
                ref={projectInput}
                value={selectedProjectId}
                onChange={(event) => {
                  editProject(event.target.value);
                }}
                disabled={disabled}
                required
              >
                {availableProjects.length > 1 && (
                  <option value="">{t("outboundMailChooseProject")}</option>
                )}
                {availableProjects.map((project) => (
                  <option key={project.id} value={project.id}>
                    {project.name}
                  </option>
                ))}
              </select>
            </label>
            {from && (
              <p className="muted">
                {t("outboundMailFrom")}: {from}
              </p>
            )}
            {senderFailed && <p role="status">{t("operatorSenderUnavailable")}</p>}
            {drafts.status === "offline" && <p role="status">{t("operatorDraftOffline")}</p>}
            {drafts.storageUnavailable && (
              <p role="status">{t("operatorDraftStorageUnavailable")}</p>
            )}
            {pending?.conflict && (
              <OperatorDraftConflict remote={pending.conflict} resolve={resolve} />
            )}
            <label>
              {t("outboundMailRecipient")}
              <input
                ref={recipientInput}
                type="email"
                autoComplete="email"
                value={email}
                onChange={(event) => {
                  editEmail(event.target.value);
                }}
                placeholder={t("outboundMailRecipientPlaceholder")}
                maxLength={outboundMailLimits.email}
                required
                disabled={fieldsDisabled}
              />
            </label>
            {lookupStatus === "searching" && (
              <p role="status" className="muted">
                {t("outboundMailSearchingRecipients")}
              </p>
            )}
            {lookupStatus === "empty" && (
              <p role="status" className="muted">
                {t("outboundMailNoRecipients")}
              </p>
            )}
            {lookupStatus === "failed" && (
              <p role="status" className="muted">
                {t("outboundMailRecipientsUnavailable")}
              </p>
            )}
            {lookupStatus === "results" && (
              <ul className="outbound-recipient-results" aria-label={t("outboundMailRecipient")}>
                {recipients.map((recipient) => (
                  <li key={recipient.email}>
                    <button
                      type="button"
                      className="secondary"
                      onClick={() => {
                        selectRecipient(recipient);
                      }}
                      disabled={fieldsDisabled}
                    >
                      {recipient.name ? `${recipient.name} · ${recipient.email}` : recipient.email}
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <label>
              {t("outboundMailNameOptional")}
              <input
                autoComplete="name"
                value={name}
                onChange={(event) => {
                  selectedSuggestion.current = null;
                  edit("name", event.target.value);
                }}
                maxLength={outboundMailLimits.name}
                disabled={fieldsDisabled}
              />
            </label>
            <label>
              {t("outboundMailSubject")}
              <input
                ref={subjectInput}
                value={subject}
                onChange={(event) => {
                  edit("subject", event.target.value);
                }}
                maxLength={outboundMailLimits.subject}
                required
                disabled={fieldsDisabled}
              />
            </label>
            {drafts.enabled && (
              <CompositionTools
                input={editor}
                text={markdown}
                disabled={fieldsDisabled}
                focused={focused}
                onFocusMode={() => {
                  setFocused(!focused);
                }}
                edit={(value) => {
                  edit("markdown", value);
                }}
              />
            )}
            {pending?.attachmentRejected && <p role="alert">{t("composeFileRejected")}</p>}
            <ComposeFiles
              key={JSON.stringify([selectedProjectId, editing])}
              files={attachments}
              change={(files) => {
                setAttachments(files);
                save({ attachments: files });
              }}
              disabled={fieldsDisabled}
              busy={importing}
              setBusy={setImporting}
            />
            <label>
              {t("outboundMailMarkdown")}
              <textarea
                ref={editor}
                value={markdown}
                onChange={(event) => {
                  edit("markdown", event.target.value);
                }}
                rows={10}
                maxLength={outboundMailLimits.markdown}
                required
                disabled={fieldsDisabled}
              />
            </label>
            {drafts.enabled && (
              <div className="composition-tools">
                <details className="assist-prompt">
                  <summary>{t("assistInstruction")}</summary>
                  <input
                    type="text"
                    aria-label={t("assistInstruction")}
                    placeholder={t("assistInstructionPlaceholder")}
                    maxLength={assistLimits.instruction}
                    value={instruction}
                    onChange={(event) => {
                      setInstruction(event.target.value);
                      setAssistError(null);
                      setAssistStatus(null);
                    }}
                  />
                </details>
                <button
                  type="button"
                  className="secondary"
                  disabled={fieldsDisabled}
                  onClick={() => {
                    void assist(false);
                  }}
                >
                  {t(assisting ? "assistWorking" : "assistButton")}
                </button>
                <button
                  type="button"
                  className="secondary"
                  disabled={fieldsDisabled || !markdown.trim()}
                  onClick={() => {
                    void assist(true);
                  }}
                >
                  {t("operatorRewrite")}
                </button>
                {undo !== null && (
                  <DraftUndo
                    onUndo={() => {
                      edit("markdown", undo);
                      setUndo(null);
                    }}
                  />
                )}
              </div>
            )}
            {assistError && (
              <p role="alert" className="error">
                {t(assistError)}
              </p>
            )}
            {assistStatus && <p role="status">{t(assistStatus)}</p>}
            {suggestion && (
              <DraftSuggestion
                suggestion={suggestion}
                text={markdown}
                onDismiss={() => {
                  setSuggestion(null);
                }}
                onApply={(value) => {
                  setUndo(markdown);
                  edit("markdown", value);
                  setAssistStatus(suggestion.truncated ? "assistTruncated" : "assistDone");
                  setSuggestion(null);
                }}
              />
            )}
            {drafts.enabled && editing && (
              <details>
                <summary>{t("operatorSnoozeDraft")}</summary>
                <label>
                  {t("operatorSnoozeDraft")}
                  <input
                    type="datetime-local"
                    onChange={(event) => {
                      const value = event.target.value;
                      const date = value ? new Date(value) : null;
                      if (date && Number.isNaN(date.getTime())) return;
                      const next = date?.toISOString() ?? null;
                      setSnooze(next);
                      save({ snooze: next });
                    }}
                  />
                </label>
              </details>
            )}
            {submissionError && (
              <p className="error" role="alert">
                {t(
                  submissionError === "attachment"
                    ? "composeFileRejected"
                    : submissionError === "conflict"
                      ? "outboundMailConflict"
                      : "outboundMailError",
                )}
              </p>
            )}
            {sending && (
              <p role="status" className="muted">
                {t("outboundMailQueuing")}
              </p>
            )}
            <div className="modal-actions">
              <Dialog.Close className="secondary" disabled={disabled}>
                {t("cancel")}
              </Dialog.Close>
              <button
                className="primary"
                type="submit"
                disabled={disabled || !canSend || Boolean(pending?.conflict)}
              >
                {t(sending ? "outboundMailQueuing" : "outboundMailQueue")}
              </button>
            </div>
          </form>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
