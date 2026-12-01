import { env, operatorWorkspaceEnabled } from "./env";
import type { OperatorPushTransportConfig } from "./operator-push-transports";

export function operatorPushConfig(): OperatorPushTransportConfig {
  if (!operatorWorkspaceEnabled()) return {};
  const {
    APNS_TEAM_ID: teamId,
    APNS_KEY_ID: keyId,
    APNS_PRIVATE_KEY: privateKeyPem,
    APNS_TOPIC: topic,
    APNS_ENVIRONMENT: environment,
    VAPID_SUBJECT: subject,
    VAPID_PUBLIC_KEY: publicKey,
    VAPID_PRIVATE_KEY: privateKey,
    PUSH_RELAY_URL: relayUrl,
    PUSH_RELAY_KEY: relayKey,
    PUSH_RELAY_APP: relayApp,
    APP_URL: appUrl,
  } = env();
  return {
    // A relay, when one is configured, carries the APNs pushes; otherwise this installation's own APNs key.
    ...(relayUrl && relayKey
      ? { apns: { relayUrl, relayKey, relayApp, server: new URL(appUrl).host, environment } }
      : teamId && keyId && privateKeyPem && topic
        ? {
            apns: {
              teamId,
              keyId,
              privateKeyPem: privateKeyPem.replaceAll("\\n", "\n"),
              topic,
              environment,
            },
          }
        : {}),
    ...(subject && publicKey && privateKey ? { webPush: { subject, publicKey, privateKey } } : {}),
  };
}
