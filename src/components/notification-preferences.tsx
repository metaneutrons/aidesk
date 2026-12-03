"use client";
import { useEffect, useId, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { z } from "zod";
import { SettingsLoadState, useSettingsResource } from "./settings-resource";
import { Group } from "./form";
import { notificationKinds, preferenceOut } from "../domain/notifications";
// For each kind of notification, whether it reaches the signed-in operator in the desk and by mail. A project decides
// first which events notify at all (see the configuration of the project); this is the choice of each person.
type Preferences = z.infer<typeof preferenceOut>["preferences"];
export function NotificationPreferences() {
  const t = useTranslations();
  const titleId = useId();
  const [rows, setRows] = useState<Preferences | null>(null);
  const [failed, setFailed] = useState<string[]>([]);
  const [savedAny, setSavedAny] = useState(false);
  const resource = useSettingsResource("/api/v1/me/notification-preferences", preferenceOut);
  const pending = useRef(new Set<string>());
  useEffect(() => {
    if (resource.data) setRows(resource.data.preferences);
  }, [resource.data]);
  if (!rows || resource.problem)
    return (
      <SettingsLoadState
        title={t("notificationPrefsTitle")}
        problem={resource.problem}
        retry={resource.load}
      />
    );

  async function change(
    kind: (typeof notificationKinds)[number],
    channel: "desk" | "mail",
    on: boolean,
  ) {
    const key = kind + channel;
    if (pending.current.has(key)) return;
    pending.current.add(key);
    const apply = (value: boolean) => {
      setRows(
        (current) =>
          current?.map((row) => (row.kind === kind ? { ...row, [channel]: value } : row)) ?? null,
      );
    };
    apply(on);
    setFailed((keys) => keys.filter((entry) => entry !== key));
    const response = await fetch("/api/v1/me/notification-preferences", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ preferences: [{ kind, [channel]: on }] }),
    }).catch(() => null);
    const parsed = response?.ok
      ? preferenceOut.safeParse(await response.json().catch(() => null))
      : null;
    const saved = parsed?.success
      ? parsed.data.preferences.find((row) => row.kind === kind)
      : undefined;
    pending.current.delete(key);
    apply(saved?.[channel] ?? !on);
    if (saved) setSavedAny(true);
    else setFailed((keys) => [...keys, key]);
  }
  return (
    <section className="connections notification-preferences" aria-labelledby={`${titleId}-title`}>
      <h3 id={`${titleId}-title`}>{t("notificationPrefsTitle")}</h3>
      <p className="muted">{t("notificationPrefsHint")}</p>
      <Group>
        {rows.map((row) => (
          <div className="row" key={row.kind}>
            <div className="row-label">
              <span>{t(`notificationKind_${row.kind}`)}</span>
            </div>
            <div className="row-control">
              {(["desk", "mail"] as const).map((channel) => (
                <label key={channel} className="inline-switch">
                  {t(channel === "desk" ? "notificationPrefsDesk" : "notificationPrefsMail")}
                  <input
                    type="checkbox"
                    className="switch"
                    checked={row[channel]}
                    disabled={pending.current.has(row.kind + channel)}
                    aria-label={`${t(`notificationKind_${row.kind}`)}: ${t(channel === "desk" ? "notificationPrefsDesk" : "notificationPrefsMail")}`}
                    onChange={(event) => {
                      void change(row.kind, channel, event.target.checked);
                    }}
                  />
                </label>
              ))}
            </div>
          </div>
        ))}
      </Group>
      {(failed.length > 0 || (savedAny && pending.current.size === 0)) && (
        <p className={failed.length > 0 ? "error" : "muted"} role="status">
          {t(failed.length ? "notificationPrefsError" : "notificationPrefsSaved")}
        </p>
      )}
    </section>
  );
}
