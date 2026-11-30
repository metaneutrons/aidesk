import {
  agentOutboundMailActions,
  outboundMailInput,
  outboundMailResult,
  recipientQuery,
  recipientResults,
} from "../../../domain/outbound-mail";
import { findRecipients, queueOutboundMail } from "../../outbound-mail";
import type { Route } from "../route-types";

export const OutboundMailRoutes: Route[] = [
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
