"use client";
import type { RefObject } from "react";
import { useTranslations } from "next-intl";
import { Bold, Italic, List, Maximize2, Minimize2, Undo2 } from "lucide-react";

export interface DraftSelection {
  start: number;
  end: number;
}
export interface CompositionSuggestion {
  original: string;
  replacement: string;
  selection?: DraftSelection;
  truncated?: boolean;
}
export function readDraftSelection(input: HTMLTextAreaElement | null): DraftSelection | undefined {
  return input && input.selectionStart !== input.selectionEnd
    ? { start: input.selectionStart, end: input.selectionEnd }
    : undefined;
}

export function suggestionText(suggestion: CompositionSuggestion): string {
  const { original, replacement, selection } = suggestion;
  return selection
    ? original.slice(0, selection.start) + replacement + original.slice(selection.end)
    : replacement;
}

export function CompositionTools({
  input,
  text,
  disabled,
  focused,
  onFocusMode,
  edit,
}: {
  input: RefObject<HTMLTextAreaElement | null>;
  text: string;
  disabled: boolean;
  focused: boolean;
  onFocusMode: () => void;
  edit: (value: string) => void;
}) {
  const t = useTranslations();
  function format(marker: string, suffix: string) {
    const textarea = input.current;
    if (!textarea) return;
    const { selectionStart: start, selectionEnd: end } = textarea;
    const content = text.slice(start, end);
    const formatted =
      marker === "- "
        ? content
            .split("\n")
            .map((line) => "- " + line)
            .join("\n")
        : marker + content + suffix;
    edit(text.slice(0, start) + formatted + text.slice(end));
    requestAnimationFrame(() => {
      textarea.focus();
      textarea.setSelectionRange(start + marker.length, start + formatted.length - suffix.length);
    });
  }
  return (
    <div className="composition-tools" role="group" aria-label={t("operatorFormatTools")}>
      {(
        [
          ["operatorBold", Bold, "**"],
          ["operatorItalic", Italic, "*"],
          ["operatorBulletList", List, "- "],
        ] as const
      ).map(([label, Icon, marker]) => (
        <button
          key={label}
          type="button"
          className="icon-button"
          disabled={disabled}
          title={t(label)}
          aria-label={t(label)}
          onClick={() => {
            format(marker, marker === "- " ? "" : marker);
          }}
        >
          <Icon size={16} aria-hidden />
        </button>
      ))}
      <button
        type="button"
        className="icon-button"
        title={t("operatorFocusEditor")}
        aria-label={t("operatorFocusEditor")}
        aria-pressed={focused}
        onClick={onFocusMode}
      >
        {focused ? <Minimize2 size={16} aria-hidden /> : <Maximize2 size={16} aria-hidden />}
      </button>
    </div>
  );
}

export function DraftSuggestion({
  suggestion,
  text,
  onApply,
  onDismiss,
}: {
  suggestion: CompositionSuggestion;
  text: string;
  onApply: (value: string) => void;
  onDismiss: () => void;
}) {
  const t = useTranslations();
  const stale = suggestion.original !== text;
  return (
    <section className="operator-draft-conflict" role="group" aria-label={t("operatorAiPreview")}>
      <strong>{t("operatorAiPreview")}</strong>
      <pre>{suggestionText(suggestion)}</pre>
      {suggestion.truncated && <p role="status">{t("assistTruncatedReview")}</p>}
      {stale && <p role="status">{t("operatorAiStale")}</p>}
      <div className="modal-actions">
        <button type="button" className="secondary" onClick={onDismiss}>
          {t("operatorAiDismiss")}
        </button>
        <button
          type="button"
          className="primary"
          disabled={stale}
          onClick={() => {
            onApply(suggestionText(suggestion));
          }}
        >
          {t("operatorAiApply")}
        </button>
      </div>
    </section>
  );
}

export function DraftUndo({ onUndo }: { onUndo: () => void }) {
  const t = useTranslations();
  return (
    <button type="button" className="secondary" onClick={onUndo}>
      <Undo2 size={14} aria-hidden /> {t("assistUndo")}
    </button>
  );
}
