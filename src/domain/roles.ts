import { agentOutboundMailActions } from "./outbound-mail";
import { actions, type Action } from "./permissions";
// Presets that keep the settings UI simple. The API still takes explicit
// actions; the server limits every grant to what the caller holds.
const read: Action[] = ["project.read", "ticket.read"];
const respond: Action[] = [
  ...read,
  "ticket.reply",
  "ticket.note",
  "ticket.resolve",
  "ticket.assign",
  "ticket.junk",
];
export const operatorRoles = {
  none: [],
  read,
  respond,
  // Erasure and export are granted explicitly; first-email access is an opt-in for tokens.
  manage: actions.filter(
    (action) => action !== "data.erase" && action !== "data.export" && action !== "ticket.outbound",
  ),
} as const satisfies Record<string, readonly Action[]>;
export type OperatorRole = keyof typeof operatorRoles;
export const tokenRoles = {
  read,
  // Reading files is a right of its own: a file is written by the sender and may try to
  // instruct a model, so a token gets it only when someone chooses it.
  readFiles: [...read, "ticket.read_files"],
  notes: [...read, "ticket.note"],
  respond: [...read, "ticket.reply", "ticket.note"],
  outbound: agentOutboundMailActions,
} as const satisfies Record<string, readonly Action[]>;
export type TokenRole = keyof typeof tokenRoles;
// The preset whose actions equal the given set, or "custom".
export function roleOf<T extends string>(
  roles: Record<T, readonly Action[]>,
  granted: readonly Action[],
): T | "custom" {
  const wanted = [...new Set(granted)].sort().join(",");
  for (const [name, preset] of Object.entries(roles) as [T, readonly Action[]][])
    if ([...preset].sort().join(",") === wanted) return name;
  return "custom";
}
// A preset limited to what the caller may hand on.
export function within(preset: readonly Action[], held: readonly Action[]): Action[] {
  return preset.filter((action) => held.includes(action));
}
