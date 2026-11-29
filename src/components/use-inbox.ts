"use client";
import { useEffect, useRef, useState } from "react";
import type { z } from "zod";
import { inboxPage, type InboxQuery } from "../domain/inbox";

type Page = z.infer<typeof inboxPage>;
type Load =
  { key: string; state: "loading" | "error" } | { key: string; state: "ready"; page: Page };

async function fetchPage(query: string, signal: AbortSignal, cursor?: Page["cursor"]) {
  const params = new URLSearchParams(query);
  if (cursor) params.set("cursor", JSON.stringify(cursor));
  const response = await fetch(`/api/desk/inbox?${params.toString()}`, { signal });
  if (!response.ok) throw new Error("inbox_unavailable");
  return inboxPage.parse(await response.json());
}

export function useInbox(
  view: InboxQuery["view"] | null,
  projects: string[],
  tag: string | null,
  priority: InboxQuery["priority"] | "",
  category: string,
  search: string,
  revision: number,
) {
  const params = new URLSearchParams();
  if (view) params.set("view", view);
  for (const project of projects) params.append("project", project);
  if (tag) params.set("tag", tag);
  if (priority) params.set("priority", priority);
  if (category) params.set("category", category);
  if (search.trim()) params.set("q", search.trim());
  const query = params.toString();
  const [attempt, setAttempt] = useState(0);
  const key = JSON.stringify([query, revision, attempt]);
  const scope = JSON.stringify(projects);
  const [load, setLoad] = useState<Load>();
  const [facets, setFacets] = useState<{
    scope: string;
    tags: Page["tags"];
    categories: Page["categories"];
  }>();
  const [more, setMore] = useState<{ key: string; state: "loading" | "error" }>();
  const active = useRef<AbortController | null>(null);

  useEffect(() => {
    if (view === null) return;
    const controller = new AbortController();
    active.current = controller;
    const timer = window.setTimeout(
      () => {
        void fetchPage(query, controller.signal)
          .then((page) => {
            if (controller.signal.aborted) return;
            setLoad({ key, state: "ready", page });
            setFacets({ scope, tags: page.tags, categories: page.categories });
          })
          .catch(() => {
            if (!controller.signal.aborted) setLoad({ key, state: "error" });
          });
      },
      search.trim() ? 250 : 0,
    );
    return () => {
      window.clearTimeout(timer);
      controller.abort();
      active.current = null;
    };
  }, [key, query, search, view, scope]);

  const current = load?.key === key ? load : undefined;
  const page = current?.state === "ready" ? current.page : null;
  const loadingMore = more?.key === key && more.state === "loading";
  function loadMore() {
    const controller = active.current;
    if (!page?.cursor || !controller || loadingMore) return;
    setMore({ key, state: "loading" });
    void fetchPage(query, controller.signal, page.cursor)
      .then((next) => {
        if (controller.signal.aborted) return;
        const ids = new Set(page.rows.map(({ id }) => id));
        setLoad({
          key,
          state: "ready",
          page: {
            ...page,
            cursor: next.cursor,
            rows: [...page.rows, ...next.rows.filter(({ id }) => !ids.has(id))],
          },
        });
        setMore(undefined);
      })
      .catch(() => {
        if (!controller.signal.aborted) setMore({ key, state: "error" });
      });
  }
  return {
    page,
    facets: facets?.scope === scope ? facets : null,
    state: current?.state ?? "loading",
    loadingMore,
    moreFailed: more?.key === key && more.state === "error",
    loadMore,
    retry: () => {
      setAttempt((number) => number + 1);
    },
  };
}
