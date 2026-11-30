"use client";
import { useEffect, useId, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Dialog } from "@base-ui/react/dialog";
import { X } from "lucide-react";
import {
  outboundMailLimits,
  outboundMailInput,
  outboundMailResult,
  recipientQuery,
  recipientResults,
} from "../domain/outbound-mail";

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
type SubmissionError = "error" | "conflict";

// A queued outgoing message starts a ticket in its project. Recipient lookup
// offers known addresses but does not restrict the address that can be entered.
export function NewOutboundMail({
  projects,
  onQueued,
}: {
  projects: readonly Project[];
  onQueued: (ticketId: string) => void;
}) {
  const t = useTranslations();
  const [open, setOpen] = useState(false);
  const [projectId, setProjectId] = useState(projects.length === 1 ? (projects[0]?.id ?? "") : "");
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [subject, setSubject] = useState("");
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
  const idempotency = useRef<{ identity: string; key: string } | null>(null);

  const selectedProject =
    projects.find((project) => project.id === projectId) ??
    (projects.length === 1 ? projects[0] : undefined);
  const selectedProjectId = selectedProject?.id ?? "";

  useEffect(() => {
    if (projectId !== selectedProjectId) {
      idempotency.current = null;
      setProjectId(selectedProjectId);
    }
  }, [projectId, selectedProjectId]);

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

  function edit(setter: (value: string) => void, value: string): void {
    idempotency.current = null;
    setSubmissionError(null);
    setter(value);
  }

  function selectRecipient(recipient: Recipient): void {
    idempotency.current = null;
    setSubmissionError(null);
    selectedSuggestion.current = recipient;
    setEmail(recipient.email);
    setName(recipient.name);
    setRecipients([]);
    setLookupStatus("idle");
    subjectInput.current?.focus();
  }

  function editEmail(value: string): void {
    const normalized = value.trim().toLowerCase();
    const selected = selectedSuggestion.current;
    if (selected && normalized !== selected.email.trim().toLowerCase()) {
      if (name === selected.name) setName("");
      selectedSuggestion.current = null;
    }
    edit(setEmail, value);
  }

  function editProject(value: string): void {
    const selected = selectedSuggestion.current;
    if (selected?.name === name) setName("");
    selectedSuggestion.current = null;
    edit(setProjectId, value);
  }

  async function queue(): Promise<void> {
    if (!selectedProjectId || sendingRef.current) return;
    setSubmissionError(null);
    const draft = outboundMailInput.omit({ idempotencyKey: true }).safeParse({
      email,
      ...(name.trim() ? { name } : {}),
      subject,
      markdown,
    });
    if (!draft.success) {
      setSubmissionError("error");
      return;
    }

    const identity = JSON.stringify(draft.data);
    const key =
      idempotency.current?.identity === identity ? idempotency.current.key : crypto.randomUUID();
    idempotency.current = { identity, key };
    const body = outboundMailInput.parse({ ...draft.data, idempotencyKey: key });

    sendingRef.current = true;
    setSending(true);
    let ticketId: string | null = null;
    try {
      const response = await fetch(
        `/api/v1/projects/${encodeURIComponent(selectedProjectId)}/outbound`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        },
      );
      if (!response.ok) {
        setSubmissionError(response.status === 409 ? "conflict" : "error");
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
    idempotency.current = null;
    selectedSuggestion.current = null;
    setEmail("");
    setName("");
    setSubject("");
    setMarkdown("");
    setSubmissionError(null);
    setOpen(false);
    onQueued(ticketId);
  }

  if (projects.length === 0) return null;

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && sendingRef.current) return;
        setOpen(nextOpen);
      }}
    >
      <Dialog.Trigger className="primary new-outbound-mail-trigger">
        {t("newOutboundMail")}
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Backdrop className="modal-backdrop" />
        <Dialog.Popup
          className="modal outbound-mail-modal"
          aria-labelledby={titleId}
          initialFocus={projects.length > 1 ? projectInput : recipientInput}
        >
          <Dialog.Close
            className="icon-button modal-close"
            aria-label={t("close")}
            disabled={sending}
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
                disabled={sending}
                required
              >
                {projects.length > 1 && <option value="">{t("outboundMailChooseProject")}</option>}
                {projects.map((project) => (
                  <option key={project.id} value={project.id}>
                    {project.name}
                  </option>
                ))}
              </select>
            </label>
            {selectedProject?.from && (
              <p className="muted">
                {t("outboundMailFrom")}: {selectedProject.from}
              </p>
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
                disabled={sending}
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
                      disabled={sending}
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
                  edit(setName, event.target.value);
                }}
                maxLength={outboundMailLimits.name}
                disabled={sending}
              />
            </label>
            <label>
              {t("outboundMailSubject")}
              <input
                ref={subjectInput}
                value={subject}
                onChange={(event) => {
                  edit(setSubject, event.target.value);
                }}
                maxLength={outboundMailLimits.subject}
                required
                disabled={sending}
              />
            </label>
            <label>
              {t("outboundMailMarkdown")}
              <textarea
                value={markdown}
                onChange={(event) => {
                  edit(setMarkdown, event.target.value);
                }}
                rows={10}
                maxLength={outboundMailLimits.markdown}
                required
                disabled={sending}
              />
            </label>
            {submissionError && (
              <p className="error" role="alert">
                {t(submissionError === "conflict" ? "outboundMailConflict" : "outboundMailError")}
              </p>
            )}
            {sending && (
              <p role="status" className="muted">
                {t("outboundMailQueuing")}
              </p>
            )}
            <div className="modal-actions">
              <Dialog.Close className="secondary" disabled={sending}>
                {t("cancel")}
              </Dialog.Close>
              <button className="primary" type="submit" disabled={sending}>
                {t(sending ? "outboundMailQueuing" : "outboundMailQueue")}
              </button>
            </div>
          </form>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
