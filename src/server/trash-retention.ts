import { eq, sql } from "drizzle-orm";
import { trashPolicy, trashRetentionDays } from "../domain/trash";
import type { db } from "./db";
import { projects, workspaceSettings } from "./db/schema";

type Database = ReturnType<typeof db>;

export const trashDayMilliseconds = 86_400_000;

export async function lockTrashPolicy(writer: Pick<Database, "execute">) {
  await writer.execute(sql`select pg_advisory_xact_lock(hashtext('aidesk-ticket-trash-policy'))`);
}

export async function installationTrashPolicy(reader: Pick<Database, "select">, key: string) {
  const [stored] = await reader
    .select({ value: workspaceSettings.value })
    .from(workspaceSettings)
    .where(eq(workspaceSettings.key, key));
  const parsed = trashPolicy.safeParse(stored?.value);
  return parsed.success ? parsed.data : { days: trashRetentionDays.default };
}

// Select the effective policy in SQL so the bounded worker scan can skip tickets that are not due.
export function projectTrashDays(inheritedDays: number) {
  const days = sql`(${projects.settings} #> '{trashPolicy,days}')::text`;
  return sql<number>`case when ${days} ~ '^[0-9]{1,4}$' then
    case when (${days})::integer between ${trashRetentionDays.min} and ${trashRetentionDays.max}
      then (${days})::integer else ${inheritedDays} end
    else ${inheritedDays} end`;
}
