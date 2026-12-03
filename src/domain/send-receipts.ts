import type { Principal } from "./permissions";

export const replyDedupKey = (principal: Principal, key: string): string =>
  `reply:${principal.id}:${key}`;

export function outboundDedupKey(principal: Principal, projectId: string, key: string): string {
  const actor = principal.kind === "human" ? principal.id : `agent:${principal.id}`;
  return `outbound:${projectId}:${actor}:${key}`;
}
