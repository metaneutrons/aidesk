"use client";

import { useEffect, useId, useRef, useState } from "react";
import { z } from "zod";
import { PushDeviceInventory } from "./push-device-inventory";
import { Group } from "./form";

const capabilities = z
  .object({
    features: z.object({ webPush: z.boolean() }).loose(),
    webPushPublicKey: z.string().nullable(),
  })
  .loose();
const registeredDevice = z.object({ id: z.uuid() });
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const installationStorageKey = "aidesk:operator-push:installation";
const deviceStoragePrefix = "aidesk:operator-push:device:";
const workerPath = "/operator-push-worker.js";

export interface OperatorBrowserPushLabels {
  title: string;
  hint: string;
  enable: string;
  disable: string;
  loading: string;
  enabled: string;
  disabled: string;
  unsupported: string;
  denied: string;
  unavailable: string;
  error: string;
}

export interface OperatorBrowserPushProps {
  labels: OperatorBrowserPushLabels;
  accountId: string;
}

type DisplayStatus =
  "loading" | "enabled" | "disabled" | "unsupported" | "denied" | "unavailable" | "error";

/** Returns a usable server key only when the full capability response is present. */
export function discoveredWebPushKey(value: unknown): string | null {
  const parsed = capabilities.safeParse(value);
  if (!parsed.success || !parsed.data.features.webPush || !parsed.data.webPushPublicKey)
    return null;
  try {
    const bytes = decodeApplicationServerKey(parsed.data.webPushPublicKey);
    return bytes.length === 65 && bytes[0] === 4 ? parsed.data.webPushPublicKey : null;
  } catch {
    return null;
  }
}

function decodeApplicationServerKey(value: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error("Invalid application server key");
  const binary = atob(
    value.replaceAll("-", "+").replaceAll("_", "/") + "===".slice((value.length + 3) % 4),
  );
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function createUuid(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, "0"));
  return `${hex.slice(0, 4).join("")}-${hex.slice(4, 6).join("")}-${hex.slice(6, 8).join("")}-${hex.slice(8, 10).join("")}-${hex.slice(10).join("")}`;
}

function installationId(accountId: string): string {
  const storageKey = `${installationStorageKey}:${accountId}`;
  try {
    const stored = window.localStorage.getItem(storageKey);
    if (stored && uuidPattern.test(stored)) return stored;
    const created = createUuid();
    window.localStorage.setItem(storageKey, created);
    return created;
  } catch {
    // Storage can be disabled. A per-page identifier still lets this session register safely.
    return createUuid();
  }
}

function readDeviceId(id: string): string | null {
  try {
    const stored = window.localStorage.getItem(`${deviceStoragePrefix}${id}`);
    return stored && uuidPattern.test(stored) ? stored : null;
  } catch {
    return null;
  }
}

function saveDeviceId(installation: string, deviceId: string | null) {
  try {
    const key = `${deviceStoragePrefix}${installation}`;
    if (deviceId) window.localStorage.setItem(key, deviceId);
    else window.localStorage.removeItem(key);
  } catch {
    // The device id also remains in component state for the lifetime of the page.
  }
}

function browserSupportsPush(): boolean {
  return (
    window.isSecureContext &&
    "serviceWorker" in navigator &&
    "PushManager" in window &&
    "Notification" in window
  );
}

function subscriptionBody(subscription: PushSubscription, id: string) {
  const json = subscription.toJSON();
  if (!json.endpoint || !json.keys?.p256dh || !json.keys.auth)
    throw new Error("Incomplete browser push subscription");
  return {
    platform: "webpush" as const,
    installationId: id,
    label: "Browser",
    subscription: {
      endpoint: json.endpoint,
      keys: { p256dh: json.keys.p256dh, auth: json.keys.auth },
    },
  };
}

async function registerSubscription(subscription: PushSubscription, id: string): Promise<string> {
  const response = await fetch("/api/v1/me/push-devices", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(subscriptionBody(subscription, id)),
  });
  const body: unknown = response.ok ? await response.json().catch(() => null) : null;
  const parsed = registeredDevice.safeParse(body);
  if (!parsed.success) throw new Error("Push registration failed");
  return parsed.data.id;
}

async function revokeDevice(deviceId: string): Promise<void> {
  const response = await fetch(`/api/v1/me/push-devices/${encodeURIComponent(deviceId)}`, {
    method: "DELETE",
  });
  // A device can also have been revoked from another signed-in session.
  if (!response.ok && response.status !== 404) throw new Error("Push revocation failed");
}

export function OperatorBrowserPush({ labels, accountId }: OperatorBrowserPushProps) {
  const scope = `/operator-notifications/${encodeURIComponent(accountId)}/`;
  const titleId = useId();
  const publicKey = useRef<string | null>(null);
  const installation = useRef<string | null>(null);
  const supported = useRef(false);
  const permission = useRef<NotificationPermission | null>(null);
  const [status, setStatus] = useState<DisplayStatus>("loading");
  const [canEnable, setCanEnable] = useState(false);
  const [hasSubscription, setHasSubscription] = useState(false);
  const [deviceId, setDeviceId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let activeEffect = true;
    const isCurrent = () => activeEffect;
    const updateStatus = (next: DisplayStatus) => {
      if (isCurrent()) setStatus(next);
    };
    void (async () => {
      const currentInstallation = installationId(accountId);
      installation.current = currentInstallation;
      const storedDeviceId = readDeviceId(currentInstallation);
      setDeviceId(storedDeviceId);

      supported.current = browserSupportsPush();
      if (!supported.current) {
        updateStatus("unsupported");
        return;
      }

      permission.current = Notification.permission;
      const capabilityResponse = await fetch("/api/v1/client-capabilities", {
        cache: "no-store",
      }).catch(() => null);
      const capabilityBody: unknown = capabilityResponse?.ok
        ? await capabilityResponse.json().catch(() => null)
        : null;
      const key = discoveredWebPushKey(capabilityBody);
      if (!isCurrent()) return;
      publicKey.current = key;
      setCanEnable(key !== null);

      let foundSubscription = false;
      let knownDeviceId = storedDeviceId;
      try {
        const registration = key
          ? await navigator.serviceWorker.register(workerPath, { scope })
          : await navigator.serviceWorker.getRegistration(scope);
        let subscription = registration ? await registration.pushManager.getSubscription() : null;
        foundSubscription = subscription !== null;

        // A revoked server registration stays revoked until the operator explicitly opts in.
        // Match the server record before trusting a subscription or a cached row id.
        let active = false;
        if (knownDeviceId) {
          const response = await fetch("/api/v1/me/push-devices", { cache: "no-store" });
          if (!response.ok) throw new Error("Cannot verify push registration");
          const records = z
            .array(z.object({ id: z.uuid(), revokedAt: z.string().nullable() }))
            .parse(await response.json());
          active = records.some((row) => row.id === knownDeviceId && row.revokedAt === null);
        }
        if (!isCurrent()) return;
        const expectedKey = key ? decodeApplicationServerKey(key) : null;
        const currentKey = subscription?.options.applicationServerKey;
        const changedKey =
          currentKey &&
          expectedKey &&
          (currentKey.byteLength !== expectedKey.byteLength ||
            expectedKey.some((byte, index) => byte !== new Uint8Array(currentKey)[index]));
        if (!active || changedKey || !subscription) {
          if (active && knownDeviceId) await revokeDevice(knownDeviceId);
          if (subscription) await subscription.unsubscribe();
          saveDeviceId(currentInstallation, null);
          knownDeviceId = null;
          if (isCurrent()) setDeviceId(null);
          subscription = null;
          foundSubscription = false;
        }
        if (!isCurrent()) return;
        setHasSubscription(subscription !== null);
        if (subscription || knownDeviceId) updateStatus("enabled");
        else if (permission.current === "denied") updateStatus("denied");
        else if (!key) updateStatus("unavailable");
        else updateStatus("disabled");
      } catch {
        if (!isCurrent()) return;
        setHasSubscription(foundSubscription);
        updateStatus("error");
      }
    })();
    return () => {
      activeEffect = false;
    };
  }, [accountId, scope]);

  async function enable() {
    if (!supported.current || !publicKey.current || !installation.current) return;
    setBusy(true);
    try {
      let granted = Notification.permission;
      if (granted === "default") granted = await Notification.requestPermission();
      permission.current = granted;
      if (granted !== "granted") {
        setStatus(granted === "denied" ? "denied" : "disabled");
        return;
      }

      const registration = await navigator.serviceWorker.register(workerPath, { scope });
      const subscription =
        (await registration.pushManager.getSubscription()) ??
        (await registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: decodeApplicationServerKey(publicKey.current),
        }));
      const registeredId = await registerSubscription(subscription, installation.current);
      saveDeviceId(installation.current, registeredId);
      setDeviceId(registeredId);
      setHasSubscription(true);
      setStatus("enabled");
    } catch {
      setStatus("error");
    } finally {
      setBusy(false);
    }
  }

  async function disable() {
    if (!installation.current) return;
    setBusy(true);
    try {
      let activeSubscription: PushSubscription | null = null;
      if (supported.current) {
        const registration = await navigator.serviceWorker.getRegistration(scope);
        activeSubscription = registration ? await registration.pushManager.getSubscription() : null;
      }

      let registeredId = deviceId;
      // Recover safely if storage was cleared after subscription registration: obtain this
      // installation's row id, revoke only that row, then unsubscribe this browser endpoint.
      if (!registeredId && activeSubscription && installation.current) {
        registeredId = await registerSubscription(activeSubscription, installation.current);
      }
      if (registeredId) await revokeDevice(registeredId);
      if (activeSubscription) await activeSubscription.unsubscribe();

      saveDeviceId(installation.current, null);
      setDeviceId(null);
      setHasSubscription(false);
      setStatus(
        !supported.current
          ? "unsupported"
          : permission.current === "denied"
            ? "denied"
            : publicKey.current
              ? "disabled"
              : "unavailable",
      );
    } catch {
      setStatus("error");
    } finally {
      setBusy(false);
    }
  }

  const visibleStatus: DisplayStatus = busy ? "loading" : status;
  const statusText = labels[visibleStatus];
  const hasRegistration = hasSubscription || deviceId !== null;
  const showEnable = canEnable && !hasRegistration && permission.current !== "denied";
  const showDisable = hasRegistration;

  return (
    <>
      <section className="connections operator-browser-push" aria-labelledby={`${titleId}-title`}>
        <h3 id={`${titleId}-title`}>{labels.title}</h3>
        <p className="muted">{labels.hint}</p>
        <Group>
          <div className="row">
            <div className="row-label">
              <span role="status">{statusText}</span>
            </div>
            <div className="row-control">
              {showEnable && (
                <button
                  className="secondary"
                  type="button"
                  disabled={busy}
                  onClick={() => void enable()}
                >
                  {busy ? labels.loading : labels.enable}
                </button>
              )}
              {showDisable && (
                <button
                  className="secondary"
                  type="button"
                  disabled={busy}
                  onClick={() => void disable()}
                >
                  {busy ? labels.loading : labels.disable}
                </button>
              )}
            </div>
          </div>
        </Group>
        {status === "error" && (
          <p className="error" role="alert">
            {labels.error}
          </p>
        )}
      </section>
      <PushDeviceInventory key={deviceId ?? "unregistered"} currentDeviceId={deviceId} />
    </>
  );
}
