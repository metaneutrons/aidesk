"use client";

import { useEffect, useId, useState } from "react";
import { useTranslations } from "next-intl";
import { SettingsLoadState, useSettingsResource } from "./settings-resource";
import { useSettingsLeaveGuard } from "./settings-leave-guard";
import { operatorPushSetupOut } from "../domain/operator-push-setup";

type Choice = "off" | "hosted" | "custom" | "environment";

export function WorkspacePushSetup() {
  const t = useTranslations();
  const id = useId();
  const {
    data: config,
    problem,
    load,
  } = useSettingsResource("/api/v1/operator-push/config", operatorPushSetupOut);
  const [choice, setChoice] = useState<Choice | null>(null);
  const [relayUrl, setRelayUrl] = useState("");
  const [relayApp, setRelayApp] = useState("aidesk");
  const [relayKey, setRelayKey] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveProblem, setSaveProblem] = useState<"error" | "conflict" | null>(null);
  const [saved, setSaved] = useState(false);
  const pendingChoice = choice ?? config?.mode ?? null;
  const dirty = Boolean(
    config &&
    (pendingChoice !== config.mode ||
      (pendingChoice === "custom" &&
        (relayUrl.trim() !== (config.relayUrl ?? "") ||
          relayApp.trim() !== (config.relayApp ?? "aidesk") ||
          relayKey.trim() !== ""))),
  );
  useSettingsLeaveGuard(dirty && !saving);

  function choose(next: Choice) {
    setChoice(next);
    if (saveProblem !== "conflict") setSaveProblem(null);
    setSaved(false);
  }

  useEffect(() => {
    if (!config) return;
    setRelayUrl(config.mode === "custom" ? (config.relayUrl ?? "") : "");
    setRelayApp(config.mode === "custom" ? (config.relayApp ?? "aidesk") : "aidesk");
  }, [config]);

  if (!config || problem)
    return <SettingsLoadState title={t("workspacePushTitle")} problem={problem} retry={load} />;

  const currentChoice: Choice = config.mode;
  const selectedChoice = choice ?? currentChoice;
  const canKeepSecret =
    config.secretConfigured &&
    config.mode === "custom" &&
    relayUrl.trim() === config.relayUrl &&
    relayApp.trim() === config.relayApp;
  const validHttpsUrl = (() => {
    try {
      const url = new URL(relayUrl.trim());
      return (
        url.protocol === "https:" &&
        url.hostname !== "" &&
        url.username === "" &&
        url.password === "" &&
        url.search === "" &&
        url.hash === ""
      );
    } catch {
      return false;
    }
  })();
  const customReady =
    validHttpsUrl &&
    /^[A-Za-z0-9._-]{1,64}$/.test(relayApp.trim()) &&
    (canKeepSecret || relayKey.trim() !== "");
  const sameCustomConfig =
    selectedChoice === "custom" &&
    config.mode === "custom" &&
    relayUrl.trim() === config.relayUrl &&
    relayApp.trim() === config.relayApp &&
    relayKey.trim() === "";
  const canSave =
    !saving &&
    (selectedChoice !== "custom" || customReady) &&
    (selectedChoice !== currentChoice ||
      (selectedChoice === "custom" && !sameCustomConfig) ||
      (selectedChoice === "hosted" && saveProblem === "error"));
  const canReregisterHosted =
    currentChoice === "hosted" && selectedChoice === "hosted" && saveProblem === null;

  async function save() {
    if (saving) return;
    setSaving(true);
    setSaveProblem(null);
    setSaved(false);
    const body =
      selectedChoice === "custom"
        ? {
            mode: "custom",
            relayUrl: relayUrl.trim(),
            relayApp: relayApp.trim(),
            expectedUpdatedAt: config?.updatedAt ?? null,
            ...(relayKey.trim() ? { relayKey: relayKey.trim() } : {}),
          }
        : { mode: selectedChoice, expectedUpdatedAt: config?.updatedAt ?? null };
    const response = await fetch("/api/v1/operator-push/config", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }).catch(() => null);
    setSaving(false);
    if (!response?.ok) {
      setSaveProblem(response?.status === 409 ? "conflict" : "error");
      return;
    }
    setRelayKey("");
    setChoice(null);
    setSaved(true);
    await load();
  }

  return (
    <section className="connections workspace-push" aria-labelledby={`${id}-title`}>
      <h3 id={`${id}-title`}>{t("workspacePushTitle")}</h3>
      <p className="muted">{t("workspacePushHint")}</p>
      {config.source === "environment" && (
        <div className="workspace-push-notice" role="status">
          <p>{t("workspacePushEnvironment")}</p>
          {config.relayUrl && (
            <p>
              {t("workspacePushEnvironmentRelay", {
                url: config.relayUrl,
                app: config.relayApp ?? "aidesk",
              })}
            </p>
          )}
          <p>{t(config.ready ? "workspacePushReady" : "workspacePushNotReady")}</p>
        </div>
      )}
      <fieldset className="workspace-push-choices">
        <legend>{t("workspacePushChoiceLabel")}</legend>
        <label>
          <input
            type="radio"
            name={`${id}-mode`}
            value="off"
            checked={selectedChoice === "off"}
            disabled={saving}
            onChange={() => {
              choose("off");
            }}
          />
          <span>{t("workspacePushOff")}</span>
        </label>
        <label>
          <input
            type="radio"
            name={`${id}-mode`}
            value="hosted"
            checked={selectedChoice === "hosted"}
            disabled={saving}
            onChange={() => {
              choose("hosted");
            }}
          />
          <span>
            <strong>{t("workspacePushHosted")}</strong>
            <small>{t("workspacePushHostedHint")}</small>
          </span>
        </label>
        <label>
          <input
            type="radio"
            name={`${id}-mode`}
            value="custom"
            checked={selectedChoice === "custom"}
            disabled={saving}
            onChange={() => {
              choose("custom");
            }}
          />
          <span>{t("workspacePushOwn")}</span>
        </label>
        <label>
          <input
            type="radio"
            name={`${id}-mode`}
            value="environment"
            checked={selectedChoice === "environment"}
            disabled={saving}
            onChange={() => {
              choose("environment");
            }}
          />
          <span>
            <strong>{t("workspacePushUseEnvironment")}</strong>
            <small>{t("workspacePushUseEnvironmentHint")}</small>
          </span>
        </label>
      </fieldset>
      {selectedChoice === "custom" && (
        <div className="workspace-push-custom">
          <p className="muted">{t("workspacePushCustomFieldsHint")}</p>
          <label htmlFor={`${id}-url`}>
            {t("workspacePushUrl")}
            <input
              id={`${id}-url`}
              type="url"
              inputMode="url"
              required
              maxLength={2048}
              autoComplete="url"
              placeholder="https://push.example.org"
              value={relayUrl}
              disabled={saving}
              onChange={(event) => {
                if (saveProblem !== "conflict") setSaveProblem(null);
                setSaved(false);
                setRelayUrl(event.target.value);
              }}
            />
          </label>
          <label htmlFor={`${id}-app`}>
            {t("workspacePushApp")}
            <input
              id={`${id}-app`}
              type="text"
              autoComplete="off"
              required
              maxLength={64}
              pattern="[A-Za-z0-9._-]{1,64}"
              value={relayApp}
              disabled={saving}
              onChange={(event) => {
                if (saveProblem !== "conflict") setSaveProblem(null);
                setSaved(false);
                setRelayApp(event.target.value);
              }}
            />
          </label>
          <label htmlFor={`${id}-secret`}>
            {t("workspacePushSecret")}
            <input
              id={`${id}-secret`}
              type="password"
              autoComplete="new-password"
              maxLength={4096}
              value={relayKey}
              disabled={saving}
              onChange={(event) => {
                if (saveProblem !== "conflict") setSaveProblem(null);
                setSaved(false);
                setRelayKey(event.target.value);
              }}
            />
            <small>
              {t(canKeepSecret ? "workspacePushSecretKeep" : "workspacePushSecretRequired")}
            </small>
          </label>
        </div>
      )}
      <p className="workspace-push-privacy">{t("workspacePushPrivacy")}</p>
      {config.mode !== "environment" && (
        <p className="workspace-push-status" role="status">
          {t(config.ready ? "workspacePushReady" : "workspacePushNotReady")}
        </p>
      )}
      {saveProblem && (
        <p className="error" role="alert">
          {t(saveProblem === "conflict" ? "workspacePushConflict" : "workspacePushSaveFailed")}
        </p>
      )}
      {saved && <p role="status">{t("workspacePushSaved")}</p>}
      <div className="workspace-push-actions">
        {saveProblem === "conflict" && (
          <button
            type="button"
            className="secondary"
            onClick={() => {
              setSaveProblem(null);
              setSaved(false);
              setChoice(null);
              void load();
            }}
          >
            {t("workspacePushReload")}
          </button>
        )}
        {canReregisterHosted ? (
          <button type="button" className="secondary" disabled={saving} onClick={() => void save()}>
            {saving ? t("workspacePushSaving") : t("workspacePushReregister")}
          </button>
        ) : (
          <button
            type="button"
            className="primary"
            disabled={!canSave || saveProblem === "conflict"}
            onClick={() => void save()}
          >
            {saving
              ? t("workspacePushSaving")
              : saveProblem === "error"
                ? t("workspacePushRetry")
                : t("workspacePushSave")}
          </button>
        )}
      </div>
      {canReregisterHosted && !saving && (
        <p className="workspace-push-status">{t("workspacePushHostedRefreshHint")}</p>
      )}
    </section>
  );
}
