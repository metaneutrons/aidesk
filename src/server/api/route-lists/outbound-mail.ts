import { getSendReceipt, sendReceiptResponse } from "../../send-receipts";
import {
  assistFirstEmail,
  firstEmailAssistInput,
  firstEmailAssistOutput,
} from "../../first-email-assist";
import { z } from "zod";
import {
  agentOutboundMailActions,
  outboundMailInput,
  outboundMailResult,
  recipientQuery,
  recipientResults,
} from "../../../domain/outbound-mail";
import { composerContext, findRecipients, queueOutboundMail } from "../../outbound-mail";
import type { Route } from "../route-types";

export const OutboundMailRoutes: Route[] = [
  {
    id: "operator.send_receipt",
    operatorWorkspace: true,
    method: "GET",
    path: "/projects/{projectId}/send-receipts/{sendId}",
    tag: "Operator workspace",
    summary: "Check if this operator's send request was accepted without sending again",
    access: "ticket.read",
    mcp: { not: "Human composition workspace" },
    query: z.object({ ticket: z.uuid().optional() }),
    response: sendReceiptResponse,
    run: ({ principal, params, query }) =>
      getSendReceipt(principal, params.projectId ?? "", params.sendId ?? "", query.get("ticket")),
  },
  {
    id: "tickets.outbound_assist",
    operatorWorkspace: true,
    method: "POST",
    path: "/projects/{projectId}/outbound/draft-assist",
    tag: "Operator workspace",
    summary:
      "Draft or rewrite a first email from its subject, recipient and any text already typed. An optional instruction applies to this request only; nothing is queued for delivery",
    access: "ticket.reply",
    mcp: { not: "Human composition workspace" },
    body: firstEmailAssistInput,
    response: firstEmailAssistOutput,
    run: ({ principal, params, input }) =>
      assistFirstEmail(principal, params.projectId ?? "", input),
  },
  {
    id: "tickets.composer_context",
    operatorWorkspace: true,
    method: "GET",
    path: "/projects/{projectId}/composer-context",
    tag: "Operator workspace",
    summary: "Resolve the effective sender and availability of first-email composition",
    access: "ticket.reply",
    mcp: { not: "Human composition workspace" },
    response: z.object({
      projectId: z.uuid(),
      shortLabel: z.string(),
      color: z.string(),
      defaultLanguage: z.string(),
      from: z.object({ address: z.string(), name: z.string() }).nullable(),
      archived: z.boolean(),
      canSend: z.boolean(),
    }),
    run: ({ principal, params }) => composerContext(principal, params.projectId ?? ""),
  },
  {
    id: "tickets.recipients",
    method: "GET",
    path: "/projects/{projectId}/recipients",
    tag: "Tickets",
    summary: "Suggest recipients from tickets in this project",
    access: "ticket.reply",
    mcp: { tool: "tickets_find_recipients", requires: agentOutboundMailActions },
    query: recipientQuery,
    response: recipientResults,
    run: ({ principal, params, query }) =>
      findRecipients(principal, params.projectId ?? "", query.get("query")),
  },
  {
    id: "tickets.outbound",
    method: "POST",
    path: "/projects/{projectId}/outbound",
    tag: "Tickets",
    summary:
      "Start an email conversation. Under review, the first email from an agent is saved as a draft",
    access: "ticket.reply",
    mcp: { tool: "tickets_send_outbound", requires: agentOutboundMailActions },
    body: outboundMailInput,
    response: outboundMailResult,
    status: 202,
    run: ({ principal, params, input }) =>
      queueOutboundMail(principal, params.projectId ?? "", input),
  },
];
