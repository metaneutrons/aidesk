import {
  operatorSettingsOutput,
  operatorSettingsWrite,
} from "../../../domain/operator-project-settings";
import {
  operatorDraftDiscard,
  operatorDraftResponse,
  operatorDraftSend,
  operatorDraftSendResponse,
  operatorDraftWrite,
  operatorDraftSyncQuery,
  operatorDraftSyncResponse,
} from "../../../domain/operator-drafts";
import { inboundSuggestion, operatorSuggestionResponse } from "../../operator-suggestions";
import { z } from "zod";
import {
  discardOperatorDraft,
  listOperatorDrafts,
  sendOperatorDraft,
  syncOperatorDrafts,
  putOperatorDraft,
} from "../../operator-drafts";
import { getOperatorSettings, putOperatorSettings } from "../../operator-project-settings";
import { Reply } from "../reply";
import type { Route } from "../route-types";

const conflictResponse = z.object({
  error: z.literal("stale_version"),
  draft: operatorDraftResponse,
});
const draftResult = (
  result: Awaited<ReturnType<typeof putOperatorDraft | typeof discardOperatorDraft>>,
) =>
  result.outcome === "conflict"
    ? new Reply({ error: "stale_version", draft: result.draft }, 409)
    : result.draft;
const sendResult = (result: Awaited<ReturnType<typeof sendOperatorDraft>>) =>
  result.outcome === "conflict"
    ? new Reply({ error: "stale_version", draft: result.draft }, 409)
    : { id: result.id, ticketId: result.ticketId, duplicate: result.duplicate };

export const OperatorDraftRoutes: Route[] = [
  {
    id: "operator.inbound_suggestion",
    method: "GET",
    path: "/tickets/{ticketId}/operator-suggestion",
    tag: "Operator workspace",
    operatorWorkspace: true,
    summary: "Read the current automatic reply suggestion without adopting it",
    access: "ticket.read",
    mcp: { not: "Human composition workspace" },
    response: operatorSuggestionResponse,
    headers: { "Cache-Control": "private, no-store" },
    run: ({ principal, params }) => inboundSuggestion(principal, params.ticketId ?? ""),
  },
  {
    id: "operator.drafts_sync",
    method: "GET",
    path: "/me/drafts/changes",
    tag: "Operator workspace",
    operatorWorkspace: true,
    summary: "Recover changed drafts and reconcile cached draft IDs after disconnection",
    access: "human",
    mcp: { not: "Human composition workspace" },
    query: operatorDraftSyncQuery,
    response: operatorDraftSyncResponse,
    headers: { "Cache-Control": "private, no-store" },
    run: ({ principal, query }) => syncOperatorDrafts(principal, query.get("cursor") ?? undefined),
  },
  {
    id: "operator.drafts_list",
    method: "GET",
    path: "/me/drafts",
    tag: "Operator workspace",
    operatorWorkspace: true,
    summary: "List this operator's active composition drafts",
    access: "human",
    mcp: { not: "Human composition workspace" },
    response: z.array(operatorDraftResponse),
    headers: { "Cache-Control": "private, no-store" },
    run: ({ principal }) => listOperatorDrafts(principal),
  },
  {
    id: "operator.drafts_put",
    method: "PUT",
    path: "/me/drafts/{draftId}",
    tag: "Operator workspace",
    operatorWorkspace: true,
    summary:
      "Save a composition draft at an expected version, or create it under a client-generated UUID",
    access: "human",
    mcp: { not: "Human composition workspace" },
    body: operatorDraftWrite,
    response: operatorDraftResponse,
    conflict: conflictResponse,
    headers: { "Cache-Control": "private, no-store" },
    run: async ({ principal, params, input }) =>
      draftResult(await putOperatorDraft(principal, params.draftId ?? "", input)),
  },
  {
    id: "operator.drafts_discard",
    method: "DELETE",
    path: "/me/drafts/{draftId}",
    tag: "Operator workspace",
    operatorWorkspace: true,
    summary: "Discard a composition draft at an expected version",
    access: "human",
    mcp: { not: "Human composition workspace" },
    body: operatorDraftDiscard,
    response: operatorDraftResponse,
    conflict: conflictResponse,
    headers: { "Cache-Control": "private, no-store" },
    run: async ({ principal, params, input }) =>
      draftResult(await discardOperatorDraft(principal, params.draftId ?? "", input)),
  },
  {
    id: "operator.drafts_send",
    method: "POST",
    path: "/me/drafts/{draftId}/send",
    tag: "Operator workspace",
    operatorWorkspace: true,
    summary:
      "Atomically accept one saved draft version, queueing its reply or first email or recording its note",
    access: "human",
    mcp: { not: "Human composition workspace" },
    body: operatorDraftSend,
    response: operatorDraftSendResponse,
    conflict: conflictResponse,
    status: 202,
    headers: { "Cache-Control": "private, no-store" },
    run: async ({ principal, params, input }) =>
      sendResult(await sendOperatorDraft(principal, params.draftId ?? "", input)),
  },
  {
    id: "operator.project_settings_get",
    method: "GET",
    path: "/projects/{projectId}/operator-settings",
    tag: "Operator workspace",
    operatorWorkspace: true,
    summary: "Read project workspace settings and the version used for updates",
    access: "config.read",
    mcp: { not: "Managed in the web project settings" },
    response: operatorSettingsOutput,
    run: ({ principal, params }) => getOperatorSettings(principal, params.projectId ?? ""),
  },
  {
    id: "operator.project_settings_put",
    method: "PUT",
    path: "/projects/{projectId}/operator-settings",
    tag: "Operator workspace",
    operatorWorkspace: true,
    summary: "Update project workspace settings using the observed configuration version",
    access: "config.write",
    mcp: { not: "Managed in the web project settings" },
    body: operatorSettingsWrite,
    response: operatorSettingsOutput,
    run: ({ principal, params, input }) =>
      putOperatorSettings(principal, params.projectId ?? "", input),
  },
];
