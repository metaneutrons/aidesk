import { describe, expect, it } from "vitest";
import {
  readDeskQueuePrefix,
  sameDeskQueueContent,
  type readDeskQueue,
} from "../src/components/use-desk-queue";

type Page = Parameters<typeof sameDeskQueueContent>[0];
type Item = Page["items"][number];

function item(id: string): Item {
  return { ticketId: id } as Item;
}

function page(ids: string[], next: string | null, snapshotAt = "2026-11-30T12:00:00.000Z"): Page {
  return { items: ids.map(item), next, snapshotAt };
}

describe("desk queue foreground revalidation", () => {
  it("reads through the loaded prefix and ignores fresh snapshot metadata", async () => {
    const calls: (string | undefined)[] = [];
    const pages = new Map<string | undefined, Page>([
      [undefined, page(["one", "two"], "fresh-page-2", "2026-11-30T12:01:00.000Z")],
      ["fresh-page-2", page(["three"], "fresh-page-3", "2026-11-30T12:01:00.000Z")],
    ]);
    const read: typeof readDeskQueue = (_query, cursor) => {
      calls.push(cursor);
      const result = pages.get(cursor);
      if (!result) return Promise.reject(new Error("unexpected_cursor"));
      return Promise.resolve(result);
    };

    const refreshed = await readDeskQueuePrefix("project=project-id", 3, undefined, read);

    expect(calls).toEqual([undefined, "fresh-page-2"]);
    expect(refreshed.items.map((entry) => entry.ticketId)).toEqual(["one", "two", "three"]);
    expect(refreshed.next).toBe("fresh-page-3");
    expect(sameDeskQueueContent(page(["one", "two", "three"], "old-page-3"), refreshed)).toBe(true);
  });

  it("detects changes in later loaded pages and changes to whether more work exists", () => {
    const loaded = page(["one", "two", "three"], "old-page-3");

    expect(sameDeskQueueContent(loaded, page(["one", "changed", "three"], "new-page-3"))).toBe(
      false,
    );
    expect(sameDeskQueueContent(loaded, page(["one", "two", "three"], null))).toBe(false);
  });
});
