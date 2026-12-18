"use client";
import { useState } from "react";
import { useFormatter, useTranslations } from "next-intl";
import { z } from "zod";
import { operatorPushDeviceOut } from "../domain/push-device";
import { SettingsLoadState, useSettingsResource } from "./settings-resource";

const inventory = z.array(operatorPushDeviceOut);
export function PushDeviceInventory({
  operatorId,
  currentDeviceId,
}: {
  operatorId?: string;
  currentDeviceId?: string | null;
}) {
  const t = useTranslations();
  const format = useFormatter();
  const path = operatorId
    ? `/api/v1/operators/${encodeURIComponent(operatorId)}/push-devices`
    : "/api/v1/me/push-devices";
  const { data: devices, load, problem } = useSettingsResource(path, inventory);
  const [confirm, setConfirm] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState(false);
  const title = t("pushInventory");
  if (problem || !devices)
    return <SettingsLoadState title={title} problem={problem} retry={load} />;
  async function revoke(id: string) {
    setBusy(true);
    const response = await fetch(`${path}/${encodeURIComponent(id)}`, { method: "DELETE" }).catch(
      () => null,
    );
    setFailure(!response?.ok);
    if (response?.ok) {
      setConfirm(null);
      await load();
    }
    setBusy(false);
  }
  return (
    <section aria-label={title} className="connections">
      <h3>{title}</h3>
      <p className="muted">{t("pushInventoryHint")}</p>
      {devices.length === 0 && <p>{t("pushInventoryEmpty")}</p>}
      {failure && (
        <p role="alert" className="error">
          {t("operatorDeviceRevokeError")}
        </p>
      )}
      <ul className="session-list">
        {devices.map((device) => (
          <li key={device.id}>
            <strong>
              {device.label} ·{" "}
              {device.platform === "apns"
                ? "Apple"
                : device.platform === "android"
                  ? "Android"
                  : t("pushBrowser")}{" "}
              · {device.id.slice(-8)}
            </strong>
            <small>
              {t("operatorDeviceCreated", {
                date: format.dateTime(new Date(device.createdAt), {
                  dateStyle: "medium",
                  timeStyle: "short",
                }),
              })}
            </small>
            {device.lastDeliveredAt && (
              <small>
                {t("pushLastDelivery", {
                  date: format.dateTime(new Date(device.lastDeliveredAt), {
                    dateStyle: "medium",
                    timeStyle: "short",
                  }),
                })}
              </small>
            )}
            {device.revokedAt ? (
              <span>{t("operatorDeviceRevokedLabel")}</span>
            ) : device.id === currentDeviceId ? (
              <span>{t("pushCurrent")}</span>
            ) : confirm === device.id ? (
              <div>
                <p>{t("pushConfirm", { name: device.label })}</p>
                <button
                  className="danger"
                  type="button"
                  disabled={busy}
                  onClick={() => void revoke(device.id)}
                >
                  {t("pushRevoke")}
                </button>{" "}
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setConfirm(null);
                  }}
                >
                  {t("cancel")}
                </button>
              </div>
            ) : (
              <button
                className="secondary"
                type="button"
                disabled={busy}
                onClick={() => {
                  setFailure(false);
                  setConfirm(device.id);
                }}
              >
                {t("pushRevoke")}
              </button>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
