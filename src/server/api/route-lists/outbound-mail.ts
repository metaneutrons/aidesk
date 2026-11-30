import {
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
    mcp: { not: "Recipient suggestions are for the human compose flow" },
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
    summary: "Create a ticket and queue the first outbound email",
    access: "ticket.reply",
    mcp: { not: "Only a human can initiate a new email conversation" },
    body: outboundMailInput,
    response: outboundMailResult,
    status: 202,
    run: ({ principal, params, input }) =>
      queueOutboundMail(principal, params.projectId ?? "", input),
  },
];
