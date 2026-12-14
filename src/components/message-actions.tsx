"use client";

import { useId, useState } from "react";
import { useTranslations } from "next-intl";
import { Shield, ShieldAlert } from "lucide-react";
import { z } from "zod";
import { checkFailures, checkMethods, checkReasons } from "./check-reasons";
import { OriginalPreview } from "./original-preview";
import { Translations } from "./translations";

export const senderChecksSchema = z.object({
  verdict: z.string(),
  reasons: z.array(z.string()),
  failed: z.boolean(),
  results: z.array(
    z.object({
      source: z.string(),
      verdict: z.string(),
      result: z.string().nullable(),
      by: z.string().nullable(),
      failure: z.string().nullable(),
      score: z.number().nullable().optional(),
      symbols: z.array(z.string()).optional(),
    }),
  ),
});

type SenderChecks = z.infer<typeof senderChecksSchema>;

export function MessageActions({
  message,
  canRemoveTranslation,
  incomingLanguage,
  locale,
}: {
  message: {
    id: string;
    authorType: string;
    internal: boolean;
    language: string;
    hasOriginal: boolean;
    extractionUncertain: boolean;
    checks?: SenderChecks | null | undefined;
  };
  canRemoveTranslation: boolean;
  incomingLanguage: string;
  locale: string;
}) {
  const t = useTranslations();
  const translationPanelId = useId();
  const [translationsOpen, setTranslationsOpen] = useState(false);
  const checksPanelId = useId();
  const [checksOpen, setChecksOpen] = useState(false);
  const checks = message.authorType === "customer" ? message.checks : null;
  const marked = checks && ["suspect", "spam", "reject"].includes(checks.verdict);
  const reasons = checks?.reasons
    .map((code) => {
      const key = checkReasons[code];
      return key ? t(key) : code;
    })
    .join("; ");
  const showOriginal = message.authorType === "customer" && message.hasOriginal;

  return (
    <div className="message-actions">
      {showOriginal && message.extractionUncertain && (
        <small className="attention">{t("extractionUncertain")}</small>
      )}
      {marked && (
        <small className="attention">{t("checksMarked", { reasons: reasons ?? "" })}</small>
      )}
      {checks && !marked && reasons && (
        <small className="muted">{t("checksRecorded", { reasons })}</small>
      )}
      {checks?.failed && <small className="attention">{t("checksFailed")}</small>}
      <div className="message-actions-row">
        <button
          type="button"
          className="secondary"
          aria-expanded={translationsOpen}
          aria-controls={translationPanelId}
          onClick={() => {
            setTranslationsOpen((open) => !open);
          }}
        >
          {t("translationsToggle")}
        </button>
        {showOriginal && (
          <>
            <OriginalPreview messageId={message.id} locale={locale} />
            <a className="secondary" href={`/api/v1/messages/${message.id}/original`} download>
              {t("originalMail")}
            </a>
          </>
        )}
        {checks && (
          <button
            type="button"
            className="secondary sender-check-toggle"
            aria-expanded={checksOpen}
            aria-controls={checksPanelId}
            onClick={() => {
              setChecksOpen((open) => !open);
            }}
          >
            {marked || checks.failed ? (
              <ShieldAlert size={14} aria-hidden />
            ) : (
              <Shield size={14} aria-hidden />
            )}
            {t("checksDetails")}
          </button>
        )}
      </div>
      {checks && (
        <div id={checksPanelId} className="sender-check-panel" hidden={!checksOpen}>
          <SenderCheckResults checks={checks} />
        </div>
      )}
      <div id={translationPanelId} hidden={!translationsOpen}>
        {translationsOpen && (
          <Translations
            messageId={message.id}
            messageLanguage={message.language}
            defaultLanguage={
              message.authorType === "customer" || message.internal ? locale : incomingLanguage
            }
            canRemove={canRemoveTranslation}
            locale={locale}
          />
        )}
      </div>
    </div>
  );
}

function SenderCheckResults({ checks }: { checks: SenderChecks }) {
  const t = useTranslations();
  function failureText(code: string) {
    const key = checkFailures[code];
    return key ? t(key) : code;
  }
  return (
    <ul className="check-results">
      {checks.results.map((entry) => (
        <li key={entry.source}>
          {entry.failure
            ? t("checksResultFailed", {
                method: checkMethods[entry.source] ?? entry.source,
                failure: failureText(entry.failure),
              })
            : typeof entry.score === "number"
              ? t("checksScore", {
                  method: checkMethods[entry.source] ?? entry.source,
                  score: entry.score.toFixed(1),
                  rules: (entry.symbols ?? []).join(", ") || "–",
                })
              : t("checksResult", {
                  method: checkMethods[entry.source] ?? entry.source,
                  result: entry.result ?? "none",
                  by: entry.by ?? "PostAIngang",
                })}
        </li>
      ))}
    </ul>
  );
}
