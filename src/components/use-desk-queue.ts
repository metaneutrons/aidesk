"use client";
import { useEffect, useRef, useState } from "react";
import { deskQueuePage } from "../domain/desk-queue";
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

export function useDeskQueue(enabled: boolean, projects: string[], revision: string | number) {
  const query = new URLSearchParams(projects.map((id) => ["project", id])).toString();
  const [attempt, setAttempt] = useState(0);
  const key = JSON.stringify([query, revision, attempt]);
  const [state, setState] = useState<Queue>();
  const [more, setMore] = useState<{ key: string; failed: boolean }>();
  const active = useRef<AbortController | null>(null);
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    active.current = controller;
    void readDeskQueue(query, undefined, controller.signal)
      .then((page) => {
        if (!controller.signal.aborted) setState({ key, page, failed: false });
      })
      .catch(() => {
        if (!controller.signal.aborted) setState({ key, page: null, failed: true });
      });
    return () => {
      controller.abort();
      active.current = null;
    };
  }, [enabled, key, query]);

  const current = state?.key === key ? state : undefined;
  const page = current?.page ?? null;
  const loadingMore = more?.key === key && !more.failed;
  function loadMore() {
    const controller = active.current;
    if (!controller || !page?.next || loadingMore) return;
    setMore({ key, failed: false });
    void readDeskQueue(query, page.next, controller.signal)
      .then((next) => {
        if (controller.signal.aborted) return;
        setState({ key, failed: false, page: { ...next, items: [...page.items, ...next.items] } });
        setMore(undefined);
      })
      .catch(() => {
        if (!controller.signal.aborted) setMore({ key, failed: true });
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
