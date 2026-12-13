"use client";

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { z } from "zod";
import { QrCode } from "./qr-code";

const capabilitiesSchema = z.object({ features: z.object({ pairing: z.boolean() }) });
const pairingSchema = z.object({
  code: z.string(),
  serverOrigin: z.url(),
  expiresAt: z.iso.datetime(),
  pairingId: z.uuid(),
  operator: z.object({ id: z.string(), name: z.string(), email: z.email() }),
});
const devicesSchema = z.array(
  z.object({
    id: z.uuid(),
    name: z.string(),
    createdAt: z.iso.datetime(),
    lastUsedAt: z.iso.datetime().nullable(),
    revokedAt: z.iso.datetime().nullable(),
  }),
);
const actionSchema = z.object({
  cancelled: z.boolean().optional(),
  revoked: z.boolean().optional(),
});

type Pairing = z.infer<typeof pairingSchema>;
type Device = z.infer<typeof devicesSchema>[number];

async function responseJson<T>(response: Response, schema: z.ZodType<T>): Promise<T | null> {
  if (!response.ok) return null;
  const body: unknown = await response.json().catch(() => null);
  const parsed = schema.safeParse(body);
  return parsed.success ? parsed.data : null;
}

function formatRemaining(milliseconds: number): string {
  const seconds = Math.max(0, Math.ceil(milliseconds / 1000));
  const minutes = Math.floor(seconds / 60);
  return `${String(minutes).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
}

function pairingLink(pairing: Pairing): string {
  // Pairing deep-link contract: postaingang://pair?server=<origin>&code=<one-use code>.
  const link = new URL("postaingang://pair");
  link.searchParams.set("server", pairing.serverOrigin);
  link.searchParams.set("code", pairing.code);
  return link.toString();
}

export function OperatorDevicePairing() {
  const t = useTranslations();
  const locale = useLocale();
  const titleId = useId();
  const [pairingEnabled, setPairingEnabled] = useState<boolean | null>(null);
  const [devices, setDevices] = useState<Device[] | null>(null);
  const [devicesLoading, setDevicesLoading] = useState(true);
  const [devicesFailed, setDevicesFailed] = useState(false);
  const [pairing, setPairing] = useState<Pairing | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [codeCopied, setCodeCopied] = useState(false);
  const [working, setWorking] = useState<"create" | "cancel" | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const loadDevices = useCallback(async () => {
    setDevicesLoading(true);
    setDevicesFailed(false);
    const response = await fetch("/api/v1/me/paired-devices", {
      credentials: "same-origin",
      cache: "no-store",
    }).catch(() => null);
    const parsed = response ? await responseJson(response, devicesSchema) : null;
    if (!mounted.current) return false;
    if (parsed) {
      setDevices(parsed);
      setDevicesFailed(false);
      setDevicesLoading(false);
      return true;
    }
    setDevicesFailed(true);
    setDevicesLoading(false);
    return false;
  }, []);

  useEffect(() => {
    void (async () => {
      const response = await fetch("/api/v1/client-capabilities", {
        credentials: "same-origin",
        cache: "no-store",
      }).catch(() => null);
      const capabilities = response ? await responseJson(response, capabilitiesSchema) : null;
      if (!mounted.current) return;
      if (!capabilities) {
        setPairingEnabled(null);
        return;
      }
      setPairingEnabled(capabilities.features.pairing);
      await loadDevices();
    })();
  }, [loadDevices]);

  useEffect(() => {
    if (!pairing) return;
    const timer = window.setInterval(() => {
      setNow(Date.now());
    }, 1000);
    return () => {
      window.clearInterval(timer);
    };
  }, [pairing]);

  const expiresAt = pairing ? new Date(pairing.expiresAt) : null;
  const remaining = expiresAt ? Math.max(0, expiresAt.getTime() - now) : 0;
  const expired = Boolean(pairing && remaining === 0);
  const deepLink = useMemo(() => (pairing ? pairingLink(pairing) : null), [pairing]);
  const dateFormatter = useMemo(
    () => new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }),
    [locale],
  );
  const expiryLabel = expiresAt ? dateFormatter.format(expiresAt) : "";

  async function createPairing() {
    setWorking("create");
    setNotice(null);
    setError(null);
    const response = await fetch("/api/v1/pairings", {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      headers: { "content-type": "application/json" },
      body: "{}",
    }).catch(() => null);
    const created = response ? await responseJson(response, pairingSchema) : null;
    setWorking(null);
    if (!created) {
      setError("operatorPairingCreateError");
      return;
    }
    setNow(Date.now());
    setPairing(created);
    setCodeCopied(false);
    setNotice("operatorPairingCreated");
  }

  async function cancelPairing() {
    if (!pairing) return;
    setWorking("cancel");
    setNotice(null);
    setError(null);
    const response = await fetch(`/api/v1/pairings/${encodeURIComponent(pairing.pairingId)}`, {
      method: "DELETE",
      credentials: "same-origin",
      cache: "no-store",
    }).catch(() => null);
    const result = response ? await responseJson(response, actionSchema) : null;
    setWorking(null);
    if (result?.cancelled) {
      setPairing(null);
      setNotice("operatorPairingCancelled");
      return;
    }
    if (response?.status === 404) {
      setPairing(null);
      setNotice("operatorPairingNoLongerActive");
      await loadDevices();
      return;
    }
    setError("operatorPairingCancelError");
  }

  async function revokeDevice(device: Device) {
    if (
      !device.revokedAt &&
      window.confirm(t("operatorDeviceRevokeConfirm", { name: device.name }))
    ) {
      setRevokingId(device.id);
      setNotice(null);
      setError(null);
      const response = await fetch(`/api/v1/me/paired-devices/${encodeURIComponent(device.id)}`, {
        method: "DELETE",
        credentials: "same-origin",
        cache: "no-store",
      }).catch(() => null);
      const result = response ? await responseJson(response, actionSchema) : null;
      setRevokingId(null);
      if (result?.revoked) {
        setNotice("operatorDeviceRevoked");
        await loadDevices();
      } else if (result?.revoked === false) {
        setNotice("operatorDeviceAlreadyRevoked");
        await loadDevices();
      } else setError("operatorDeviceRevokeError");
    }
  }

  if (pairingEnabled === null) return null;

  return (
    <section className="connections operator-device-pairing" aria-labelledby={titleId}>
      <header className="operator-pairing-heading">
        <div>
          <h3 id={titleId}>{t("operatorPairingTitle")}</h3>
          <p className="muted">{t("operatorPairingDescription")}</p>
        </div>
        <button
          className="secondary"
          type="button"
          onClick={() => void loadDevices()}
          disabled={devicesLoading}
        >
          {t(devicesLoading ? "operatorDevicesLoading" : "operatorDevicesRefresh")}
        </button>
      </header>

      {error && (
        <p className="error" role="alert">
          {t(error)}
        </p>
      )}
      {notice && (
        <p className="operator-pairing-status" role="status">
          {t(notice)}
        </p>
      )}

      {pairingEnabled ? (
        <div className="operator-pairing-flow">
          {pairing ? (
            <div className="operator-pairing-challenge">
              {!expired && deepLink ? (
                <div className="operator-pairing-challenge-grid">
                  <div className="operator-pairing-qr-wrap">
                    <QrCode value={deepLink} label={t("operatorPairingQrLabel")} />
                  </div>
                  <div className="operator-pairing-details">
                    <p>
                      <strong>{t("operatorPairingServer")}</strong>
                      <code>{pairing.serverOrigin}</code>
                    </p>
                    <p>
                      <strong>{t("operatorPairingAccount")}</strong>
                      <span>
                        {pairing.operator.name} · {pairing.operator.email}
                      </span>
                    </p>
                    <p className="operator-pairing-manual">
                      <strong>{t("operatorPairingManualCode")}</strong>
                      <span className="operator-pairing-code">
                        <code>{pairing.code}</code>
                        <button
                          type="button"
                          className="secondary"
                          onClick={() => {
                            void navigator.clipboard.writeText(pairing.code).then(() => {
                              setCodeCopied(true);
                            });
                          }}
                        >
                          {t(codeCopied ? "operatorPairingCodeCopied" : "operatorPairingCopyCode")}
                        </button>
                      </span>
                    </p>
                    <a className="secondary operator-pairing-mac-link" href={deepLink}>
                      {t("operatorPairingMacLink")}
                    </a>
                    <p className="operator-pairing-expiry">
                      <strong>{t("operatorPairingExpiresAt")}</strong>
                      <time dateTime={pairing.expiresAt}>{expiryLabel}</time>
                      <span aria-live="off">
                        {t("operatorPairingExpiresIn", { time: formatRemaining(remaining) })}
                      </span>
                    </p>
                  </div>
                </div>
              ) : (
                <p className="operator-pairing-status" role="status">
                  {t("operatorPairingExpired")}
                </p>
              )}
              {!expired && <p className="operator-pairing-safety">{t("operatorPairingSafety")}</p>}
              {expired ? (
                <button
                  className="primary"
                  type="button"
                  onClick={() => void createPairing()}
                  disabled={working !== null}
                >
                  {t(
                    working === "create" ? "operatorPairingStarting" : "operatorPairingStartAgain",
                  )}
                </button>
              ) : (
                <button
                  className="secondary"
                  type="button"
                  onClick={() => void cancelPairing()}
                  disabled={working !== null}
                >
                  {t(working === "cancel" ? "operatorPairingCancelling" : "operatorPairingCancel")}
                </button>
              )}
            </div>
          ) : (
            <button
              className="primary"
              type="button"
              onClick={() => void createPairing()}
              disabled={working !== null}
            >
              {t(working === "create" ? "operatorPairingStarting" : "operatorPairingStart")}
            </button>
          )}
        </div>
      ) : (
        <p className="muted">{t("operatorPairingUnavailable")}</p>
      )}

      <div
        className="operator-paired-devices"
        role="group"
        aria-labelledby={`${titleId}-paired-devices`}
      >
        <h4 id={`${titleId}-paired-devices`}>{t("operatorDevicesTitle")}</h4>
        {devicesLoading && <p className="muted">{t("operatorDevicesLoading")}</p>}
        {devicesFailed && (
          <p className="error" role="alert">
            {t("operatorDevicesLoadError")}
          </p>
        )}
        {!devicesLoading && !devicesFailed && devices?.length === 0 && (
          <p className="muted">{t("operatorDevicesEmpty")}</p>
        )}
        {!devicesLoading && devices && devices.length > 0 && (
          <ul className="operator-paired-device-list">
            {devices.map((device) => (
              <li key={device.id}>
                <div className="operator-paired-device-info">
                  <strong>{device.name}</strong>
                  <span
                    className={
                      device.revokedAt ? "operator-device-revoked" : "operator-device-active"
                    }
                  >
                    {t(device.revokedAt ? "operatorDeviceRevokedLabel" : "operatorDeviceActive")}
                  </span>
                  <span>
                    {t("operatorDeviceCreated", {
                      date: dateFormatter.format(new Date(device.createdAt)),
                    })}
                  </span>
                  <span>
                    {device.lastUsedAt
                      ? t("operatorDeviceLastUsed", {
                          date: dateFormatter.format(new Date(device.lastUsedAt)),
                        })
                      : t("operatorDeviceNeverUsed")}
                  </span>
                  {device.revokedAt && (
                    <span>
                      {t("operatorDeviceRevokedAt", {
                        date: dateFormatter.format(new Date(device.revokedAt)),
                      })}
                    </span>
                  )}
                </div>
                {!device.revokedAt && (
                  <button
                    className="secondary"
                    type="button"
                    aria-label={`${t("operatorDeviceRevoke")}: ${device.name}`}
                    disabled={revokingId !== null}
                    onClick={() => void revokeDevice(device)}
                  >
                    {t(
                      revokingId === device.id ? "operatorDeviceRevoking" : "operatorDeviceRevoke",
                    )}
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
