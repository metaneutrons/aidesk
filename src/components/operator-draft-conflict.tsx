"use client";
import { useTranslations } from "next-intl";
import type { OperatorDraft } from "../domain/operator-drafts";

export function OperatorDraftConflict({
  remote,
  resolve,
}: {
  remote: OperatorDraft;
  resolve: (choice: "local" | "server") => void;
}) {
  const t = useTranslations();
  return (
    <section
      className="operator-draft-conflict"
      role="group"
      aria-label={t("operatorDraftConflict")}
    >
      <p role="status">
        {t(remote.discardedAt ? "operatorDraftDiscardedElsewhere" : "operatorDraftConflict")}
      </p>
      {!remote.discardedAt && (
        <>
          <strong>{t("operatorDraftServerCopy")}</strong>
          {remote.kind === "firstEmail" && (
            <dl>
              <dt>{t("outboundMailRecipient")}</dt>
              <dd>{remote.recipientEmail ?? "—"}</dd>
              <dt>{t("outboundMailNameOptional")}</dt>
              <dd>{remote.recipientName ?? "—"}</dd>
              <dt>{t("outboundMailSubject")}</dt>
              <dd>{remote.subject ?? "—"}</dd>
            </dl>
          )}
          {remote.attachments?.length ? (
            <p>
              {t("attachments")} · {remote.attachments.map((f) => f.filename).join(", ")}
            </p>
          ) : null}
          <pre>{remote.contentMarkdown || "—"}</pre>
        </>
      )}
      <div className="modal-actions">
        <button
          type="button"
          className="secondary"
          onClick={() => {
            resolve("server");
          }}
        >
          {t("operatorDraftKeepServer")}
        </button>
        <button
          type="button"
          className="primary"
          onClick={() => {
            resolve("local");
          }}
        >
          {t("operatorDraftKeepLocal")}
        </button>
      </div>
    </section>
  );
}
