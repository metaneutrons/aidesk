import type { Route } from "./route-types";
export type { Access, BinaryRoute, JsonRoute, McpOffer, Route, RouteContext } from "./route-types";
import { AgentsRoutes } from "./route-lists/agents";
import { ApiTokenRoutes } from "./route-lists/api-tokens";
import { ClientCapabilityRoutes } from "./route-lists/client-capabilities";
import { AuditRoutes } from "./route-lists/audit";
import { ConfigurationRoutes } from "./route-lists/configuration";
import { ConnectionsRoutes } from "./route-lists/connections";
import { DevicePairingRoutes } from "./route-lists/device-pairing";
import { EmailDesignsRoutes } from "./route-lists/email-designs";
import { IntakeRoutes } from "./route-lists/intake";
import { IssuesRoutes } from "./route-lists/issues";
import { KnowledgeRoutes } from "./route-lists/knowledge";
import { MessageErasureRoutes } from "./route-lists/message-erasure";
import { OperatorDraftRoutes } from "./route-lists/operator-drafts";
import { OperatorPushRoutes } from "./route-lists/operator-push";
import { OperatorQueueRoutes } from "./route-lists/operator-queue";
import { OperatorsRoutes } from "./route-lists/operators";
import { OutboundMailRoutes } from "./route-lists/outbound-mail";
import { PortalRoutes } from "./route-lists/portal";
import { PrivacyRoutes } from "./route-lists/privacy";
import { ProjectsRoutes } from "./route-lists/projects";
import { TrashRoutes } from "./route-lists/trash";
import { TicketsRoutes } from "./route-lists/tickets";
import { TranslationsRoutes } from "./route-lists/translations";
import { WebhooksRoutes } from "./route-lists/webhooks";
import { WorkspaceRoutes } from "./route-lists/workspace";
import { WorkHealthRoutes } from "./route-lists/work-health";

// Feature-owned route lists are assembled here once. Router, OpenAPI and MCP
// all consume this registry, so they share the same constraints and handlers.
export const routes: Route[] = [
  ...AgentsRoutes,
  ...ApiTokenRoutes,
  ...AuditRoutes,
  ...ClientCapabilityRoutes,
  ...ConfigurationRoutes,
  ...ConnectionsRoutes,
  ...DevicePairingRoutes.map((route) =>
    route.id === "device_pairing.create" || route.id === "device_pairing.redeem"
      ? { ...route, operatorWorkspace: true as const }
      : route,
  ),
  ...EmailDesignsRoutes,
  ...IntakeRoutes,
  ...IssuesRoutes,
  ...KnowledgeRoutes,
  ...MessageErasureRoutes,
  ...OperatorDraftRoutes,
  ...OperatorPushRoutes.map((route) =>
    route.id === "operator.push_devices_register" ||
    route.id === "operator.push_config_get" ||
    route.id === "operator.push_config_set"
      ? { ...route, operatorWorkspace: true as const }
      : route,
  ),
  ...OperatorsRoutes,
  ...OutboundMailRoutes,
  ...PortalRoutes,
  ...PrivacyRoutes,
  ...ProjectsRoutes,
  ...OperatorQueueRoutes.map((route) => ({ ...route, operatorWorkspace: true as const })),
  ...TicketsRoutes,
  ...TrashRoutes,
  ...TranslationsRoutes,
  ...WebhooksRoutes,
  ...WorkspaceRoutes,
  ...WorkHealthRoutes,
];

export function assertUniqueRoutes(registry: readonly Route[] = routes) {
  const assertUnique = (label: string, values: string[]) => {
    const seen = new Set<string>();
    for (const value of values) {
      if (seen.has(value)) throw new Error("Duplicate " + label + ": " + value);
      seen.add(value);
    }
  };
  assertUnique(
    "operation ID",
    registry.map((route) => route.id),
  );
  assertUnique(
    "method and path",
    registry.map((route) => route.method + " " + route.path.replace(/\{\w+\}/g, "{}")),
  );
  assertUnique(
    "MCP tool name",
    registry.flatMap((route) =>
      "tool" in route.mcp ? [route.mcp.tool] : "legacy" in route.mcp ? [route.mcp.legacy] : [],
    ),
  );
}

assertUniqueRoutes();
