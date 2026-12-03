"use client";
import { useEffect, useId, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { z } from "zod";
import { requesterDraftReviewOut } from "../domain/requester-export";
import { Actions, Group, Row } from "./form";

type Drafts = z.infer<typeof requesterDraftReviewOut>["drafts"];
type State =
  | "idle"
  | "working"
  | "done"
  | "withheld"
  | "partial"
  | "review"
  | "invalid"
  | "tooLarge"
  | "error";
type DraftDecision = "include" | "withhold";

// Makes the requester archive. Operator-written drafts are shown in a separate review step and each draft receives
// an explicit inclusion or withholding decision before an archive can be made.
export function RequesterExport({ projectId, name }: { projectId: string; name: string }) {
  const t = useTranslations();
  const titleId = useId();
  const request = useRef(0);
  const [email, setEmail] = useState("");
  const [state, setState] = useState<State>("idle");
  const [drafts, setDrafts] = useState<{ projectId: string; email: string; rows: Drafts } | null>(
    null,
  );
  const [draftDecisions, setDraftDecisions] = useState<Record<string, DraftDecision>>({});
  const [missingObjects, setMissingObjects] = useState(0);
  const [withheldDrafts, setWithheldDrafts] = useState(0);

  useEffect(() => {
    request.current += 1;
    setDrafts(null);
    setDraftDecisions({});
    setState("idle");
  }, [projectId]);

  function clearReview() {
    request.current += 1;
    setDrafts(null);
    setDraftDecisions({});
    setState("idle");
    setMissingObjects(0);
    setWithheldDrafts(0);
  }

  async function review(targetEmail: string, mine: number) {
    const response = await fetch(`/api/v1/projects/${projectId}/requester-export/review`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: targetEmail }),
    }).catch(() => null);
    const parsed = response?.ok
      ? requesterDraftReviewOut.safeParse(await response.json().catch(() => null))
      : null;
    if (mine !== request.current) return;
    if (!parsed?.success) {
      setState("error");
      return;
    }
    if (parsed.data.drafts.length === 0) {
      // The drafts may have been removed after the export first found them. A fresh export can now proceed.
      setDrafts({ projectId, email: targetEmail, rows: [] });
      setDraftDecisions({});
      setState("idle");
      return;
    }
    setDrafts({ projectId, email: targetEmail, rows: parsed.data.drafts });
    setDraftDecisions({});
    setState("review");
  }

  async function take() {
    const targetEmail = email.trim().toLowerCase();
    const currentReview = drafts?.projectId === projectId && drafts.email === targetEmail;
    if (currentReview && drafts.rows.some((draft) => draftDecisions[draft.id] === undefined))
      return;

    const mine = ++request.current;
    const reviewedDrafts = currentReview
      ? drafts.rows.map((draft) => ({
          id: draft.id,
          version: draft.version,
          contentDigest: draft.contentDigest,
          include: draftDecisions[draft.id] === "include",
        }))
      : [];
    setState("working");
    const response = await fetch(`/api/v1/projects/${projectId}/requester-export`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: targetEmail, reviewedDrafts }),
    }).catch(() => null);

    if (mine !== request.current) return;
    if (response?.status === 409) {
      const body = (await response.json().catch(() => null)) as { error?: unknown } | null;
      if (body?.error === "requester_export_review_required") {
        await review(targetEmail, mine);
        return;
      }
    }
    if (!response?.ok) {
      setState(
        response?.status === 400 ? "invalid" : response?.status === 413 ? "tooLarge" : "error",
      );
      return;
    }

    const file = await response.blob();
    if (mine !== request.current) return;
    const filename =
      /filename="([^"]+)"/.exec(response.headers.get("content-disposition") ?? "")?.[1] ??
      "requester.zip";
    const url = URL.createObjectURL(file);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    link.click();
    window.setTimeout(() => {
      URL.revokeObjectURL(url);
    }, 1000);
    const missing = Number(response.headers.get("X-Export-Missing-Objects") ?? 0);
    const withheld = Number(response.headers.get("X-Export-Withheld-Drafts") ?? 0);
    setMissingObjects(Number.isFinite(missing) ? missing : 0);
    setWithheldDrafts(Number.isFinite(withheld) ? withheld : 0);
    setState(
      response.headers.get("X-Export-Complete") === "true"
        ? withheld > 0
          ? "withheld"
          : "done"
        : "partial",
    );
  }

  const reviewMatches =
    drafts?.projectId === projectId && drafts.email === email.trim().toLowerCase();
  const problem = state === "invalid" || state === "tooLarge" || state === "error";
  const missing = missingObjects > 0;
  const hasWithheld = withheldDrafts > 0;
  const actionStatus =
    state === "working"
      ? t("requesterExportWorking")
      : state === "done"
        ? t("requesterExportDone")
        : state === "withheld"
          ? t("requesterExportWithheld", { count: withheldDrafts })
          : state === "partial" && hasWithheld
            ? t("requesterExportWithheldPartial", { count: withheldDrafts })
            : undefined;
  return (
    <section className="connections requester-export" aria-labelledby={`${titleId}-title`}>
      <h3 id={`${titleId}-title`}>{t("requesterExportTitle", { project: name })}</h3>
      <p className="muted">{t("requesterExportHint")}</p>
      {problem && (
        <p className="error" role="alert">
          {t(
            state === "invalid"
              ? "eraseInvalid"
              : state === "tooLarge"
                ? "requesterExportTooLarge"
                : "error",
          )}
        </p>
      )}
      {state === "partial" && missing && (
        <p className="error" role="alert">
          {t("requesterExportPartial", { count: missingObjects })}
        </p>
      )}
      {state === "partial" && !missing && (
        <p className="error" role="alert">
          {t("requesterExportPartialUnknown")}
        </p>
      )}
      <form
        className="stack"
        onSubmit={(event) => {
          event.preventDefault();
          void take();
        }}
      >
        <Group>
          <Row label={t("eraseRequesterAddress")}>
            {(props) => (
              <input
                {...props}
                type="email"
                value={email}
                maxLength={320}
                onChange={(event) => {
                  setEmail(event.target.value);
                  clearReview();
                }}
              />
            )}
          </Row>
        </Group>
        {reviewMatches && drafts.rows.length > 0 && (
          <div
            className="stack"
            aria-label={t("requesterDraftReviewTitle", { count: drafts.rows.length })}
          >
            <h4>{t("requesterDraftReviewTitle", { count: drafts.rows.length })}</h4>
            <p className="muted">{t("requesterDraftReviewHint")}</p>
            <ul className="stack">
              {drafts.rows.map((draft) => (
                <li key={draft.id}>
                  <article className="stack">
                    <h5>
                      {t(`requesterDraftKind_${draft.kind}`)}
                      {draft.subject ? ` · ${draft.subject}` : ""}
                      {draft.discardedAt ? ` · ${t("requesterDraftDiscarded")}` : ""}
                    </h5>
                    <pre className="audit-detail">{draft.contentMarkdown}</pre>
                    <fieldset className="stack">
                      <legend>{t("requesterDraftChoiceLabel")}</legend>
                      <label>
                        <input
                          type="radio"
                          name={`${titleId}-${draft.id}`}
                          value="include"
                          checked={draftDecisions[draft.id] === "include"}
                          onChange={() => {
                            setDraftDecisions((current) => ({ ...current, [draft.id]: "include" }));
                          }}
                        />
                        <span>{t("requesterDraftIncludeChoice")}</span>
                      </label>
                      <label>
                        <input
                          type="radio"
                          name={`${titleId}-${draft.id}`}
                          value="withhold"
                          checked={draftDecisions[draft.id] === "withhold"}
                          onChange={() => {
                            setDraftDecisions((current) => ({
                              ...current,
                              [draft.id]: "withhold",
                            }));
                          }}
                        />
                        <span>{t("requesterDraftWithholdChoice")}</span>
                      </label>
                    </fieldset>
                  </article>
                </li>
              ))}
            </ul>
          </div>
        )}
        <Actions status={actionStatus}>
          <button
            type="submit"
            disabled={
              email.trim() === "" ||
              state === "working" ||
              (reviewMatches && drafts.rows.some((draft) => draftDecisions[draft.id] === undefined))
            }
          >
            {t(
              state === "working"
                ? "requesterExportWorking"
                : state === "partial" || state === "withheld"
                  ? "requesterExportRetry"
                  : reviewMatches && drafts.rows.length > 0
                    ? "requesterExportIncludeReviewed"
                    : "requesterExportButton",
            )}
          </button>
        </Actions>
      </form>
    </section>
  );
}
