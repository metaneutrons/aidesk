"use client";
import { useTranslations } from "next-intl";
import type { Action } from "../domain/permissions";
import { ActionChecks } from "./groups";
import { Actions, Group, Row } from "./form";
import { Invite } from "./invite";
import { operatorRoles, roleOf, within, type OperatorRole } from "../domain/roles";
import { useState } from "react";
import { PushDeviceInventory } from "./push-device-inventory";
export interface Person {
  id: string;
  name: string;
  email: string;
  color?: string | null | undefined;
  active: boolean;
  owner: boolean;
  signIn: ("sso" | "password")[];
  grants: { projectId: string; actions: Action[] }[];
  groups: { id: string; projectId: string; name: string }[];
  effective: { projectId: string; actions: Action[] }[];
}
const roleLabels: Record<OperatorRole | "custom", string> = {
  none: "roleNone",
  read: "roleRead",
  respond: "roleRespond",
  manage: "roleManage",
  custom: "roleCustom",
};
// The operators of the installation with their role in each project that the viewer manages, the invitation of a
// person and, for the owner, the addition of an operator by hand.
export function People({
  people,
  loadFailed,
  managed,
  owner,
  viewerId,
  projects,
  locale,
  projectName,
  held,
  send,
  act,
  load,
  onAssignmentColorsChanged,
}: {
  people: Person[] | null;
  loadFailed: boolean;
  managed: { projectId: string; actions: Action[] }[];
  owner: boolean;
  viewerId: string;
  projects: { id: string; name: string }[];
  locale: string;
  projectName: (projectId: string) => string;
  held: (projectId: string) => Action[];
  send: (path: string, body?: object) => Promise<Response>;
  act: (request: Promise<Response>, after: () => Promise<void>) => Promise<void>;
  load: () => Promise<void>;
  onAssignmentColorsChanged: () => void;
}) {
  const t = useTranslations();
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [createError, setCreateError] = useState(false);
  const [openInventories, setOpenInventories] = useState<Set<string>>(() => new Set());
  const [colorDrafts, setColorDrafts] = useState<Record<string, string | null>>({});
  const [savingColor, setSavingColor] = useState<string | null>(null);
  const [colorSaveError, setColorSaveError] = useState<string | null>(null);
  const draftColor = (person: Person): string | null =>
    Object.hasOwn(colorDrafts, person.id)
      ? (colorDrafts[person.id] ?? null)
      : (person.color ?? null);
  const saveColor = async (person: Person) => {
    const color = draftColor(person);
    setSavingColor(person.id);
    setColorSaveError(null);
    const response = await send(`/operators/${person.id}/color`, { color }).catch(() => null);
    if (!response?.ok) {
      setColorSaveError(person.id);
      setSavingColor(null);
      return;
    }
    setColorDrafts((current) =>
      Object.fromEntries(Object.entries(current).filter(([id]) => id !== person.id)),
    );
    await load();
    onAssignmentColorsChanged();
    setSavingColor(null);
  };
  const saveGrant = (person: Person, projectId: string, next: Action[]) => {
    const current = person.grants.find((entry) => entry.projectId === projectId)?.actions ?? [];
    const scope = held(projectId);
    const desired = [
      ...current.filter((entry) => !scope.includes(entry)),
      ...next.filter((entry) => scope.includes(entry)),
    ];
    const add = desired.filter((entry) => !current.includes(entry));
    const remove = current.filter((entry) => !desired.includes(entry));
    void act(
      send(`/operators/${person.id}/grants`, {
        projectId,
        expectedActions: current,
        add,
        remove,
      }),
      load,
    );
  };
  return (
    <>
      {people === null ? (
        loadFailed ? null : (
          <p className="muted">{t("loading")}</p>
        )
      ) : (
        <div>
          <div className="table-scroll" role="region" aria-label={t("operatorsTitle")} tabIndex={0}>
            <table className="settings-table">
              <thead>
                <tr>
                  <th scope="col">{t("name")}</th>
                  {owner && <th scope="col">{t("operatorColor")}</th>}
                  <th scope="col">{t("status")}</th>
                  {managed.map((grant) => (
                    <th scope="col" key={grant.projectId}>
                      {projectName(grant.projectId)}
                    </th>
                  ))}
                  {owner && (
                    <th scope="col">
                      <span className="visually-hidden">{t("operatorActions")}</span>
                    </th>
                  )}
                </tr>
              </thead>
              <tbody>
                {people.map((person) => (
                  <tr key={person.id}>
                    <td>
                      <strong>{person.name}</strong>
                      <small>{person.email}</small>
                    </td>
                    {owner && (
                      <td>
                        <div className="operator-color-control">
                          <label className="operator-color-picker">
                            <span className="visually-hidden">
                              {t("operatorColorFor", { name: person.name })}
                            </span>
                            <input
                              type="color"
                              aria-label={t("operatorColorFor", { name: person.name })}
                              value={draftColor(person) ?? "#64748b"}
                              disabled={savingColor !== null}
                              onChange={(event) => {
                                setColorDrafts((current) => ({
                                  ...current,
                                  [person.id]: event.target.value.toUpperCase(),
                                }));
                              }}
                            />
                          </label>
                          <button
                            type="button"
                            className="text-button operator-color-reset"
                            aria-label={`${t("operatorColorReset")}: ${person.name}`}
                            disabled={!draftColor(person) || savingColor !== null}
                            onClick={() => {
                              setColorDrafts((current) => ({ ...current, [person.id]: null }));
                            }}
                          >
                            {t("operatorColorReset")}
                          </button>
                          <button
                            type="button"
                            className="secondary operator-color-save"
                            disabled={
                              savingColor !== null ||
                              (draftColor(person)?.toLowerCase() ?? null) ===
                                (person.color?.toLowerCase() ?? null)
                            }
                            onClick={() => {
                              void saveColor(person);
                            }}
                          >
                            {savingColor === person.id
                              ? t("operatorColorSaving")
                              : t("operatorColorSave")}
                          </button>
                        </div>
                        {colorSaveError === person.id && (
                          <small className="error" role="alert">
                            {t("operatorColorSaveError")}
                          </small>
                        )}
                      </td>
                    )}
                    <td>
                      {t(person.active ? "statusActive" : "statusDisabled")}
                      {person.owner && ` · ${t("ownerBadge")}`}
                      {person.signIn.length > 0 &&
                        ` · ${person.signIn.map((kind) => t(kind === "sso" ? "signInSsoBadge" : "signInPasswordBadge")).join(", ")}`}
                    </td>
                    {managed.map((grant) => {
                      const current =
                        person.grants.find((entry) => entry.projectId === grant.projectId)
                          ?.actions ?? [];
                      const role = roleOf(operatorRoles, current);
                      return (
                        <td key={grant.projectId}>
                          <select
                            aria-label={`${t("role")}: ${person.name}, ${projectName(grant.projectId)}`}
                            value={role}
                            onChange={(event) => {
                              const next = event.target.value as OperatorRole;
                              saveGrant(person, grant.projectId, [
                                ...current.filter(
                                  (entry) => !held(grant.projectId).includes(entry),
                                ),
                                ...within(operatorRoles[next], held(grant.projectId)),
                              ]);
                            }}
                          >
                            {role === "custom" && <option value="custom">{t("roleCustom")}</option>}
                            {(Object.keys(operatorRoles) as OperatorRole[]).map((option) => (
                              <option key={option} value={option}>
                                {t(roleLabels[option])}
                              </option>
                            ))}
                          </select>
                          <details className="rights">
                            <summary>
                              <span className="visually-hidden">
                                {t("rightsOf", {
                                  name: person.name,
                                  project: projectName(grant.projectId),
                                })}
                                {": "}
                              </span>
                              {t("rightsSummary")}
                            </summary>
                            <ActionChecks
                              legend={t("rightsOf", {
                                name: person.name,
                                project: projectName(grant.projectId),
                              })}
                              held={held(grant.projectId)}
                              value={current}
                              onChange={(next) => {
                                saveGrant(person, grant.projectId, next);
                              }}
                            />
                            {person.groups.some((entry) => entry.projectId === grant.projectId) && (
                              <small className="muted">
                                {t("rightsViaGroups", {
                                  groups: person.groups
                                    .filter((entry) => entry.projectId === grant.projectId)
                                    .map((entry) => entry.name)
                                    .join(", "),
                                })}
                              </small>
                            )}
                          </details>
                        </td>
                      );
                    })}
                    {owner && (
                      <td>
                        <details
                          className="push-inventory-disclosure"
                          onToggle={(event) => {
                            const open = event.currentTarget.open;
                            setOpenInventories((current) => {
                              const next = new Set(current);
                              if (open) next.add(person.id);
                              else next.delete(person.id);
                              return next;
                            });
                          }}
                        >
                          <summary>{t("pushInventory")}</summary>
                          {openInventories.has(person.id) && (
                            <PushDeviceInventory operatorId={person.id} />
                          )}
                        </details>
                        {!person.owner && person.id !== viewerId && (
                          <button
                            type="button"
                            className="secondary"
                            aria-label={`${t(person.active ? "disable" : "enable")}: ${person.name}`}
                            onClick={() => {
                              void act(
                                send(`/operators/${person.id}/active`, { active: !person.active }),
                                load,
                              );
                            }}
                          >
                            {t(person.active ? "disable" : "enable")}
                          </button>
                        )}
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
      <Invite
        projects={projects.filter((project) => held(project.id).includes("project.manage"))}
        held={held}
        locale={locale}
        onInvited={() => {
          void load();
        }}
      />
      {owner && (
        <form
          className="stack"
          onSubmit={(event) => {
            event.preventDefault();
            setCreateError(false);
            void send("/operators", { name, email })
              .catch(() => null)
              .then(async (response) => {
                if (!response?.ok) {
                  setCreateError(true);
                  return;
                }
                setName("");
                setEmail("");
                await load();
              });
          }}
        >
          <h3>{t("operatorAdd")}</h3>
          {createError && (
            <p className="error" role="alert">
              {t("operatorCreateError")}
            </p>
          )}
          <Group note={t("operatorAddHint")}>
            <Row label={t("name")}>
              {(props) => (
                <input
                  {...props}
                  value={name}
                  onChange={(event) => {
                    setName(event.target.value);
                  }}
                  required
                />
              )}
            </Row>
            <Row label={t("email")}>
              {(props) => (
                <input
                  {...props}
                  type="email"
                  value={email}
                  onChange={(event) => {
                    setEmail(event.target.value);
                  }}
                  required
                />
              )}
            </Row>
          </Group>
          <Actions>
            <button className="primary" type="submit">
              {t("operatorAdd")}
            </button>
          </Actions>
        </form>
      )}
    </>
  );
}
