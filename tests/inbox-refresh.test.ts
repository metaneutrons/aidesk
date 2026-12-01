import { describe, expect, it } from "vitest";
import {
  appendInboxPage,
  mergeInboxRefresh,
  readInboxDepth,
  sameInboxContent,
  type InboxPage,
} from "../src/domain/inbox";

const page: InboxPage = {
  rows: [
    {
      id: "00000000-0000-4000-8000-000000000001",
      number: 12,
      projectId: "00000000-0000-4000-8000-000000000002",
      subject: "A question",
      status: "open",
      requesterName: "Ada",
      requesterEmail: "ada@example.test",
      language: "en",
      revision: 1,
      pendingSince: "2026-11-30T09:00:00.000Z",
      remindAt: null,
      tags: ["billing"],
      priority: "normal",
      category: "Account",
      junkAt: null,
      assigneeUserId: null,
      assigneeAgentId: null,
      snippet: null,
    },
  ],
  cursor: {
    first: "2026-11-30T09:00:00.000Z",
    updated: "2026-11-30T09:30:00.000Z",
    id: "00000000-0000-4000-8000-000000000001",
    asOf: "2026-11-30T10:00:00.000Z",
  },
  tags: [{ tag: "billing", count: 1 }],
  categories: ["Account"],
};
const secondPage: InboxPage = {
  ...page,
  rows: [
    {
      ...page.rows[0]!,
      id: "00000000-0000-4000-8000-000000000003",
      number: 13,
      subject: "A follow-up",
    },
  ],
  cursor: {
    ...page.cursor!,
    updated: "2026-11-30T09:45:00.000Z",
    id: "00000000-0000-4000-8000-000000000003",
  },
  tags: [],
  categories: [],
};

function readPageChain(asOf: string) {
  return (
    _query: string,
    _signal: AbortSignal,
    cursor?: NonNullable<InboxPage["cursor"]>,
  ): Promise<InboxPage> => {
    return Promise.resolve(
      cursor
        ? { ...secondPage, cursor: { ...secondPage.cursor!, asOf } }
        : { ...page, cursor: { ...page.cursor!, asOf } },
    );
  };
}

describe("sameInboxContent", () => {
  it("ignores only the time snapshot used to page the same inbox", () => {
    const refreshed = {
      ...page,
      cursor: { ...page.cursor!, asOf: "2026-11-30T10:01:00.000Z" },
    };

    expect(sameInboxContent(page, refreshed)).toBe(true);
  });

  it("detects changes to tickets, facets, and the pagination position", () => {
    expect(
      sameInboxContent(page, {
        ...page,
        rows: [{ ...page.rows[0]!, subject: "A new question" }],
      }),
    ).toBe(false);
    expect(sameInboxContent(page, { ...page, tags: [{ tag: "billing", count: 2 }] })).toBe(false);
    expect(
      sameInboxContent(page, {
        ...page,
        cursor: { ...page.cursor!, updated: "2026-11-30T09:45:00.000Z" },
      }),
    ).toBe(false);
  });

  it("revalidates every loaded page and retains the aggregate when nothing changed", async () => {
    const signal = new AbortController().signal;
    const seenCursors: (InboxPage["cursor"] | undefined)[] = [];
    const readFreshPage = (
      query: string,
      requestSignal: AbortSignal,
      cursor?: NonNullable<InboxPage["cursor"]>,
    ) => {
      seenCursors.push(cursor);
      return readPageChain(page.cursor!.asOf)(query, requestSignal, cursor);
    };
    const loaded = await readInboxDepth("view=inbox", signal, 2, readFreshPage);
    const refreshed = await readInboxDepth(
      "view=inbox",
      signal,
      loaded.depth,
      readPageChain("2026-11-30T10:01:00.000Z"),
    );
    const merged = mergeInboxRefresh(loaded, refreshed, loaded.depth);

    expect(loaded.page.rows.map(({ id }) => id)).toEqual([
      page.rows[0]!.id,
      secondPage.rows[0]!.id,
    ]);
    expect(loaded.depth).toBe(2);
    expect(seenCursors).toEqual([undefined, page.cursor]);
    expect(merged).toBe(loaded);
  });

  it("keeps a page loaded while a shallower refresh is racing with load more", async () => {
    const signal = new AbortController().signal;
    const first = await readInboxDepth("view=inbox", signal, 1, readPageChain(page.cursor!.asOf));
    const afterLoadMore = {
      page: appendInboxPage(first.page, secondPage),
      depth: first.depth + 1,
    };
    const lateRefresh = { page: { ...page, rows: [] }, depth: 1 };

    expect(mergeInboxRefresh(afterLoadMore, lateRefresh, first.depth)).toBe(afterLoadMore);
    expect(afterLoadMore.page.rows).toHaveLength(2);
  });
});
