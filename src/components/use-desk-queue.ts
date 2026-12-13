"use client";
import { useEffect, useRef, useState } from "react";
import { deskQueuePage } from "../domain/desk-queue";
import type { ListOrder } from "../domain/inbox";
import type { z } from "zod";

type Page = z.infer<typeof deskQueuePage>;
interface Queue {
  key: string;
  page: Page | null;
  failed: boolean;
}

export async function readDeskQueue(
  query: string,
  cursor?: string,
  signal?: AbortSignal,
): Promise<Page> {
  const params = new URLSearchParams(query);
  if (cursor) params.set("cursor", cursor);
  const response = await fetch(`/api/desk/queue?${params.toString()}`, { signal: signal ?? null });
  if (!response.ok) throw new Error("queue_unavailable");
  return deskQueuePage.parse(await response.json());
}

// Rebuild the prefix the operator has already loaded from one fresh snapshot. Queue cursors are
// snapshot-specific, so comparing only the first page would miss changes on later loaded pages.
export async function readDeskQueuePrefix(
  query: string,
  itemCount: number,
  signal?: AbortSignal,
  read: typeof readDeskQueue = readDeskQueue,
): Promise<Page> {
  let page = await read(query, undefined, signal);
  const items = [...page.items];
  while (items.length < itemCount && page.next) {
    const next = await read(query, page.next, signal);
    if (!next.items.length) {
      page = next;
      break;
    }
    items.push(...next.items);
    page = next;
  }
  return { ...page, items };
}

// snapshotAt and next are intentionally excluded: each check creates a new snapshot and opaque
// cursor. Whether there is another page is observable queue state because it changes the pager.
export function sameDeskQueueContent(left: Page, right: Page): boolean {
  return (
    (left.next === null) === (right.next === null) &&
    JSON.stringify(left.items) === JSON.stringify(right.items)
  );
}

export function useDeskQueue(
  enabled: boolean,
  projects: string[],
  revision: string | number,
  order: ListOrder = "urgent",
  assignment = "",
) {
  const params = new URLSearchParams(projects.map((id) => ["project", id]));
  if (assignment) params.set("assignment", assignment);
  if (order === "newest") params.set("sort", order);
  const query = params.toString();
  const key = query;
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<Queue>();
  const [more, setMore] = useState<{ key: string; failed: boolean }>();
  const active = useRef<AbortController | null>(null);
  const stateRef = useRef<Queue | undefined>(undefined);
  stateRef.current = state;
  const continuation = useRef<{ key: string; cursor: string | null } | undefined>(undefined);
  const refreshing = useRef(false);
  const moreActive = useRef(false);

  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    active.current = controller;
    const previous = stateRef.current?.key === key ? stateRef.current : undefined;
    const retained = previous?.page ?? null;
    refreshing.current = retained !== null;
    moreActive.current = false;
    setMore(undefined);

    void (async () => {
      try {
        const page = retained
          ? await readDeskQueuePrefix(query, retained.items.length, controller.signal)
          : await readDeskQueue(query, undefined, controller.signal);
        if (controller.signal.aborted || active.current !== controller) return;
        continuation.current = { key, cursor: page.next };
        if (!retained || !sameDeskQueueContent(retained, page)) {
          const nextState = { key, page, failed: false };
          stateRef.current = nextState;
          setState(nextState);
        }
      } catch {
        if (controller.signal.aborted || active.current !== controller || retained) return;
        const failed = { key, page: null, failed: true };
        stateRef.current = failed;
        setState(failed);
      } finally {
        if (active.current === controller) refreshing.current = false;
      }
    })();

    return () => {
      controller.abort();
      if (active.current === controller) active.current = null;
      refreshing.current = false;
      moreActive.current = false;
    };
  }, [enabled, key, query, revision, attempt]);

  const current = state?.key === key ? state : undefined;
  const page = current?.page ?? null;
  const loadingMore = more?.key === key && !more.failed;
  function loadMore() {
    const controller = active.current;
    const currentState = stateRef.current;
    const currentPage = currentState?.key === key ? currentState.page : null;
    const cursor =
      continuation.current?.key === key ? continuation.current.cursor : currentPage?.next;
    if (
      !controller ||
      controller.signal.aborted ||
      refreshing.current ||
      moreActive.current ||
      !currentPage ||
      !cursor
    )
      return;
    moreActive.current = true;
    setMore({ key, failed: false });
    void readDeskQueue(query, cursor, controller.signal)
      .then((next) => {
        if (
          controller.signal.aborted ||
          active.current !== controller ||
          refreshing.current ||
          stateRef.current !== currentState
        )
          return;
        const nextState: Queue = {
          key,
          failed: false,
          page: { ...next, items: [...currentPage.items, ...next.items] },
        };
        continuation.current = { key, cursor: next.next };
        stateRef.current = nextState;
        setState(nextState);
        setMore(undefined);
        moreActive.current = false;
      })
      .catch(() => {
        if (controller.signal.aborted || active.current !== controller) return;
        setMore({ key, failed: true });
        moreActive.current = false;
      });
  }

  return {
    query,
    page,
    state: current?.failed ? "error" : page ? "ready" : "loading",
    loadingMore,
    moreFailed: more?.key === key && more.failed,
    loadMore,
    retry: () => {
      setAttempt((number) => number + 1);
    },
  };
}
