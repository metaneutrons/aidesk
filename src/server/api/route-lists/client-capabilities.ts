import { nativeProtocol, nativeProtocolRange, serverVersion } from "../native-protocol";
import { operatorPushConfig } from "../../operator-push-config";
import { createHash } from "node:crypto";
import { z } from "zod";
import { env, isolated, operatorWorkspaceEnabled } from "../../env";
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
        folderCounts: z
          .boolean()
          .optional()
          .describe("GET /folders/counts reports the number of entries of each folder"),
        messageTranslations: z.boolean(),
        trash: z.boolean().optional(),
        trashDetail: z
          .boolean()
          .optional()
          .describe("Read a trashed conversation without enabling composition"),
        trashEmpty: z
          .boolean()
          .optional()
          .describe("POST /trash/empty erases the listed tickets of the recycle bin at once"),
        drafts: z.boolean(),
        draftSend: z
          .boolean()
          .optional()
          .describe("POST /me/drafts/{draftId}/send atomically accepts a saved version once"),
        draftRecovery: z.boolean(),
        composeAttachments: z.boolean().optional(),
        sendReceipts: z.boolean().optional(),
        composerContext: z.boolean(),
        draftAssist: z
          .boolean()
          .optional()
          .describe("Drafts and rewrites by a model; false while the installation is isolated"),
        firstEmailAssist: z.boolean(),
        rewrite: z.boolean(),
        inboundSuggestions: z.boolean(),
        webPush: z.boolean(),
        apns: z.boolean(),
        androidPush: z
          .boolean()
          .describe(
            "Paired Android devices can register FCM tokens for generic relay notifications",
          ),
      }),
      webPushPublicKey: z.string().nullable(),
    }),
    headers: { "Cache-Control": "no-store" },
    run: async () => {
      const enabled = operatorWorkspaceEnabled();
      // An isolated installation calls no model: the features that need one are not offered.
      const models = enabled && !isolated();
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
          folderCounts: true,
          messageTranslations: models,
          trash: true,
          trashDetail: true,
          trashEmpty: true,
          drafts: enabled,
          draftSend: enabled,
          draftRecovery: enabled,
          composeAttachments: true,
          sendReceipts: enabled,
          composerContext: enabled,
          draftAssist: models,
          firstEmailAssist: models,
          rewrite: models,
          inboundSuggestions: models,
          webPush: Boolean(push.webPush),
          apns: Boolean(push.apns),
          androidPush: Boolean(push.android),
        },
        webPushPublicKey: push.webPush?.publicKey ?? null,
      };
    },
  },
];
