"use client";

import { useEffect, useRef, useState, type SyntheticEvent } from "react";
import { AlertDialog } from "@base-ui/react/alert-dialog";
import { useTranslations } from "next-intl";
import { trashPolicy as policySchema, trashRetentionDays } from "../domain/trash";

export function TrashPolicy({ projectId }: { projectId: string }) {
  const t = useTranslations();
  const endpoint = `/api/v1/projects/${projectId}/trash/policy`;
  const [days, setDays] = useState("");
  const [savedDays, setSavedDays] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [pendingDays, setPendingDays] = useState<number | null>(null);
  const [error, setError] = useState<"load" | "save" | "invalid" | null>(null);
  const [status, setStatus] = useState(false);
  const [changed, setChanged] = useState(false);
  const [loadKey, setLoadKey] = useState(0);
  const cancel = useRef<HTMLButtonElement>(null);
  const savingRef = useRef(false);

  useEffect(() => {
    let active = true;
    void fetch(endpoint)
      .then(async (response) => {
        const parsed = response.ok ? policySchema.safeParse(await response.json()) : null;
        if (!active) return;
        if (!parsed?.success) {
          setError("load");
          return;
        }
        setSavedDays(parsed.data.days);
        setDays(String(parsed.data.days));
        setError(null);
      })
      .catch(() => {
        if (active) setError("load");
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [endpoint, loadKey]);

  async function save(nextDays: number, confirmShorten = false) {
    if (savingRef.current || savedDays === null) return;
    savingRef.current = true;
    setSaving(true);
    setError(null);
    setStatus(false);
    setChanged(false);
    try {
      const response = await fetch(endpoint, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ days: nextDays, expectedDays: savedDays, confirmShorten }),
      });
      if (response.status === 409) {
        const conflict = (await response.json().catch(() => null)) as { error?: string } | null;
        if (conflict?.error === "stale_version") {
          setPendingDays(null);
          setChanged(true);
          setLoading(true);
          setLoadKey((key) => key + 1);
          return;
        }
      }
      const parsed = response.ok ? policySchema.safeParse(await response.json()) : null;
      if (!parsed?.success) {
        setError("save");
        return;
      }
      setSavedDays(parsed.data.days);
      setDays(String(parsed.data.days));
      setPendingDays(null);
      setStatus(true);
    } catch {
      setError("save");
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  function submit(event: SyntheticEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    setStatus(false);
    setChanged(false);
    const parsed = policySchema.safeParse({ days: Number(days) });
    if (!parsed.success) {
      setError("invalid");
      return;
    }
    if (savedDays !== null && parsed.data.days < savedDays) {
      setPendingDays(parsed.data.days);
      return;
    }
    void save(parsed.data.days);
  }

  return (
    <>
      <section className="trash-policy" aria-labelledby="trash-policy-title">
        <h3 id="trash-policy-title">{t("trashPolicyTitle")}</h3>
        <p id="trash-policy-hint" className="muted">
          {t("trashPolicyHint", { defaultDays: trashRetentionDays.default })}
        </p>
        {error && (
          <p className="error" role="alert">
            {error === "invalid"
              ? t("trashPolicyInvalid", {
                  min: trashRetentionDays.min,
                  max: trashRetentionDays.max,
                })
              : t("trashPolicyError")}
            {error === "load" && (
              <button
                type="button"
                className="secondary"
                onClick={() => {
                  setLoading(true);
                  setError(null);
                  setLoadKey((key) => key + 1);
                }}
              >
                {t("retryLoad")}
              </button>
            )}
          </p>
        )}
        {status && (
          <p className="status" role="status">
            {t("trashPolicySaved")}
          </p>
        )}
        {changed && <p role="alert">{t("trashPolicyChanged")}</p>}
        <form className="trash-policy-form" noValidate onSubmit={submit}>
          <label>
            {t("trashPolicyDays")}
            <input
              type="number"
              min={trashRetentionDays.min}
              max={trashRetentionDays.max}
              step={1}
              value={days}
              disabled={loading || saving || savedDays === null}
              onChange={(event) => {
                setDays(event.target.value);
                setError(null);
                setStatus(false);
              }}
              aria-describedby="trash-policy-hint"
              required
            />
          </label>
          <button
            type="submit"
            className="primary"
            disabled={loading || saving || savedDays === null}
          >
            {t(saving ? "trashPolicySaving" : "trashPolicySave")}
          </button>
        </form>
        {loading && <p className="muted">{t("loading")}</p>}
      </section>
      <AlertDialog.Root
        open={pendingDays !== null}
        onOpenChange={(open) => {
          if (savingRef.current) return;
          if (!open) setPendingDays(null);
        }}
      >
        <AlertDialog.Portal>
          <AlertDialog.Backdrop className="modal-backdrop" />
          <AlertDialog.Popup className="modal ticket-confirmation-modal" initialFocus={cancel}>
            <AlertDialog.Title render={<h2 />}>{t("trashPolicyShortenTitle")}</AlertDialog.Title>
            <AlertDialog.Description>
              {t("trashPolicyShortenDescription", {
                current: savedDays ?? trashRetentionDays.default,
                next: pendingDays ?? 1,
              })}
            </AlertDialog.Description>
            <div className="modal-actions">
              <AlertDialog.Close ref={cancel} className="secondary" disabled={saving}>
                {t("cancel")}
              </AlertDialog.Close>
              <button
                type="button"
                className="secondary danger"
                disabled={saving}
                onClick={() => {
                  if (pendingDays !== null) void save(pendingDays, true);
                }}
              >
                {t(saving ? "trashPolicySaving" : "trashPolicyConfirmShorten")}
              </button>
            </div>
          </AlertDialog.Popup>
        </AlertDialog.Portal>
      </AlertDialog.Root>
    </>
  );
}
