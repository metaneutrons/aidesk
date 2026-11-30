"use client";
import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Languages, Send, Sparkles, Undo2 } from "lucide-react";
import { z } from "zod";
import type { Action } from "../domain/permissions";
import type { useTicketDraft } from "./ticket-draft";
import { MentionPicker } from "./mention-picker";
import { CannedPicker } from "./canned-picker";

interface Address {
  name: string;
  address: string;
}
export function formatMailbox({ name, address }: Address): string {
  return name && name.toLowerCase() !== address.toLowerCase() ? `${name} <${address}>` : address;
}

// What a failed draft says, by the code of the answer.
const assistErrors: Record<
  string,
  | "assistNotConfigured"
  | "assistBudget"
  | "assistTimeout"
  | "assistQuota"
  | "assistModel"
  | "assistRateLimited"
  | "assistFailed"
  | "translateUnusable"
  | "translateSame"
> = {
  ai_not_configured: "assistNotConfigured",
  ai_disabled: "assistNotConfigured",
  ai_budget_exceeded: "assistBudget",
  ai_timeout: "assistTimeout",
  ai_quota_exhausted: "assistQuota",
  ai_model_unavailable: "assistModel",
  ai_rate_limited: "assistRateLimited",
  ai_provider_error: "assistFailed",
  translation_unusable: "translateUnusable",
  conflict: "translateSame",
};
interface Props {
  conversation: {
    ticket: { id: string; revision: number; language: string };
    actions: Action[];
    sender: Address | null;
    recipients: Address[];
  };
  composer: ReturnType<typeof useTicketDraft>;
  operatorId: string;
  initialLocale: string;
  onError: (key: string | null, seconds?: number) => void;
  onAccepted: () => void;
}

export function TicketComposer({
  conversation,
  composer,
  operatorId,
  initialLocale,
  onError,
  onAccepted,
}: Props) {
  const t = useTranslations();
  const selected = conversation.ticket.id;
  const { internal, text: draft, mentions, edit: editDraft } = composer;
  const place = useRef({ active: false, internal });
  place.current.internal = internal;
  useEffect(() => {
    const state = place.current;
    state.active = true;
    return () => {
      state.active = false;
    };
  }, []);
  const canWrite = conversation.actions.includes(internal ? "ticket.note" : "ticket.reply");
  const canSend =
    canWrite &&
    composer.ready &&
    !composer.needsAudience &&
    (internal || conversation.sender !== null);
  function showError(key: string | null, seconds?: number) {
    if (place.current.active) onError(key, seconds);
  }
  async function showProviderError(response: Response, internalAtRequest: boolean) {
    const code = z.object({ error: z.string() }).safeParse(await response.json().catch(() => null));
    if (place.current.internal !== internalAtRequest) return;
    const key = (code.success ? assistErrors[code.data.error] : undefined) ?? "assistFailed";
    const seconds = Number(response.headers.get("retry-after"));
    showError(key, Number.isFinite(seconds) && seconds > 0 ? seconds : undefined);
  }
  const [sending, setSending] = useState(false);
  // A draft that a model wrote: running, the instruction for the next one, what the
  // field held before (to undo it) and what to tell the person about it.
  const [assisting, setAssisting] = useState(false);
  const [instruction, setInstruction] = useState("");
  const [undo, setUndo] = useState<string | null>(null);
  const [assistNote, setAssistNote] = useState<
    "assistDone" | "assistTruncated" | "translateDone" | null
  >(null);
  const [translating, setTranslating] = useState(false);
  const [useKnowledge, setUseKnowledge] = useState(false);
  const [assistSources, setAssistSources] = useState(0);
  // A first version of the reply or the note, from the AI task of the project. It
  // replaces the field as text to edit, keeps what was there for an undo, and is not
  // sent.
  async function assist(): Promise<void> {
    if (!canWrite || !composer.ready || composer.needsAudience) return;
    const asked = internal;
    const before = draft;
    setAssisting(true);
    showError(null);
    setUndo(null);
    setAssistNote(null);
    try {
      const response = await fetch(`/api/v1/tickets/${selected}/draft-assist`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          mode: internal ? "note" : "reply",
          ...(instruction.trim() ? { instruction: instruction.trim() } : {}),
          ...(draft.trim() ? { current: draft.slice(0, 8000) } : {}),
          ...(useKnowledge ? { knowledge: true } : {}),
        }),
      });
      if (!response.ok) {
        await showProviderError(response, asked);
        return;
      }
      const result = z
        .object({
          text: z.string(),
          truncated: z.boolean(),
          knowledgePassages: z.number().default(0),
        })
        .parse(await response.json());
      if (!place.current.active || place.current.internal !== asked) return;
      setUndo(before);
      editDraft(result.text);
      setAssistSources(result.knowledgePassages);
      setAssistNote(result.truncated ? "assistTruncated" : "assistDone");
    } catch {
      showError("assistFailed");
    } finally {
      setAssisting(false);
    }
  }
  // The text in the field in the language of the customer, to read and edit; nothing is sent.
  async function translateDraft(): Promise<void> {
    if (!canWrite || !composer.ready || !draft.trim() || composer.needsAudience) return;
    const asked = internal;
    const before = draft;
    setTranslating(true);
    showError(null);
    setUndo(null);
    setAssistNote(null);
    try {
      const response = await fetch(`/api/v1/tickets/${selected}/translate-draft`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          markdown: draft.slice(0, 20_000),
          language: conversation.ticket.language,
        }),
      });
      if (!response.ok) {
        await showProviderError(response, asked);
        return;
      }
      const result = z.object({ text: z.string() }).parse(await response.json());
      if (!place.current.active || place.current.internal !== asked) return;
      setUndo(before);
      editDraft(result.text);
      setAssistNote("translateDone");
    } catch {
      showError("assistFailed");
    } finally {
      setTranslating(false);
    }
  }
  async function send(): Promise<void> {
    if (!canSend || !draft.trim() || sending) return;
    const audience = internal ? "note" : "reply";
    setSending(true);
    showError(null);
    try {
      const response = await fetch(`/api/v1/tickets/${selected}/reply`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          markdown: draft,
          internal,
          ...(internal && mentions.length > 0
            ? { mentions: mentions.map((entry) => entry.id) }
            : {}),
          language: conversation.ticket.language,
          expectedRevision: conversation.ticket.revision,
          idempotencyKey: crypto.randomUUID(),
        }),
      });
      if (!response.ok) {
        showError(response.status === 409 ? "conflict" : "error");
        return;
      }
      composer.clearSent(audience, draft);
      if (place.current.active) {
        setUndo(null);
        setAssistNote(null);
      }
      onAccepted();
    } catch {
      showError("error");
    } finally {
      setSending(false);
    }
  }
  return (
    <form
      className={`composer ${internal ? "private-composer" : ""}`}
      onSubmit={(event) => {
        event.preventDefault();
        void send();
      }}
    >
      <div className="compose-tabs">
        {conversation.actions.includes("ticket.reply") && (
          <button
            type="button"
            className={!internal && !composer.needsAudience ? "active" : ""}
            aria-pressed={!internal && !composer.needsAudience}
            onClick={() => {
              composer.setAudience("reply");
              setUndo(null);
              setAssistNote(null);
            }}
          >
            {t("reply")}
          </button>
        )}
        {conversation.actions.includes("ticket.note") && (
          <button
            type="button"
            className={internal ? "active" : ""}
            aria-pressed={internal && !composer.needsAudience}
            onClick={() => {
              composer.setAudience("note");
              setUndo(null);
              setAssistNote(null);
            }}
          >
            {t("note")}
          </button>
        )}
      </div>
      {composer.needsAudience && <p role="status">{t("draftChooseAudience")}</p>}
      <textarea
        aria-label={t(internal ? "composeNote" : "compose")}
        placeholder={t(internal ? "composeNote" : "compose")}
        value={draft}
        onChange={(event) => {
          editDraft(event.target.value);
        }}
        rows={4}
        readOnly={!composer.ready || composer.needsAudience || assisting || translating}
      />
      {internal && (
        <MentionPicker
          key={conversation.ticket.id}
          ticketId={conversation.ticket.id}
          selfId={operatorId}
          chosen={mentions}
          disabled={sending || assisting || translating}
          onAdd={composer.addMention}
          onRemove={composer.removeMention}
        />
      )}
      <div className="assist-row">
        {!internal && conversation.actions.includes("ticket.reply") && (
          <CannedPicker
            key={conversation.ticket.id}
            ticketId={conversation.ticket.id}
            disabled={assisting || translating || sending || composer.needsAudience}
            onPick={(text) => {
              setUndo(draft);
              editDraft(draft.trim() ? `${draft.trimEnd()}\n\n${text}` : text);
              setAssistNote(null);
            }}
          />
        )}
        <input
          type="text"
          aria-label={t("assistInstruction")}
          placeholder={t("assistInstruction")}
          maxLength={1000}
          value={instruction}
          onChange={(event) => {
            setInstruction(event.target.value);
          }}
        />
        <button
          type="button"
          disabled={assisting || sending || !composer.ready || composer.needsAudience || !canWrite}
          onClick={() => {
            void assist();
          }}
        >
          <Sparkles size={14} />
          {t(assisting ? "assistWorking" : "assistButton")}
        </button>
        <button
          type="button"
          disabled={
            translating ||
            assisting ||
            sending ||
            !composer.ready ||
            composer.needsAudience ||
            !draft.trim() ||
            !canWrite
          }
          onClick={() => {
            void translateDraft();
          }}
        >
          <Languages size={14} />
          {translating
            ? t("translateDraftWorking")
            : t("translateDraftButton", {
                language:
                  new Intl.DisplayNames(initialLocale, { type: "language" }).of(
                    conversation.ticket.language,
                  ) ?? conversation.ticket.language,
              })}
        </button>
        <label className="assist-knowledge">
          <input
            type="checkbox"
            checked={useKnowledge}
            onChange={(event) => {
              setUseKnowledge(event.target.checked);
            }}
          />
          {t("assistKnowledge")}
        </label>
        {undo !== null && (
          <button
            type="button"
            onClick={() => {
              editDraft(undo);
              setUndo(null);
              setAssistNote(null);
            }}
          >
            <Undo2 size={14} />
            {t("assistUndo")}
          </button>
        )}
      </div>
      {assistNote && (
        <p className="assist-note" role="status">
          {t(assistNote)}
          {assistNote !== "translateDone" && assistSources > 0
            ? ` ${t("assistSources", { count: assistSources })}`
            : ""}
        </p>
      )}
      <div className="compose-footer">
        <small className="compose-identity">
          {composer.needsAudience ? null : internal ? (
            t("privateNote")
          ) : conversation.sender ? (
            <>
              <span>{t("fromSender", { sender: formatMailbox(conversation.sender) })}</span>
              <span>
                {t("toRecipients", {
                  recipients: conversation.recipients.map(formatMailbox).join(", "),
                })}
              </span>
            </>
          ) : (
            t("noOutbound")
          )}
          <span>{conversation.ticket.language.toUpperCase()}</span>
        </small>
        <button className="primary" disabled={sending || !canSend || !draft.trim()}>
          <Send size={15} />
          {t(sending ? "sending" : internal ? "saveNote" : "send")}
        </button>
      </div>
    </form>
  );
}
