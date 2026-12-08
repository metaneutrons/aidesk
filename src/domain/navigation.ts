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

// The settings and the account have addresses of their own, without a query:
//   /settings                                 the list of the workspace settings
//   /settings/<topic>                         a topic of the workspace
//   /settings/projects/<project>/<topic>      a topic of one project
//   /account                                  the list of the account topics
//   /account/<topic>                          a topic of the account (profile, notifications, security, devices,
//                                             api-tokens)
// `named` is what the desk calls the place: "" for the list of the workspace, "account" for the list of the account,
// otherwise the topic.
const accountTopics = new Set(["profile", "notifications", "security", "devices", "api-tokens"]);
const segment = (value: string) => encodeURIComponent(value);

export function settingsPath(named: string, project: string | null = null): string {
  if (named === "") return "/settings";
  if (named === "account") return "/account";
  if (accountTopics.has(named)) return `/account/${segment(named)}`;
  if (project) return `/settings/projects/${segment(project)}/${segment(named)}`;
  return `/settings/${segment(named)}`;
}

export function settingsFromPath(
  pathname: string,
): { named: string; project: string | null } | null {
  const parts = pathname.replace(/\/+$/, "").split("/").slice(1);
  let decoded: string[];
  try {
    decoded = parts.map((part) => decodeURIComponent(part));
  } catch {
    return null;
  }
  if (decoded.some((part) => part === "" || /[\\/?#]/.test(part))) return null;
  const [area, first, second, third] = decoded;
  if (area === "account") {
    if (first === undefined) return { named: "account", project: null };
    return decoded.length === 2 && accountTopics.has(first)
      ? { named: first, project: null }
      : null;
  }
  if (area !== "settings") return null;
  if (first === undefined) return { named: "", project: null };
  if (decoded.length === 2) return { named: first, project: null };
  if (first === "projects" && second && third && decoded.length === 4)
    return { named: third, project: second };
  return null;
}
