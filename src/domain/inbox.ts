import { operatorAttention } from "./operator-attention";
import { z } from "zod";
import { priorities } from "./triage";
import { viewLists } from "./views";

// How a list of tickets is ordered: the ones that wait longest first (`urgent`, the default), or the ones that came in
// last first (`newest`).
export const listOrders = ["urgent", "newest"] as const;
export const listOrder = z.enum(listOrders);
export type ListOrder = z.infer<typeof listOrder>;

export const assignmentFilter = z.union([
  z.enum(["mine", "others", "agents", "unassigned"]),
  z.string().regex(/^user:.{1,256}$/),
  z
    .string()
    .regex(/^agent:[0-9a-f-]{36}$/i)
    .refine((value) => z.uuid().safeParse(value.slice(6)).success),
]);
export const inboxQuery = z.object({
  assignment: assignmentFilter.optional(),
  view: z.enum([...viewLists, "unassigned", "remindersDue"]),
  sort: listOrder.default("urgent"),
  projects: z.array(z.uuid()).max(50),
  tag: z.string().max(100).optional(),
  priority: z.enum(priorities).optional(),
  category: z.string().max(100).optional(),
  text: z.string().trim().max(100).optional(),
  cursor: z
    .object({
      first: z.union([
        z.iso.datetime({ offset: true }),
        z.literal("infinity"),
        z.literal("-infinity"),
      ]),
      updated: z.iso.datetime({ offset: true }),
      id: z.uuid(),
      asOf: z.iso.datetime(),
    })
    .optional(),
});
export type InboxQuery = z.infer<typeof inboxQuery>;
export type InboxQueryInput = z.input<typeof inboxQuery>;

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
export type InboxPage = z.infer<typeof inboxPage>;
export interface LoadedInbox {
  page: InboxPage;
  depth: number;
}

// `asOf` keeps pagination on the same time-based snapshot, but changes on
// every first-page read. It is not inbox content and must not trigger a redraw.
export function sameInboxContent(left: InboxPage, right: InboxPage): boolean {
  const content = ({ rows, cursor, tags, categories }: InboxPage) =>
    JSON.stringify({
      rows,
      cursor: cursor && { first: cursor.first, updated: cursor.updated, id: cursor.id },
      tags,
      categories,
    });
  return content(left) === content(right);
}

export function appendInboxPage(current: InboxPage, next: InboxPage): InboxPage {
  const ids = new Set(current.rows.map(({ id }) => id));
  return {
    ...current,
    cursor: next.cursor,
    rows: [...current.rows, ...next.rows.filter(({ id }) => !ids.has(id))],
  };
}

export async function readInboxDepth(
  query: string,
  signal: AbortSignal,
  depth: number,
  readPage: (
    query: string,
    signal: AbortSignal,
    cursor?: NonNullable<InboxPage["cursor"]>,
  ) => Promise<InboxPage>,
): Promise<LoadedInbox> {
  let page: InboxPage | undefined;
  let cursor: InboxPage["cursor"] = null;
  let loaded = 0;
  for (let index = 0; index < Math.max(1, depth); index += 1) {
    const next = await readPage(query, signal, cursor ?? undefined);
    if (signal.aborted) throw new Error("inbox_aborted");
    page = page ? appendInboxPage(page, next) : next;
    loaded += 1;
    cursor = next.cursor;
    if (!cursor) break;
  }
  if (!page) throw new Error("inbox_unavailable");
  return { page, depth: loaded };
}

export function mergeInboxRefresh(
  current: LoadedInbox,
  refreshed: LoadedInbox,
  requestedDepth: number,
): LoadedInbox {
  if (current.depth > requestedDepth) return current;
  if (current.depth === refreshed.depth && sameInboxContent(current.page, refreshed.page))
    return current;
  return refreshed;
}
