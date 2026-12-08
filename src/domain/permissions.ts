export const actions = [
  "project.read",
  "project.manage",
  "ticket.read",
  "ticket.read_files",
  "ticket.reply",
  "ticket.outbound",
  "ticket.note",
  "ticket.assign",
  "ticket.resolve",
  "ticket.junk",
  "intake.manage",
  "integration.manage",
  "agent.manage",
  "config.read",
  "config.write",
  "config.approve",
  "github.publish",
  "audit.read",
  // Erases a ticket or everything about a requester, and takes out what the system holds about a requester as a
  // file; no preset holds either of them.
  "data.erase",
  "data.export",
] as const;
export type Action = (typeof actions)[number];
// Actions that expose a workspace or project settings topic. Keep this list
// aligned with the project topics in the settings navigation.
export const settingsProjectActions = [
  "project.manage",
  "ticket.assign",
  "agent.manage",
  "intake.manage",
  "integration.manage",
  "config.read",
  "audit.read",
  "data.export",
  "data.erase",
] as const satisfies readonly Action[];
export interface Grant {
  projectId: string;
  actions: readonly Action[];
}
export interface Principal {
  id: string;
  kind: "human" | "agent";
  deviceId?: string;
  /** Set when the request was made with a personal API token. */
  tokenId?: string;
  active: boolean;
  owner: boolean;
  grants: readonly Grant[];
}
export function permits(principal: Principal, projectId: string, action: Action): boolean {
  return (
    principal.active &&
    principal.grants.some(
      (grant) => grant.projectId === projectId && grant.actions.includes(action),
    )
  );
}
export function allowedProjectIds(principal: Principal, action: Action = "project.read"): string[] {
  return principal.active
    ? [
        ...new Set(
          principal.grants
            .filter((grant) => grant.actions.includes(action))
            .map((grant) => grant.projectId),
        ),
      ]
    : [];
}
export function isAction(value: string): value is Action {
  return actions.some((action) => action === value);
}

// The key of the text of an action: `ticket.read_files` is `actionTicketReadFiles`.
export const actionKey = (value: Action) =>
  `action${value.replace(/(^|[._])(\w)/g, (_, __, letter: string) => letter.toUpperCase())}`;
