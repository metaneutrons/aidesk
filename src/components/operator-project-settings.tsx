"use client";
import { useCallback, useEffect, useId, useRef, useState, type SubmitEvent } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import {
  operatorSettingsInput as settingsSchema,
  operatorSettingsOutput as outputSchema,
} from "../domain/operator-project-settings";
import { z } from "zod";
import { mergeFields } from "../domain/settings-merge";
import { useSettingsLeaveGuard } from "./settings-leave-guard";
import { Actions, Group, Row, Switch } from "./form";
import styles from "./operator-project-settings.module.css";

type Settings = z.infer<typeof settingsSchema>;
type Output = z.infer<typeof outputSchema>;
type Draft = Omit<Settings, "draftThresholdHours" | "attachmentLimitMiB" | "prompts"> &
  Settings["prompts"] & { draftThresholdHours: string; attachmentLimitMiB: string };
const fieldLabels = {
  shortLabel: "operatorSettingsBadge",
  color: "operatorSettingsColor",
  autoPrepareInbound: "operatorSettingsAutoPrepare",
  attachmentLimitMiB: "operatorAttachmentLimit",
  draftThresholdHours: "operatorSettingsDraftAge",
  firstEmail: "operatorSettingsPromptFirstEmail",
  reply: "operatorSettingsPromptReply",
  rewrite: "operatorSettingsPromptRewrite",
} as const satisfies Record<keyof Draft, string>;
type Message = "saved" | "stale" | "error";

const draftOf = (settings: Settings): Draft => ({
  shortLabel: settings.shortLabel,
  color: settings.color,
  autoPrepareInbound: settings.autoPrepareInbound,
  attachmentLimitMiB: String(settings.attachmentLimitMiB ?? 10),
  draftThresholdHours: String(settings.draftThresholdHours),
  ...settings.prompts,
});

function normalized(draft: Draft): Settings | null {
  const { firstEmail, reply, rewrite, ...fields } = draft;
  const parsed = settingsSchema.safeParse({
    ...fields,
    attachmentLimitMiB: Number(draft.attachmentLimitMiB),
    draftThresholdHours: Number(draft.draftThresholdHours),
    prompts: Object.fromEntries(
      Object.entries({ firstEmail, reply, rewrite }).map(([key, value]) => {
        const trimmed = value?.trim();
        return [key, trimmed?.length ? trimmed : null];
      }),
    ),
  });
  return parsed.success ? parsed.data : null;
}

export function OperatorProjectSettings({
  projectId,
  canWrite,
  canApprove,
}: {
  projectId: string;
  canWrite: boolean;
  canApprove: boolean;
}) {
  const t = useTranslations();
  // These keys are added by the settings-page integration alongside this component.
  const label = (key: string) => t(key as never);
  const router = useRouter();
  const titleId = useId();
  const requestId = useRef(0);
  const [saved, setSaved] = useState<Output | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [message, setMessage] = useState<Message | null>(null);
  const [busy, setBusy] = useState(false);
  const [conflicts, setConflicts] = useState<(keyof Draft)[]>([]);

  const load = useCallback(
    async (previous?: { base: Output; local: Draft }) => {
      const request = ++requestId.current;
      const response = await fetch(`/api/v1/projects/${projectId}/operator-settings`).catch(
        () => null,
      );
      const body: unknown = response?.ok ? await response.json().catch(() => null) : null;
      const parsed = body === null ? null : outputSchema.safeParse(body);
      if (request !== requestId.current) return false;
      if (!parsed?.success) {
        setMessage("error");
        return false;
      }
      setSaved(parsed.data);
      const current = draftOf(parsed.data);
      const merged = previous
        ? mergeFields(draftOf(previous.base), previous.local, current)
        : { value: current, conflicts: [] };
      setDraft(merged.value);
      setConflicts(merged.conflicts);
      return true;
    },
    [projectId],
  );

  useEffect(() => {
    void load();
    return () => {
      requestId.current += 1;
    };
  }, [load]);

  const value = draft ? normalized(draft) : null;
  const dirty = Boolean(saved && draft && JSON.stringify(draft) !== JSON.stringify(draftOf(saved)));

  useSettingsLeaveGuard(dirty);

  function update<K extends keyof Draft>(key: K, next: Draft[K]) {
    setDraft((current) => (current ? { ...current, [key]: next } : current));
    setMessage(null);
  }

  function resolve(key: keyof Draft, useServer: boolean) {
    if (!saved) return;
    if (useServer) update(key, draftOf(saved)[key]);
    setConflicts((keys) => keys.filter((entry) => entry !== key));
  }

  function display(value: Draft[keyof Draft]) {
    if (typeof value === "boolean") return t(value ? "configValueOn" : "configValueOff");
    return value ?? "—";
  }

  async function save(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!draft || !value || !saved || !canWrite || !dirty || busy || conflicts.length > 0) return;
    setBusy(true);
    setMessage(null);
    const response = await fetch(`/api/v1/projects/${projectId}/operator-settings`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...value, expectedVersion: saved.version }),
    }).catch(() => null);
    if (response?.status === 409) {
      const failure = (await response.json().catch(() => null)) as { error?: string } | null;
      if (failure?.error === "stale_version") {
        const refreshed = await load({ base: saved, local: draft });
        setMessage(refreshed ? "stale" : "error");
      } else {
        setMessage("error");
      }
      setBusy(false);
      return;
    }
    const body: unknown = response?.ok ? await response.json().catch(() => null) : null;
    const parsed = body === null ? null : outputSchema.safeParse(body);
    if (!parsed?.success) {
      setMessage("error");
      setBusy(false);
      return;
    }
    setSaved(parsed.data);
    setDraft(draftOf(parsed.data));
    setMessage("saved");
    setBusy(false);
    router.refresh();
  }

  const status = message && (
    <span className={message === "error" ? "error" : undefined}>
      {message === "saved"
        ? t("configApplied")
        : message === "stale"
          ? t("configStale")
          : t("error")}
      {message === "error" && (
        <button
          type="button"
          className="secondary"
          onClick={() => {
            setMessage(null);
            if (saved && draft) {
              setBusy(true);
              void load({ base: saved, local: draft }).finally(() => {
                setBusy(false);
              });
            }
          }}
        >
          {t("retryLoad")}
        </button>
      )}
    </span>
  );

  return (
    <section className={styles.operatorSettings} aria-labelledby={`${titleId}-title`}>
      <h3 id={`${titleId}-title`}>{label("operatorSettingsTitle")}</h3>
      <p className="muted">{label("operatorSettingsHint")}</p>
      {draft === null || saved === null ? (
        <p className={styles.loadState} role={message === "error" ? "alert" : "status"}>
          {message === "error" ? (
            <>
              {t("error")}{" "}
              <button
                type="button"
                className="secondary"
                onClick={() => {
                  setMessage(null);
                  void load();
                }}
              >
                {t("retryLoad")}
              </button>
            </>
          ) : (
            t("operatorDevicesLoading")
          )}
        </p>
      ) : (
        <form className={styles.form} onSubmit={(event) => void save(event)}>
          <Group>
            <Row label={label("operatorSettingsBadge")}>
              {(props) => (
                <input
                  {...props}
                  type="text"
                  required
                  maxLength={16}
                  autoComplete="off"
                  value={draft.shortLabel}
                  disabled={!canWrite || busy}
                  onChange={(event) => {
                    update("shortLabel", event.target.value);
                  }}
                />
              )}
            </Row>
            <Row label={label("operatorSettingsColor")}>
              {(props) => (
                <input
                  {...props}
                  type="color"
                  value={draft.color}
                  disabled={!canWrite || busy}
                  onChange={(event) => {
                    update("color", event.target.value);
                  }}
                />
              )}
            </Row>
            <Row label={label("operatorAttachmentLimit")}>
              {(props) => (
                <input
                  {...props}
                  type="number"
                  min={1}
                  max={10}
                  required
                  disabled={!canWrite || busy}
                  value={draft.attachmentLimitMiB}
                  onChange={(event) => {
                    update("attachmentLimitMiB", event.target.value);
                  }}
                />
              )}
            </Row>
            <Row label={label("operatorSettingsDraftAge")}>
              {(props) => (
                <input
                  {...props}
                  type="number"
                  inputMode="numeric"
                  required
                  min={1}
                  max={720}
                  step={1}
                  value={draft.draftThresholdHours}
                  disabled={!canWrite || busy}
                  onChange={(event) => {
                    update("draftThresholdHours", event.target.value);
                  }}
                />
              )}
            </Row>
            <Switch
              label={label("operatorSettingsAutoPrepare")}
              hint={label("operatorSettingsAutoPrepareHint")}
              checked={draft.autoPrepareInbound}
              disabled={!canWrite || !canApprove || busy}
              onChange={(checked) => {
                update("autoPrepareInbound", checked);
              }}
            />
          </Group>
          <Group note={label("operatorSettingsPromptsHint")}>
            {(
              [
                ["firstEmail", "operatorSettingsPromptFirstEmail"],
                ["reply", "operatorSettingsPromptReply"],
                ["rewrite", "operatorSettingsPromptRewrite"],
              ] as const
            ).map(([key, translationKey]) => (
              <Row key={key} label={label(translationKey)} stacked>
                {(props) => (
                  <textarea
                    {...props}
                    className={styles.prompt}
                    maxLength={8_000}
                    value={draft[key] ?? ""}
                    disabled={!canWrite || busy}
                    onChange={(event) => {
                      update(key, event.target.value || null);
                    }}
                  />
                )}
              </Row>
            ))}
          </Group>
          {conflicts.length > 0 && (
            <section aria-labelledby={`${titleId}-conflicts`}>
              <h4 id={`${titleId}-conflicts`}>{t("configConflictTitle")}</h4>
              <p>{t("configConflictHint")}</p>
              {conflicts.map((key) => (
                <fieldset key={key} className={styles.conflict}>
                  <legend>{t(fieldLabels[key])}</legend>
                  <button
                    type="button"
                    className="secondary"
                    onClick={() => {
                      resolve(key, false);
                    }}
                  >
                    {t("configKeepMine", { value: display(draft[key]) })}
                  </button>
                  <button
                    type="button"
                    className="secondary"
                    onClick={() => {
                      resolve(key, true);
                    }}
                  >
                    {t("configUseCurrent", { value: display(draftOf(saved)[key]) })}
                  </button>
                </fieldset>
              ))}
            </section>
          )}
          <Actions status={status}>
            <button
              type="submit"
              className="primary"
              disabled={!canWrite || busy || !dirty || value === null || conflicts.length > 0}
            >
              {t("configSave")}
            </button>
          </Actions>
        </form>
      )}
    </section>
  );
}
