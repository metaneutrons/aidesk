"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  appendInboxPage,
  inboxPage,
  mergeInboxRefresh,
  readInboxDepth,
  type InboxPage,
  type InboxQuery,
  type ListOrder,
} from "../domain/inbox";

type Page = InboxPage;
type Load =
  | { key: string; state: "loading" | "error" }
  | ({ key: string; state: "ready" } & { page: Page; depth: number });

export async function fetchPage(query: string, signal: AbortSignal, cursor?: Page["cursor"]) {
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
  order: ListOrder = "urgent",
  assignment = "",
) {
  const params = new URLSearchParams();
  if (view) params.set("view", view);
  for (const project of projects) params.append("project", project);
  if (tag) params.set("tag", tag);
  if (priority) params.set("priority", priority);
  if (category) params.set("category", category);
  if (assignment) params.set("assignment", assignment);
  if (order === "newest") params.set("sort", order);
  if (search.trim()) params.set("q", search.trim());
  const query = params.toString();
  const [attempt, setAttempt] = useState(0);
  // A refresh revision starts another request without making the current page
  // disappear. Query and retry changes still select a distinct page.
  const key = JSON.stringify([query, attempt]);
  const scope = JSON.stringify(projects);
  const [load, setLoad] = useState<Load>();
  const [facets, setFacets] = useState<{
    scope: string;
    tags: Page["tags"];
    categories: Page["categories"];
  }>();
  const [more, setMore] = useState<{ key: string; state: "loading" | "error" }>();
  const active = useRef<AbortController | null>(null);
  const activeMode = useRef<"refresh" | "more" | null>(null);
  const latestLoad = useRef(load);
  latestLoad.current = load;

  const refreshInbox = useCallback(() => {
    const previous = latestLoad.current;
    const requestedDepth = previous?.key === key && previous.state === "ready" ? previous.depth : 1;
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    activeMode.current = "refresh";
    setMore((current) => (current?.state === "loading" ? undefined : current));
    void readInboxDepth(query, controller.signal, requestedDepth, fetchPage)
      .then((refreshed) => {
        if (controller.signal.aborted) return;
        setLoad((current) => {
          if (current?.key === key && current.state === "ready") {
            const merged = mergeInboxRefresh(current, refreshed, requestedDepth);
            return merged === current ? current : { key, state: "ready", ...merged };
          }
          return { key, state: "ready", ...refreshed };
        });
        setFacets((current) =>
          current?.scope === scope &&
          JSON.stringify([current.tags, current.categories]) ===
            JSON.stringify([refreshed.page.tags, refreshed.page.categories])
            ? current
            : { scope, tags: refreshed.page.tags, categories: refreshed.page.categories },
        );
      })
      .catch(() => {
        if (!controller.signal.aborted)
          setLoad((current) =>
            current?.key === key && current.state === "ready" ? current : { key, state: "error" },
          );
      })
      .finally(() => {
        if (active.current === controller) {
          active.current = null;
          activeMode.current = null;
        }
      });
    return controller;
  }, [key, query, scope]);

  useEffect(() => {
    if (view === null) return;
    let controller: AbortController | undefined;
    const timer = window.setTimeout(
      () => {
        controller = refreshInbox();
      },
      search.trim() ? 250 : 0,
    );
    return () => {
      window.clearTimeout(timer);
      controller?.abort();
      if (active.current === controller) {
        active.current = null;
        activeMode.current = null;
      }
    };
  }, [key, query, revision, refreshInbox, search, view]);

  useEffect(() => {
    if (view === null) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible" && activeMode.current === null) refreshInbox();
    }, 60_000);
    return () => {
      window.clearInterval(timer);
      active.current?.abort();
      active.current = null;
      activeMode.current = null;
    };
  }, [key, query, refreshInbox, view]);

  const current = load?.key === key ? load : undefined;
  const page = current?.state === "ready" ? current.page : null;
  const loadingMore = more?.key === key && more.state === "loading";
  function loadMore() {
    if (!page?.cursor || loadingMore) return;
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    activeMode.current = "more";
    setMore({ key, state: "loading" });
    void fetchPage(query, controller.signal, page.cursor)
      .then((next) => {
        if (controller.signal.aborted) return;
        setLoad((current) => {
          if (current?.key !== key || current.state !== "ready") return current;
          return {
            ...current,
            page: appendInboxPage(current.page, next),
            depth: current.depth + 1,
          };
        });
        setMore((current) => (current?.key === key ? undefined : current));
      })
      .catch(() => {
        if (!controller.signal.aborted) setMore({ key, state: "error" });
      })
      .finally(() => {
        if (active.current === controller) {
          active.current = null;
          activeMode.current = null;
        }
      });
  }
  return {
    page,
    query,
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
