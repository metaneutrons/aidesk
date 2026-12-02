"use client";

import { useId, useState } from "react";
import { useTranslations } from "next-intl";
import { OriginalPreview } from "./original-preview";
import { Translations } from "./translations";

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
  };
  canRemoveTranslation: boolean;
  incomingLanguage: string;
  locale: string;
}) {
  const t = useTranslations();
  const translationPanelId = useId();
  const [translationsOpen, setTranslationsOpen] = useState(false);
  const showOriginal = message.authorType === "customer" && message.hasOriginal;

  return (
    <div className="message-actions">
      {showOriginal && message.extractionUncertain && (
        <small className="attention">{t("extractionUncertain")}</small>
      )}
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
      </div>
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
