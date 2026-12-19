import { and, eq, sql } from "drizzle-orm";
import type { Tx } from "./changes";
import { connections, projects } from "./db/schema";
import { demoPairing } from "./env";

// A demo connection has a sender identity, but no host, provider or delivery credentials.
export async function provisionDemoMailbox(tx: Tx, projectId: string) {
  const demo = demoPairing();
  if (!demo) throw new Error("An isolated demo is required");
  const [project] = await tx
    .select()
    .from(projects)
    .where(eq(projects.id, projectId))
    .for("update");
  if (project?.settings.demonstration !== true || project.settings.outboundConnectionId)
    throw new Error("Expected an unconfigured demonstration project");
  const [mailbox] = await tx
    .insert(connections)
    .values({
      projectId,
      name: "Demo · Local only",
      kind: "demo",
      direction: "outbound",
      status: "ready",
      config: { from: demo.email },
    })
    .returning({ id: connections.id });
  if (!mailbox) throw new Error("Failed to provision demo mailbox");
  await tx
    .update(projects)
    .set({
      settings: { ...project.settings, outboundConnectionId: mailbox.id },
    })
    .where(eq(projects.id, projectId));
}

export const hasDemoMailbox = and(
  sql`${projects.settings}->'demonstration' = 'true'::jsonb`,
  eq(connections.projectId, projects.id),
  eq(connections.direction, "outbound"),
  eq(connections.kind, "demo"),
  sql`${connections.id}::text = ${projects.settings}->>'outboundConnectionId'`,
);
