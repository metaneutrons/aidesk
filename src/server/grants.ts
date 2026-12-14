import { and, eq, inArray } from "drizzle-orm";
import type { Action, Grant } from "../domain/permissions";
import { db } from "./db";
import { memberships, operatorGroupMembers, operatorGroups, user } from "./db/schema";
type Tx = Parameters<Parameters<ReturnType<typeof db>["transaction"]>[0]>[0];
// What an operator holds in a project: the actions of their own membership and those of every group of that project
// that they belong to. Every place that asks what a person may do reads it here and not from the memberships alone.
const merge = (rows: { projectId: string; actions: readonly Action[] }[]): Grant[] => {
  const byProject = new Map<string, Set<Action>>();
  for (const row of rows) {
    const set = byProject.get(row.projectId) ?? new Set<Action>();
    for (const action of row.actions) set.add(action);
    byProject.set(row.projectId, set);
  }
  return [...byProject].map(([projectId, set]) => ({ projectId, actions: [...set] }));
};
export async function grantsOf(userId: string): Promise<Grant[]> {
  const [own, viaGroups] = await Promise.all([
    db()
      .select({ projectId: memberships.projectId, actions: memberships.actions })
      .from(memberships)
      .where(eq(memberships.userId, userId)),
    db()
      .select({ projectId: operatorGroups.projectId, actions: operatorGroups.actions })
      .from(operatorGroupMembers)
      .innerJoin(operatorGroups, eq(operatorGroups.id, operatorGroupMembers.groupId))
      .where(eq(operatorGroupMembers.userId, userId)),
  ]);
  return merge([...own, ...viaGroups]);
}
// The actions of a person in one project, or null when they hold none (no membership and no group).
export async function actionsOf(userId: string, projectId: string): Promise<Action[] | null> {
  const found = (await grantsOf(userId)).find((grant) => grant.projectId === projectId);
  return found ? [...found.actions] : null;
}
// The active people who hold an action in a project, by their own membership or by a group. Inside a transaction the
// reader is that transaction.
export async function peopleWith(
  projectId: string,
  action: Action,
  reader: Pick<Tx, "select"> = db(),
) {
  return ((await projectPeople([projectId], action, reader)).get(projectId) ?? []).map(
    ({ id, name }) => ({ id, name }),
  );
}
export async function projectPeople(
  projectIds: string[],
  action: Action,
  reader: Pick<Tx, "select"> = db(),
) {
  const result = new Map<string, { id: string; name: string; color: string | null }[]>();
  if (!projectIds.length) return result;
  const [own, viaGroups] = await Promise.all([
    reader
      .select({
        id: user.id,
        name: user.name,
        color: user.assignmentColor,
        projectId: memberships.projectId,
        actions: memberships.actions,
      })
      .from(memberships)
      .innerJoin(user, eq(user.id, memberships.userId))
      .where(and(inArray(memberships.projectId, projectIds), eq(user.active, true))),
    reader
      .select({
        id: user.id,
        name: user.name,
        color: user.assignmentColor,
        projectId: operatorGroups.projectId,
        actions: operatorGroups.actions,
      })
      .from(operatorGroupMembers)
      .innerJoin(operatorGroups, eq(operatorGroups.id, operatorGroupMembers.groupId))
      .innerJoin(user, eq(user.id, operatorGroupMembers.userId))
      .where(and(inArray(operatorGroups.projectId, projectIds), eq(user.active, true))),
  ]);

  const seen = new Set<string>();
  for (const { projectId, id, name, color, actions } of [...own, ...viaGroups]) {
    const key = projectId + ":" + id;
    if (!actions.includes(action) || seen.has(key)) continue;
    seen.add(key);
    const people = result.get(projectId) ?? [];
    people.push({ id, name, color });
    result.set(projectId, people);
  }
  for (const people of result.values()) people.sort((a, b) => a.name.localeCompare(b.name));
  return result;
}
export const groupIdsOf = (userId: string, projectIds: string[]) =>
  projectIds.length === 0
    ? Promise.resolve([] as { groupId: string; projectId: string }[])
    : db()
        .select({ groupId: operatorGroupMembers.groupId, projectId: operatorGroups.projectId })
        .from(operatorGroupMembers)
        .innerJoin(operatorGroups, eq(operatorGroups.id, operatorGroupMembers.groupId))
        .where(
          and(
            eq(operatorGroupMembers.userId, userId),
            inArray(operatorGroups.projectId, projectIds),
          ),
        );
