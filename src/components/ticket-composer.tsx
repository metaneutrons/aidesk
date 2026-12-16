"use client";
import { ComposeFiles } from "./compose-files";
import { useEffect, useId, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { ChevronDown, Languages, Send, Sparkles, Undo2 } from "lucide-react";
import { z } from "zod";
import type { Action } from "../domain/permissions";
import type { useWorkspaceTicketDraft } from "./use-workspace-ticket-draft";
import {
  CompositionTools,
  DraftSuggestion,
  readDraftSelection,
  type CompositionSuggestion,
} from "./compose-editing";
import { beginDelivery, forgetDelivery } from "./delivery-attempt";
import { OperatorDraftConflict } from "./operator-draft-conflict";
import { MentionPicker } from "./mention-picker";
import { CannedPicker } from "./canned-picker";
import { assistLimits } from "../domain/assist";
import { preferredTranslationLanguage, translateLimits } from "../domain/translation";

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
  | "assistPaused"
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
  ai_paused: "assistPaused",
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
  incomingLanguage: string;
  composer: ReturnType<typeof useWorkspaceTicketDraft>;
  operatorId: string;
  initialLocale: string;
  onError: (key: string | null, seconds?: number) => void;
  onAccepted: () => void;
  onSendNext?: (() => void) | undefined;
  workspaceEnabled: boolean;
}

export function TicketComposer({
  conversation,
  incomingLanguage,
  composer,
  operatorId,
  initialLocale,
  onError,
  onAccepted,
  onSendNext,
  workspaceEnabled,
}: Props) {
  const t = useTranslations();
  const draftTranslationLanguage = preferredTranslationLanguage(incomingLanguage);
  const selected = conversation.ticket.id;
  const { internal, text: draft, mentions, edit: editDraft } = composer;
  const place = useRef({ active: false, internal, revision: conversation.ticket.revision, draft });
  place.current.revision = conversation.ticket.revision;
  place.current.draft = draft;
  const editor = useRef<HTMLTextAreaElement>(null);
  const [focused, setFocused] = useState(false);
  const bodyId = useId();
  const [collapsed, setCollapsed] = useState(false);
  const [suggestion, setSuggestion] = useState<
    (CompositionSuggestion & { revision: number; internal: boolean; truncated?: boolean }) | null
  >(null);
  const [prepared, setPrepared] = useState<string | null>(null);
  useEffect(() => {
    if (!workspaceEnabled || internal || !conversation.actions.includes("ticket.reply")) return;
    const controller = new AbortController();
    void fetch(`/api/v1/tickets/${selected}/operator-suggestion`, { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) return;
        const result = z
          .object({ markdown: z.string() })
          .nullable()
          .parse(await response.json());
        if (!controller.signal.aborted) setPrepared(result?.markdown ?? null);
      })
      .catch(() => undefined);
    return () => {
      controller.abort();
    };
  }, [workspaceEnabled, selected, internal, conversation.actions, conversation.ticket.revision]);
  place.current.internal = internal;
  useEffect(() => {
    const state = place.current;
    state.active = true;
    return () => {
      state.active = false;
    };
  }, []);
  const canWrite = conversation.actions.includes(internal ? "ticket.note" : "ticket.reply");
  const [importing, setImporting] = useState(false);
  const canSend =
    !importing &&
    !composer.attachmentRejected &&
    canWrite &&
    composer.ready &&
    !composer.needsAudience &&
    !composer.conflict &&
    composer.status !== "offline" &&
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
  const sendingRef = useRef(false);
  // A draft that a model wrote: running, the instruction for the next one, what the
  // field held before (to undo it) and what to tell the person about it.
  const [assisting, setAssisting] = useState(false);
  const [instruction, setInstruction] = useState("");
  const [undo, setUndo] = useState<string | null>(null);
  const [undoLanguage, setUndoLanguage] = useState<string | null>(null);
  const [translatedLanguages, setTranslatedLanguages] = useState<{
    reply: string | null;
    note: string | null;
  }>({ reply: null, note: null });
  const [assistNote, setAssistNote] = useState<
    "assistDone" | "assistTruncated" | "translateDone" | null
  >(null);
  const [translating, setTranslating] = useState(false);
  const [useKnowledge, setUseKnowledge] = useState(false);
  const [assistSources, setAssistSources] = useState(0);
  const translatedLanguage = internal ? translatedLanguages.note : translatedLanguages.reply;
  function setTranslatedLanguage(language: string | null) {
    setTranslatedLanguages((current) => ({
      ...current,
      [internal ? "note" : "reply"]: language,
    }));
  }
  // Ask the project's AI task to draft a reply, note or selected-text rewrite.
  async function assist(rewrite = false): Promise<void> {
    if (!canWrite || !composer.ready || composer.needsAudience) return;
    const asked = internal;
    const before = draft;
    const baseRevision = conversation.ticket.revision;
    const selection = rewrite ? readDraftSelection(editor.current) : undefined;
    if (before.trim() && before.length > assistLimits.current) {
      showError("operatorAssistTooLong");
      return;
    }
    setAssisting(true);
    showError(null);
    setUndo(null);
    setUndoLanguage(null);
    setAssistNote(null);
    try {
      const response = await fetch(`/api/v1/tickets/${selected}/draft-assist`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          mode: internal ? "note" : "reply",
          ...(instruction.trim() ? { instruction: instruction.trim() } : {}),
          ...(draft.trim() ? { current: draft } : {}),
          ...(useKnowledge ? { knowledge: true } : {}),
          ...(workspaceEnabled ? { draftVersion: composer.version } : {}),
          ...(rewrite ? { rewrite: selection ? { selection } : {} } : {}),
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
      if (
        !place.current.active ||
        place.current.internal !== asked ||
        place.current.revision !== baseRevision
      )
        return;
      if (workspaceEnabled) {
        setSuggestion({
          original: before,
          replacement: result.text,
          revision: baseRevision,
          internal: asked,
          truncated: result.truncated,
          ...(selection ? { selection } : {}),
        });
      } else {
        setUndo(before);
        setUndoLanguage(translatedLanguage);
        editDraft(result.text);
        setTranslatedLanguage(null);
        setAssistNote(result.truncated ? "assistTruncated" : "assistDone");
      }
      setAssistSources(result.knowledgePassages);
    } catch {
      showError("assistFailed");
    } finally {
      setAssisting(false);
    }
  }
  // The text in the field in the language of the customer, to read and edit; nothing is sent.
  async function translateDraft(): Promise<void> {
    if (
      !canWrite ||
      !composer.ready ||
      !draft.trim() ||
      composer.needsAudience ||
      !draftTranslationLanguage
    )
      return;
    if (draft.length > translateLimits.chars) {
      showError("translateTextTooLong");
      return;
    }
    const asked = internal;
    const before = draft;
    const baseRevision = conversation.ticket.revision;
    setTranslating(true);
    showError(null);
    setUndo(null);
    setUndoLanguage(null);
    setAssistNote(null);
    try {
      const response = await fetch(`/api/v1/tickets/${selected}/translate-draft`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          markdown: draft,
          language: draftTranslationLanguage,
        }),
      });
      if (!response.ok) {
        await showProviderError(response, asked);
        return;
      }
      const result = z.object({ text: z.string() }).parse(await response.json());
      if (
        !place.current.active ||
        place.current.internal !== asked ||
        place.current.revision !== baseRevision ||
        place.current.draft !== before
      )
        return;
      setUndo(before);
      setUndoLanguage(translatedLanguage);
      editDraft(result.text);
      setTranslatedLanguage(draftTranslationLanguage);
      setAssistNote("translateDone");
    } catch {
      showError("assistFailed");
    } finally {
      setTranslating(false);
    }
  }
  async function send(advance = false): Promise<void> {
    if (!canSend || !draft.trim() || sendingRef.current || !navigator.onLine) return;
    const audience = internal ? "note" : "reply";
    const scope = `${operatorId}:${selected}:${audience}`;
    const content = {
      markdown: draft,
      ...(composer.attachments.length ? { attachments: composer.attachments } : {}),
      internal,
      ...(internal && mentions.length > 0 ? { mentions: mentions.map((entry) => entry.id) } : {}),
      language: translatedLanguage ?? conversation.ticket.language,
    };
    sendingRef.current = true;
    setSending(true);
    showError(null);
    try {
      const attempt = await beginDelivery(scope, content, conversation.ticket.revision);
      const response = await fetch(`/api/v1/tickets/${selected}/reply`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...content,
          expectedRevision: attempt.expectedRevision ?? conversation.ticket.revision,
          idempotencyKey: attempt.idempotencyKey,
        }),
      });
      if (!response.ok) {
        if (response.status < 500) forgetDelivery(scope);
        showError(
          response.status === 422 && composer.attachments.length
            ? "composeFileRejected"
            : response.status === 409
              ? "conflict"
              : "error",
        );
        return;
      }
      forgetDelivery(scope);
      composer.clearSent(audience, draft);
      if (place.current.active) {
        setUndo(null);
        setUndoLanguage(null);
        setTranslatedLanguage(null);
        setAssistNote(null);
      }
      if (advance && place.current.active) onSendNext?.();
      onAccepted();
    } catch {
      showError("error");
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  }
  return (
    <form
      className={`composer ${internal ? "private-composer" : ""} ${focused ? "operator-compose-focused" : ""}`}
      onSubmit={(event) => {
        event.preventDefault();
        void send();
      }}
    >
      <div className="compose-tabs">
        {collapsed ? (
          <span>{t(internal ? "note" : "reply")}</span>
        ) : (
          <>
            {conversation.actions.includes("ticket.reply") && (
              <button
                type="button"
                className={!internal && !composer.needsAudience ? "active" : ""}
                aria-pressed={!internal && !composer.needsAudience}
                onClick={() => {
                  composer.setAudience("reply");
                  setUndo(null);
                  setUndoLanguage(null);
                  setAssistNote(null);
                  setSuggestion(null);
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
                  setUndoLanguage(null);
                  setAssistNote(null);
                  setSuggestion(null);
                }}
              >
                {t("note")}
              </button>
            )}
          </>
        )}
        <button
          type="button"
          className="icon-button composer-toggle"
          aria-label={t("replyEditor")}
          title={t("replyEditor")}
          aria-expanded={!collapsed}
          aria-controls={bodyId}
          onClick={() => {
            if (!collapsed) setFocused(false);
            setCollapsed(!collapsed);
          }}
        >
          <ChevronDown size={16} aria-hidden />
        </button>
      </div>
      {composer.needsAudience && <p role="status">{t("draftChooseAudience")}</p>}
      {composer.status === "offline" && <p role="status">{t("operatorDraftOffline")}</p>}
      {composer.storageUnavailable && <p role="status">{t("operatorDraftStorageUnavailable")}</p>}
      <div id={bodyId} className="ticket-composer-body" hidden={collapsed}>
        {composer.copies.length > 1 && (
          <label className="operator-draft-picker">
            {t("operatorDraftCopy")}
            <select
              value={composer.activeDraft ?? ""}
              disabled={sending || assisting || translating}
              onChange={(event) => {
                composer.chooseCopy(event.target.value);
                setUndo(null);
                setAssistNote(null);
                setSuggestion(null);
              }}
            >
              {composer.copies.map((copy, index) => (
                <option key={copy.id} value={copy.id}>
                  {t("operatorDraftCopyOption", {
                    number: index + 1,
                    text: copy.text.trim().replace(/\s+/g, " ").slice(0, 60) || "—",
                  })}
                </option>
              ))}
            </select>
          </label>
        )}
        {composer.conflict && composer.resolve && (
          <OperatorDraftConflict remote={composer.conflict} resolve={composer.resolve} />
        )}
        {workspaceEnabled && (
          <CompositionTools
            input={editor}
            text={draft}
            disabled={
              !canWrite || sending || assisting || !composer.ready || composer.needsAudience
            }
            focused={focused}
            onFocusMode={() => {
              setFocused(!focused);
            }}
            edit={editDraft}
          />
        )}
        {composer.attachmentRejected && <p role="alert">{t("composeFileRejected")}</p>}
        <ComposeFiles
          key={JSON.stringify([selected, internal, composer.activeDraft])}
          files={composer.attachments}
          change={composer.setAttachments}
          disabled={
            !canWrite ||
            !composer.ready ||
            composer.needsAudience ||
            sending ||
            assisting ||
            translating
          }
          busy={importing}
          setBusy={setImporting}
        />
        <textarea
          ref={editor}
          aria-label={t(internal ? "composeNote" : "compose")}
          placeholder={t(internal ? "composeNote" : "compose")}
          value={draft}
          onChange={(event) => {
            editDraft(event.target.value);
          }}
          rows={3}
          readOnly={
            !composer.ready || composer.needsAudience || assisting || translating || sending
          }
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
        {suggestion?.revision === conversation.ticket.revision &&
          suggestion.internal === internal && (
            <DraftSuggestion
              suggestion={suggestion}
              text={draft}
              onDismiss={() => {
                setSuggestion(null);
              }}
              onApply={(value) => {
                setUndo(draft);
                setUndoLanguage(translatedLanguage);
                editDraft(value);
                setTranslatedLanguage(null);
                setAssistNote(suggestion.truncated ? "assistTruncated" : "assistDone");
                setSuggestion(null);
              }}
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
                setUndoLanguage(translatedLanguage);
                setTranslatedLanguage(null);
                editDraft(draft.trim() ? `${draft.trimEnd()}\n\n${text}` : text);
                setAssistNote(null);
              }}
            />
          )}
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
              }}
            />
          </details>
          <button
            type="button"
            disabled={
              assisting || sending || !composer.ready || composer.needsAudience || !canWrite
            }
            onClick={() => {
              void assist();
            }}
          >
            <Sparkles size={14} />
            {t(assisting ? "assistWorking" : "assistButton")}
          </button>
          {workspaceEnabled && draft.trim() && (
            <button
              type="button"
              disabled={assisting || translating || sending || !canWrite}
              onClick={() => {
                void assist(true);
              }}
            >
              <Sparkles size={14} aria-hidden />
              {t("operatorRewrite")}
            </button>
          )}
          {!internal && prepared && (
            <button
              type="button"
              disabled={!canWrite || assisting || sending}
              onClick={() => {
                setSuggestion({
                  original: draft,
                  replacement: prepared,
                  revision: conversation.ticket.revision,
                  internal,
                });
              }}
            >
              {t("operatorPreparedSuggestion")}
            </button>
          )}
          <button
            type="button"
            disabled={
              translating ||
              assisting ||
              sending ||
              !composer.ready ||
              composer.needsAudience ||
              !draft.trim() ||
              !draftTranslationLanguage ||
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
                      draftTranslationLanguage ?? incomingLanguage,
                    ) ??
                    draftTranslationLanguage ??
                    incomingLanguage,
                })}
          </button>
          {!draftTranslationLanguage && (
            <small className="attention" role="status">
              {t("translateDraftLanguageUnavailable")}
            </small>
          )}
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
                setTranslatedLanguage(undoLanguage);
                setUndo(null);
                setUndoLanguage(null);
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
                <span>
                  {t("fromSender", { sender: formatMailbox(conversation.sender) })}
                  <span className="compose-language">
                    {(translatedLanguage ?? conversation.ticket.language).toUpperCase()}
                  </span>
                </span>
                <span>
                  {t("toRecipients", {
                    recipients: conversation.recipients.map(formatMailbox).join(", "),
                  })}
                </span>
              </>
            ) : (
              t("noOutbound")
            )}
          </small>
          <div className="compose-send-actions">
            {onSendNext && !internal && (
              <button
                className="secondary"
                type="button"
                disabled={sending || !canSend || !draft.trim()}
                onClick={() => {
                  void send(true);
                }}
              >
                {t("operatorSendNext")}
              </button>
            )}
            <button className="primary" disabled={sending || !canSend || !draft.trim()}>
              <Send size={15} />
              {t(sending ? "sending" : internal ? "saveNote" : "send")}
            </button>
          </div>
        </div>
      </div>
    </form>
  );
}
