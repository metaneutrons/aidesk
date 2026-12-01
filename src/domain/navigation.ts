export function safeReturnTo(value: unknown): string {
  if (typeof value !== "string" || !value.startsWith("/")) return "/";
  const base = new URL("https://aidesk.invalid");
  try {
    const target = new URL(value, base);
    return target.origin === base.origin ? target.pathname + target.search + target.hash : "/";
  } catch {
    return "/";
  }
}

export type NavigationSearch =
  string | URLSearchParams | Readonly<Record<string, string | readonly string[] | undefined>>;

function searchOf(value?: NavigationSearch): URLSearchParams {
  if (value === undefined) return new URLSearchParams();
  if (typeof value === "string") return new URLSearchParams(value);
  if (value instanceof URLSearchParams) return new URLSearchParams(value);
  const search = new URLSearchParams();
  for (const key of Object.keys(value)) {
    const item = value[key];
    if (typeof item === "string") search.append(key, item);
    else if (Array.isArray(item))
      for (const entry of item as readonly string[]) search.append(key, entry);
  }
  return search;
}

export function pathWithSearch(path: string, value?: NavigationSearch): string {
  const search = searchOf(value).toString();
  return search ? `${path}?${search}` : path;
}

// A ticket has a path of its own. Other query state, such as inbox filters or
// protocol parameters, remains available on that path.
export function ticketUrl(ticketId: string, value?: NavigationSearch): string {
  const search = searchOf(value);
  search.delete("ticket");
  if (search.has("settings")) {
    search.delete("settings");
    search.delete("project");
  }
  return pathWithSearch(`/tickets/${encodeURIComponent(ticketId)}`, search);
}

export function ticketIdFromPath(pathname: string): string | null {
  const match = /^\/tickets\/([^/]+)\/?$/.exec(pathname);
  if (!match?.[1]) return null;
  try {
    const ticketId = decodeURIComponent(match[1]);
    return ticketId.length > 0 && !/[\\/?#]/.test(ticketId) ? ticketId : null;
  } catch {
    return null;
  }
}
