import { composeFiles } from "../domain/compose-attachments";
import { z } from "zod";
import type { Action } from "./permissions";

export const outboundMailLimits = {
  email: 254,
  name: 160,
  subject: 250,
  markdown: 100_000,
} as const;
export const outboundMailActions = ["project.read", "ticket.read", "ticket.reply"] as const;
export const agentOutboundMailActions = [...outboundMailActions, "ticket.outbound"] as const;

// An agent manager who can compose can explicitly delegate first-email access to a token.
export function mayGrantOutboundMail(held: readonly Action[]): boolean {
  return (
    held.includes("agent.manage") && outboundMailActions.every((action) => held.includes(action))
  );
}

// Mail headers must be single-line and contain no ASCII control characters.
// eslint-disable-next-line no-control-regex
const headerText = /^[^\u0000-\u001f\u007f]+$/u;

export const outboundMailInput = z
  .object({
    email: z.string().trim().toLowerCase().pipe(z.email().max(outboundMailLimits.email)),
    name: z.string().trim().min(1).max(outboundMailLimits.name).regex(headerText).optional(),
    subject: z.string().trim().min(1).max(outboundMailLimits.subject).regex(headerText),
    markdown: z.string().trim().min(1).max(outboundMailLimits.markdown),
    attachments: composeFiles,
    idempotencyKey: z.uuid(),
  })
  .strict();

export const outboundMailResult = z.object({
  ticketId: z.uuid(),
  duplicate: z.boolean(),
  draft: z.literal(true).optional(),
});

export const recipientQuery = z.object({
  query: z.string().trim().min(2).max(outboundMailLimits.email),
});

export const recipientResults = z.object({
  recipients: z.array(z.object({ email: z.string(), name: z.string() })),
});

export const outboundStartKind = "outbound_start";
