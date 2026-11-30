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
  } = env();
  return {
    ...(teamId && keyId && privateKeyPem && topic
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
