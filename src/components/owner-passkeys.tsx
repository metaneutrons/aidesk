"use client";
import { useId, useState } from "react";
import { useTranslations } from "next-intl";
import { startRegistration } from "@simplewebauthn/browser";
import { SettingsLoadState, useSettingsResource } from "./settings-resource";
import { z } from "zod";
import { Actions, Group, Row } from "./form";
import { useZone } from "./time-zone";
// The passkeys of the owner who is signed in: the second factor after the password, in the place of the
// code of the authenticator app, which stays as the way back.
const listSchema = z.array(
  z.object({
    id: z.string(),
    name: z.string().nullish(),
    createdAt: z.string().nullish(),
    backedUp: z.boolean().optional(),
  }),
);
type Message = "passkeyAdded" | "passkeyAddError" | "passkeyRemoved" | "passkeyRemoveError" | null;
export function OwnerPasskeys({ locale }: { locale: string }) {
  const t = useTranslations();
  const zone = useZone();
  const nameId = useId();
  const {
    data: passkeys,
    problem,
    load,
  } = useSettingsResource("/api/auth/passkey/list-user-passkeys", listSchema);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<Message>(null);
  async function add(): Promise<void> {
    setBusy(true);
    setMessage(null);
    try {
      const label = name.trim() || t("passkeyDefaultName");
      const options = await fetch(
        `/api/auth/passkey/generate-register-options?name=${encodeURIComponent(label)}`,
      );
      if (!options.ok) throw new Error("options");
      const optionsJSON = (await options.json()) as Parameters<
        typeof startRegistration
      >[0]["optionsJSON"];
      const attestation = await startRegistration({ optionsJSON });
      const verified = await fetch("/api/auth/passkey/verify-registration", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ response: attestation, name: label }),
      });
      if (!verified.ok) throw new Error("verify");
      setName("");
      setMessage("passkeyAdded");
    } catch {
      setMessage("passkeyAddError");
    }
    await load();
    setBusy(false);
  }
  async function remove(id: string): Promise<void> {
    setBusy(true);
    const response = await fetch("/api/auth/passkey/delete-passkey", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id }),
    }).catch(() => null);
    setMessage(response?.ok ? "passkeyRemoved" : "passkeyRemoveError");
    await load();
    setBusy(false);
  }
  if (passkeys === null || problem === "denied")
    return <SettingsLoadState title={t("passkeysTitle")} problem={problem} retry={load} />;
  return (
    <section className="passkeys" aria-labelledby={`${nameId}-title`}>
      <h3 id={`${nameId}-title`}>{t("passkeysTitle")}</h3>
      <p className="muted">{t("passkeysHint")}</p>
      {problem && (
        <div>
          <p role="alert" className="error">
            {t("settingsStaleRead")}
          </p>
          <button
            type="button"
            className="secondary"
            onClick={() => {
              void load();
            }}
          >
            {t("retryLoad")}
          </button>
        </div>
      )}
      {passkeys.length === 0 ? (
        <p className="muted">{t("passkeyNone")}</p>
      ) : (
        <ul className="token-list">
          {passkeys.map((entry) => {
            const label = entry.name ?? t("passkeyDefaultName");
            return (
              <li key={entry.id}>
                <strong>{label}</strong>
                {entry.createdAt && (
                  <span>
                    {t("passkeyCreated", {
                      date: new Intl.DateTimeFormat(locale, {
                        ...zone,
                        dateStyle: "medium",
                      }).format(new Date(entry.createdAt)),
                    })}
                  </span>
                )}
                <button
                  type="button"
                  className="secondary"
                  disabled={busy || !!problem}
                  aria-label={`${t("passkeyRemove")}: ${label}`}
                  onClick={() => {
                    void remove(entry.id);
                  }}
                >
                  {t("passkeyRemove")}
                </button>
              </li>
            );
          })}
        </ul>
      )}
      <form
        className="stack"
        onSubmit={(event) => {
          event.preventDefault();
          void add();
        }}
      >
        <Group>
          <Row label={t("passkeyName")}>
            {(props) => (
              <input
                {...props}
                value={name}
                maxLength={60}
                onChange={(event) => {
                  setName(event.target.value);
                }}
              />
            )}
          </Row>
        </Group>
        <Actions
          status={
            message && (
              <span className={message.endsWith("Error") ? "error" : undefined}>{t(message)}</span>
            )
          }
        >
          <button className="primary" type="submit" disabled={busy || !!problem}>
            {t("passkeyAdd")}
          </button>
        </Actions>
      </form>
    </section>
  );
}
