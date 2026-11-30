import { operatorAttention } from "./operator-attention";
import { z } from "zod";
import { priorities } from "./triage";
import { viewLists } from "./views";

export const inboxQuery = z.object({
  view: z.enum([...viewLists, "unassigned", "remindersDue"]),
  projects: z.array(z.uuid()).max(50),
  tag: z.string().max(100).optional(),
  priority: z.enum(priorities).optional(),
  category: z.string().max(100).optional(),
  text: z.string().trim().max(100).optional(),
  cursor: z
    .object({
      first: z.union([z.iso.datetime({ offset: true }), z.literal("infinity")]),
      updated: z.iso.datetime({ offset: true }),
      id: z.uuid(),
      asOf: z.iso.datetime(),
    })
    .optional(),
});
export type InboxQuery = z.infer<typeof inboxQuery>;

export const ticketSchema = z.object({
  id: z.uuid(),
  number: z.number().nullable(),
  projectId: z.uuid(),
  subject: z.string(),
  status: z.enum(["open", "waiting", "resolved"]),
  requesterName: z.string(),
  requesterEmail: z.string(),
  language: z.string(),
  revision: z.number(),
  pendingSince: z.string().nullable(),
  remindAt: z.string().nullable(),
  tags: z.array(z.string()),
  priority: z.string(),
  category: z.string().nullable(),
  junkAt: z.string().nullable(),
  assigneeUserId: z.string().nullable(),
  assigneeAgentId: z.string().nullable(),
});

export const inboxPage = z.object({
  rows: z.array(
    ticketSchema.extend({
      snippet: z.string().nullable(),
      attention: operatorAttention.nullable().optional(),
    }),
  ),
  cursor: inboxQuery.shape.cursor.unwrap().nullable(),
  tags: z.array(z.object({ tag: z.string(), count: z.number() })),
  categories: z.array(z.string()),
});
