import { nativeProtocol, nativeProtocolRange, serverVersion } from "../native-protocol";
import { operatorPushConfig } from "../../operator-push-config";
import { createHash } from "node:crypto";
import { z } from "zod";
import { env, operatorWorkspaceEnabled } from "../../env";
import type { Route } from "../route-types";

export function operatorInstance() {
  const origin = new URL(env().APP_URL).origin;
  const id = createHash("sha256").update(origin).digest("hex");
  return { origin, id };
}

export const ClientCapabilityRoutes: Route[] = [
  {
    id: "operator.client_capabilities",
    method: "GET",
    path: "/client-capabilities",
    public: true,
    tag: "Operator workspace",
    summary: "Discover the installation and negotiate the operator workspace protocol",
    access: "any",
    mcp: { not: "Client protocol discovery" },
    response: z.object({
      instance: z.object({ origin: z.url(), id: z.string() }),
      contractVersion: z.string(),
      clientProtocol: nativeProtocolRange,
      serverVersion: z.string().optional(),
      features: z.object({
        pairing: z.boolean(),
        inboxViews: z.boolean(),
        queue: z.boolean(),
        queueSort: z.boolean(),
        messageTranslations: z.boolean(),
        trash: z.boolean().optional(),
        drafts: z.boolean(),
        draftRecovery: z.boolean(),
        sendReceipts: z.boolean().optional(),
        composerContext: z.boolean(),
        firstEmailAssist: z.boolean(),
        rewrite: z.boolean(),
        inboundSuggestions: z.boolean(),
        webPush: z.boolean(),
        apns: z.boolean(),
      }),
      webPushPublicKey: z.string().nullable(),
    }),
    headers: { "Cache-Control": "no-store" },
    run: async () => {
      const enabled = operatorWorkspaceEnabled();
      const push = await operatorPushConfig();
      return {
        instance: operatorInstance(),
        contractVersion: "0.1.0",
        clientProtocol: nativeProtocol,
        serverVersion,
        features: {
          pairing: enabled,
          inboxViews: true,
          queue: enabled,
          queueSort: enabled,
          messageTranslations: enabled,
          trash: true,
          drafts: enabled,
          draftRecovery: enabled,
          sendReceipts: enabled,
          composerContext: enabled,
          firstEmailAssist: enabled,
          rewrite: enabled,
          inboundSuggestions: enabled,
          webPush: Boolean(push.webPush),
          apns: Boolean(push.apns),
        },
        webPushPublicKey: push.webPush?.publicKey ?? null,
      };
    },
  },
];
