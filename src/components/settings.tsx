"use client";
import { settingsFromPath, settingsPath } from "../domain/navigation";
import { OperatorDevicePairing } from "./operator-device-pairing";
import { OperatorBrowserPush } from "./operator-browser-push";
import { OperatorProjectSettings } from "./operator-project-settings";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import {
  Archive,
  Bell,
  Bot,
  ChartColumn,
  Database,
  Globe,
  KeyRound,
  KeySquare,
  Smartphone,
  Lock,
  LogIn,
  MailPlus,
  MessageSquareText,
  PanelsTopLeft,
  Palette,
  Plug,
  RefreshCw,
  ScrollText,
  Settings2,
  SlidersHorizontal,
  Sparkles,
  Type,
  User,
  Users,
  UsersRound,
  Webhook,
} from "lucide-react";
import { z } from "zod";
import { NewProject } from "./new-project";
import { OwnerPasskeys } from "./owner-passkeys";
import { UpdatesPanel } from "./updates";
import { actions as allActions, type Action, type Grant } from "../domain/permissions";
import { operatorColor } from "../domain/operator-color";
import { ProjectAgentControls, WorkspaceControls } from "./agent-controls";
import { Configuration } from "./configuration";
import { Connections } from "./connections";
import { AiProfiles } from "./ai-profiles";
import { AuditLog } from "./audit-log";
import { Limits } from "./limits";
import { ProjectLifecycle } from "./project-lifecycle";
import { PortalDomains } from "./portal-domains";
import { SsoProviders } from "./sso-providers";
import { GroupsPanel } from "./groups";
import { CannedReplies } from "./canned-replies";
import { KeyRotation } from "./key-rotation";
import { ApiTokens } from "./api-tokens";
import { EraseRequester } from "./erase-requester";
import { TrashPolicy } from "./trash-policy";
import { Processing } from "./processing";
import { RequesterExport } from "./requester-export";
import { RoutingRules } from "./routing-rules";
import { SenderRules } from "./sender-rules";
import { TagAdmin } from "./tag-admin";
import { PortalBranding } from "./portal-branding";
import { Profile } from "./profile";
import { NotificationPreferences } from "./notification-preferences";
import { SignIn } from "./sign-in";
import { UsagePanel } from "./usage";
import { Webhooks } from "./webhooks";
import { Designs } from "./designs";
import { Texts } from "./texts";
import { People, type Person } from "./settings-people";
import {
  publishSettingsLocation,
  requestSettingsLeave,
  SettingsShell,
  type Topic,
  type TopicGroup,
} from "./settings-shell";
import { Tokens } from "./settings-tokens";
import { WorkspacePushSetup } from "./workspace-push-setup";
const action = z.enum(allActions);
const personSchema = z.object({
  id: z.string(),
  name: z.string(),
  email: z.string(),
  color: operatorColor.nullable().optional(),
  active: z.boolean(),
  owner: z.boolean(),
  signIn: z.array(z.enum(["sso", "password"])),
  grants: z.array(z.object({ projectId: z.string(), actions: z.array(action) })),
  groups: z.array(z.object({ id: z.string(), projectId: z.string(), name: z.string() })),
  effective: z.array(z.object({ projectId: z.string(), actions: z.array(action) })),
});
interface Project {
  id: string;
  name: string;
  categories?: string[];
}
async function send(path: string, body: object = {}): Promise<Response> {
  return fetch(`/api/v1${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}
// A topic of the project group is shown when the viewer holds one of these actions in the chosen project.
const projectTopics = [
  ["general", Settings2, ["config.read"]],
  ["connections", Plug, ["integration.manage"]],
  ["intake", MailPlus, ["intake.manage"]],
  ["design", Palette, ["project.manage"]],
  ["texts", Type, ["config.read"]],
  ["ai", Sparkles, ["config.read"]],
  ["agents", Bot, ["ticket.assign", "agent.manage"]],
  ["portal", PanelsTopLeft, ["config.read", "project.manage"]],
  ["replies", MessageSquareText, ["config.read", "project.manage"]],
  ["groups", UsersRound, ["project.manage"]],
  ["webhooks", Webhook, ["integration.manage"]],
  ["data", Database, ["config.read", "data.export", "data.erase"]],
  ["usage", ChartColumn, ["config.read"]],
  ["audit", ScrollText, ["audit.read"]],
] as const satisfies readonly (readonly [string, Topic["icon"], readonly Action[]])[];
const projectTopicIds = new Set<string>(projectTopics.map(([id]) => id));
const label = (id: string) =>
  `topic${id.replace(/(^|-)(\w)/g, (_, __, letter: string) => letter.toUpperCase())}`;
// The topics of the account (the profile, the notifications and the sign-in of the person) are behind the entry of the
// person at the bottom of the menu; the others are the settings of the workspace and of the projects. `account` is the
// address of the list of the account topics, as an empty value is the list of the other settings.
export type SettingsArea = "account" | "workspace";
const accountTopicIds = new Set([
  "profile",
  "notifications",
  "security",
  "devices",
  "api-tokens",
  "account",
]);
export const areaOf = (topic: string | null): SettingsArea =>
  topic !== null && accountTopicIds.has(topic) ? "account" : "workspace";
// The address of a topic: a path of its own (see settingsPath), served by the page of the desk.
function address(topic: string | null, project: string | null, area: SettingsArea): string {
  return settingsPath(
    topic ?? (area === "account" ? "account" : ""),
    topic && project && projectTopicIds.has(topic) ? project : null,
  );
}
// Let Next synchronize its route when settings changes the address. Reusing its
// private history state makes refresh restore the route from before the change.
// The topic and the project that the address names; the list of an area is no topic.
export function fromLocation(): { topic: string | null; project: string | null } {
  const place = settingsFromPath(window.location.pathname);
  const topic = place?.named ?? null;
  return {
    topic: topic === "" || topic === "account" ? null : topic,
    project: place?.project ?? null,
  };
}
export function Settings({
  area,
  viewerId,
  owner,
  projects,
  settingsProjects,
  viewerGrants,
  locale,
  initialTopic,
  initialProject,
  workspaceEnabled,
  onAssignmentColorsChanged,
}: {
  // The account of the person, or the settings of the workspace and the projects.
  area: SettingsArea;
  viewerId: string;
  owner: boolean;
  projects: Project[];
  settingsProjects: { id: string; name: string }[];
  viewerGrants: readonly Grant[];
  locale: string;
  // The topic and the project that the address named, when the settings were opened by an address.
  initialTopic: string | null;
  initialProject: string | null;
  workspaceEnabled: boolean;
  onAssignmentColorsChanged: () => void;
}) {
  const t = useTranslations();
  const [people, setPeople] = useState<Person[] | null>(null);
  const [directoryFailure, setDirectoryFailure] = useState(false);
  const [failure, setFailure] = useState<"error" | "conflict" | null>(null);
  // Raised when a connection changed, so other sections that list them reload.
  const [connectionsStamp, setConnectionsStamp] = useState(0);
  // The list of the account is `account` in the address and no topic.
  const [topic, setTopic] = useState<string | null>(
    initialTopic === "account" ? null : initialTopic,
  );
  const [chosenProject, setChosenProject] = useState<string | null>(initialProject);
  const locationRef = useRef<string | null>(null);
  const loadInFlight = useRef<Promise<void> | null>(null);
  const load = useCallback(async () => {
    if (loadInFlight.current) return loadInFlight.current;
    setDirectoryFailure(false);
    const request = (async () => {
      const response = await fetch("/api/v1/operators").catch(() => null);
      const body: unknown = response?.ok ? await response.json().catch(() => null) : null;
      const parsed = z.array(personSchema).safeParse(body);
      if (parsed.success) setPeople(parsed.data);
      else setDirectoryFailure(true);
    })();
    loadInFlight.current = request;
    try {
      await request;
    } finally {
      if (loadInFlight.current === request) loadInFlight.current = null;
    }
  }, []);
  const held = (projectId: string): Action[] => [
    ...(viewerGrants.find((grant) => grant.projectId === projectId)?.actions ?? []),
  ];
  async function act(request: Promise<Response>, after: () => Promise<void>) {
    const response = await request.catch(() => null);
    await after();
    setFailure(response?.status === 409 ? "conflict" : response?.ok ? null : "error");
  }
  const directoryLoadNotice = () => (
    <p className="error" role="alert">
      {t("settingsLoadFailed")}{" "}
      <button type="button" className="secondary" onClick={() => void load()}>
        {t("retryLoad")}
      </button>
    </p>
  );
  const projectName = (projectId: string) =>
    settingsProjects.find((project) => project.id === projectId)?.name ??
    projects.find((project) => project.id === projectId)?.name ??
    projectId;
  const availableProjects: Project[] = settingsProjects.map((project) => ({
    ...projects.find((entry) => entry.id === project.id),
    ...project,
  }));
  const manageable = availableProjects.filter((project) =>
    held(project.id).includes("project.manage"),
  );
  const topicsOf = (projectId: string) =>
    projectTopics.filter(([, , needs]) => needs.some((entry) => held(projectId).includes(entry)));
  const projectChoices = availableProjects.filter((project) => topicsOf(project.id).length > 0);
  const explicitProjectTopic = topic !== null && projectTopicIds.has(topic);
  const invalidProjectRequest =
    area === "workspace" &&
    explicitProjectTopic &&
    chosenProject !== null &&
    !projectChoices.some((project) => project.id === chosenProject);
  const selected =
    chosenProject === null
      ? (projectChoices[0]?.id ?? null)
      : (projectChoices.find((project) => project.id === chosenProject)?.id ?? null);
  const unavailableProjectTopic =
    area === "workspace" &&
    explicitProjectTopic &&
    selected !== null &&
    !topicsOf(selected).some(([id]) => id === topic);
  const blockedProjectLink = invalidProjectRequest || unavailableProjectTopic;
  const managed = availableProjects
    .filter((project) => held(project.id).includes("project.manage"))
    .map((project) => ({ projectId: project.id, actions: held(project.id) }));
  const topic$ = (id: string, icon: Topic["icon"]): Topic => ({ id, label: t(label(id)), icon });
  const groups: TopicGroup[] =
    area === "account"
      ? [
          {
            id: "account",
            label: t("settingsGroupAccount"),
            topics: [
              topic$("profile", User),
              { id: "notifications", label: t("notifications"), icon: Bell },
              topic$("security", KeyRound),
              topic$("devices", Smartphone),
              topic$("api-tokens", KeySquare),
            ],
          },
        ]
      : [];
  if (area === "workspace")
    groups.push({
      id: "workspace",
      label: t("settingsGroupWorkspace"),
      topics: [
        ...(owner || manageable.length > 0 ? [topic$("people", Users)] : []),
        ...(owner
          ? [
              topic$("workspace", SlidersHorizontal),
              topic$("sso", LogIn),
              topic$("domains", Globe),
              topic$("keys", Lock),
              topic$("updates", RefreshCw),
              topic$("workspace-audit", ScrollText),
            ]
          : []),
        // The owner makes the projects, also when there is none yet.
        ...(owner || manageable.length > 0 ? [topic$("projects", Archive)] : []),
      ],
    });
  if (area === "workspace" && (selected || blockedProjectLink))
    groups.push({
      id: "project",
      label: t("settingsGroupProject"),
      lead: blockedProjectLink ? (
        <p className="settings-project-name">{t("settingsProjectChoose")}</p>
      ) : projectChoices.length > 1 ? (
        <select
          className="settings-project"
          aria-label={t("project")}
          value={selected ?? ""}
          onChange={(event) => {
            const next = event.target.value;
            const staysOnDesign =
              topic === "design" && topicsOf(next).some(([id]) => id === "design");
            if (
              !staysOnDesign &&
              !requestSettingsLeave({ ...(topic !== null ? { from: topic } : {}), to: next })
            )
              return;
            go(topicsOf(next).some(([id]) => id === topic) ? topic : null, next);
          }}
        >
          {projectChoices.map((project) => (
            <option key={project.id} value={project.id}>
              {project.name}
            </option>
          ))}
        </select>
      ) : selected ? (
        <p className="settings-project-name">{projectName(selected)}</p>
      ) : null,
      topics: selected
        ? topicsOf(selected).map(([id, icon]) => topic$(id, icon))
        : invalidProjectRequest && topic
          ? [topic$(topic, projectTopics.find(([id]) => id === topic)?.[1] ?? Settings2)]
          : [],
    });
  const available = groups.flatMap((group) => group.topics);
  // A project topic from an address stays selected when its project is invalid;
  // the detail view then offers a picker and blocks project actions.
  const firstAvailable = available.at(0)?.id ?? "";
  const active =
    available.find((entry) => entry.id === topic)?.id ??
    (blockedProjectLink ? topic : firstAvailable);
  function go(next: string | null, nextProject: string | null = selected) {
    if (next !== topic || nextProject !== selected) setFailure(null);
    setTopic(next);
    setChosenProject(nextProject);
    const nextAddress = address(next, nextProject, area);
    window.history.pushState(null, "", nextAddress);
    locationRef.current = nextAddress;
    publishSettingsLocation(nextAddress);
  }
  useEffect(() => {
    if (area === "workspace" && !blockedProjectLink && (active === "people" || active === "groups"))
      void load();
  }, [active, area, blockedProjectLink, load]);
  // The browser's back and forward buttons move between the topics that were opened; the desk puts the part of the
  // settings into the address when they are opened and takes it off when another view is.
  useEffect(() => {
    locationRef.current = `${window.location.pathname}${window.location.search}`;
    const follow = () => {
      if (settingsFromPath(window.location.pathname) === null) return;
      const place = fromLocation();
      // An address of the other area is followed by the desk, which shows that area.
      if (areaOf(place.topic) !== area) return;
      if (place.topic !== topic || place.project !== chosenProject) {
        if (
          !requestSettingsLeave({
            ...(topic !== null ? { from: topic } : {}),
            ...(place.topic !== null ? { to: place.topic } : {}),
          })
        ) {
          if (locationRef.current) window.history.pushState(null, "", locationRef.current);
          return;
        }
        setFailure(null);
      }
      setTopic(place.topic);
      setChosenProject(place.project);
      locationRef.current = `${window.location.pathname}${window.location.search}`;
    };
    window.addEventListener("popstate", follow);
    return () => {
      window.removeEventListener("popstate", follow);
    };
  }, [area, chosenProject, topic]);
  const render = (): ReactNode => {
    const p = selected;
    const name = p ? projectName(p) : "";
    const a = p ? held(p) : [];
    switch (active) {
      case "profile":
        return <Profile />;
      case "notifications":
        return (
          <>
            <NotificationPreferences />
            <OperatorBrowserPush
              accountId={viewerId}
              labels={{
                title: t("operatorPushTitle"),
                hint: t("operatorPushHint"),
                enable: t("operatorPushEnable"),
                disable: t("operatorPushDisable"),
                loading: t("operatorPushLoading"),
                enabled: t("operatorPushEnabled"),
                disabled: t("operatorPushDisabled"),
                unsupported: t("operatorPushUnsupported"),
                denied: t("operatorPushDenied"),
                unavailable: t("operatorPushUnavailable"),
                error: t("operatorPushError"),
              }}
            />
          </>
        );
      case "devices":
        return <OperatorDevicePairing />;
      case "api-tokens":
        return <ApiTokens scope="own" />;
      case "security":
        return (
          <>
            <SignIn locale={locale} />
            {owner && <OwnerPasskeys locale={locale} />}
          </>
        );
      case "people":
        return (
          <>
            {directoryFailure && directoryLoadNotice()}
            <People
              people={people}
              loadFailed={directoryFailure}
              managed={managed}
              owner={owner}
              viewerId={viewerId}
              projects={availableProjects}
              locale={locale}
              projectName={projectName}
              held={held}
              send={send}
              act={act}
              load={load}
              onAssignmentColorsChanged={onAssignmentColorsChanged}
            />
          </>
        );
      case "workspace":
        return (
          <>
            <WorkspaceControls />
            {owner && <WorkspacePushSetup />}
            <Limits />
          </>
        );
      case "sso":
        return <SsoProviders />;
      case "domains":
        return <PortalDomains projectId={null} name="" />;
      case "keys":
        return (
          <>
            <KeyRotation />
            <ApiTokens scope="all" />
          </>
        );
      case "updates":
        return <UpdatesPanel locale={locale} />;
      case "workspace-audit":
        return <AuditLog projectId={null} name="" locale={locale} />;
      case "projects":
        return (
          <>
            {owner && <NewProject locale={locale} />}
            <ProjectLifecycle manageable={manageable} locale={locale} owner={owner} />
          </>
        );
    }
    if (!p) return null;
    switch (active) {
      case "general":
        return (
          <>
            <nav className="settings-shortcuts" aria-label={t("settingsShortcuts")}>
              {topicsOf(p).some(([id]) => id === "connections") && (
                <a
                  href={address("connections", p, area)}
                  onClick={(event) => {
                    event.preventDefault();
                    if (requestSettingsLeave({ from: active, to: "connections" }))
                      go("connections", p);
                  }}
                >
                  {t("settingsShortcutMail")}
                </a>
              )}
              {topicsOf(p).some(([id]) => id === "ai") && (
                <a
                  href={address("ai", p, area)}
                  onClick={(event) => {
                    event.preventDefault();
                    if (requestSettingsLeave({ from: active, to: "ai" })) go("ai", p);
                  }}
                >
                  {t("settingsShortcutAi")}
                </a>
              )}
              {topicsOf(p).some(([id]) => id === "data") && (
                <a
                  href={address("data", p, area)}
                  onClick={(event) => {
                    event.preventDefault();
                    if (requestSettingsLeave({ from: active, to: "data" })) go("data", p);
                  }}
                >
                  {t("settingsShortcutData")}
                </a>
              )}
            </nav>
            <Configuration
              key={p}
              projectId={p}
              name={name}
              canWrite={a.includes("config.write")}
              canApprove={a.includes("config.approve")}
              connectionsStamp={connectionsStamp}
            />
            {workspaceEnabled && (
              <OperatorProjectSettings
                key={`operator-${p}`}
                projectId={p}
                canWrite={a.includes("config.write")}
                canApprove={a.includes("config.approve")}
              />
            )}
          </>
        );
      case "connections":
        return (
          <Connections
            key={p}
            projectId={p}
            name={name}
            onChanged={() => {
              setConnectionsStamp((stamp) => stamp + 1);
            }}
          />
        );
      case "intake":
        return (
          <>
            <SenderRules key={`senders-${p}`} projectId={p} name={name} />
            <RoutingRules
              key={`routing-${p}`}
              projectId={p}
              name={name}
              categories={projects.find((project) => project.id === p)?.categories ?? []}
            />
          </>
        );
      case "texts":
        return <Texts key={p} projectId={p} name={name} canWrite={a.includes("config.write")} />;
      case "ai":
        return (
          <AiProfiles
            key={p}
            projectId={p}
            name={name}
            canWrite={a.includes("config.write")}
            canApprove={a.includes("config.approve")}
            canManageConnections={a.includes("integration.manage")}
            workspaceEnabled={workspaceEnabled}
            connectionsStamp={connectionsStamp}
          />
        );
      case "agents":
        return (
          <>
            {a.includes("ticket.assign") && (
              <ProjectAgentControls key={`controls-${p}`} projectId={p} name={name} />
            )}
            {a.includes("agent.manage") && (
              <Tokens
                key={`tokens-${p}`}
                projectId={p}
                held={a}
                locale={locale}
                send={send}
                act={act}
              />
            )}
          </>
        );
      case "portal":
        return (
          <>
            {a.includes("config.read") && (
              <PortalBranding
                key={`branding-${p}`}
                projectId={p}
                name={name}
                canWrite={a.includes("config.write")}
              />
            )}
            {a.includes("project.manage") && (
              <PortalDomains key={`domains-${p}`} projectId={p} name={name} />
            )}
          </>
        );
      case "replies":
        return (
          <>
            {a.includes("config.read") && (
              <CannedReplies
                key={`replies-${p}`}
                projectId={p}
                name={name}
                canWrite={a.includes("config.write")}
              />
            )}
            {a.includes("project.manage") && (
              <TagAdmin key={`tags-${p}`} projectId={p} name={name} />
            )}
          </>
        );
      case "groups":
        return people === null ? (
          directoryFailure ? (
            directoryLoadNotice()
          ) : (
            <p className="muted">{t("loading")}</p>
          )
        ) : (
          <>
            {directoryFailure && directoryLoadNotice()}
            <GroupsPanel
              key={p}
              projectId={p}
              name={name}
              held={a}
              people={people.filter((person) => person.active)}
              onChanged={() => {
                void load();
              }}
            />
          </>
        );
      case "webhooks":
        return <Webhooks key={p} projectId={p} name={name} locale={locale} />;
      case "data":
        return (
          <>
            {a.includes("config.read") && (
              <Processing key={`processing-${p}`} projectId={p} name={name} />
            )}
            {a.includes("data.export") && (
              <RequesterExport key={`export-${p}`} projectId={p} name={name} />
            )}
            {a.includes("data.erase") && (
              <>
                <EraseRequester key={`erase-${p}`} projectId={p} name={name} />
                <TrashPolicy key={`trash-policy-${p}`} projectId={p} />
              </>
            )}
          </>
        );
      case "design":
        return <Designs projects={manageable} projectId={p} locale={locale} />;
      case "usage":
        return <UsagePanel key={p} projectId={p} name={name} locale={locale} />;
      case "audit":
        return <AuditLog key={p} projectId={p} name={name} locale={locale} />;
    }
    return null;
  };
  const current =
    available.find((entry) => entry.id === active) ??
    (blockedProjectLink && topic
      ? topic$(topic, projectTopics.find(([id]) => id === topic)?.[1] ?? Settings2)
      : undefined);
  return (
    <section className="settings" aria-label={t(area === "account" ? "account" : "settings")}>
      <SettingsShell
        backLabel={t(area === "account" ? "account" : "settings")}
        groups={groups}
        active={active}
        level={topic === null ? "list" : "topic"}
        href={(id) => address(id, selected, area)}
        onSelect={(id) => {
          go(id);
        }}
        onBack={() => {
          go(null);
        }}
        heading={
          <>
            <h2 tabIndex={-1}>{current?.label}</h2>
            {projectTopicIds.has(active) && selected && (
              <p className="muted">{projectName(selected)}</p>
            )}
            {failure && (
              <p className="error" role="alert">
                {t(failure === "conflict" ? "settingsGrantConflict" : "error")}
              </p>
            )}
          </>
        }
      >
        {blockedProjectLink ? (
          <section
            className="settings-project-required"
            aria-labelledby="settings-project-required-title"
          >
            <h3 id="settings-project-required-title">
              {t(
                unavailableProjectTopic
                  ? "settingsTopicUnavailableTitle"
                  : "settingsProjectRequired",
              )}
            </h3>
            <p className="error" role="alert">
              {t(unavailableProjectTopic ? "settingsTopicUnavailable" : "settingsInvalidProject")}
            </p>
            <label>
              {t("project")}
              <select
                aria-label={t("project")}
                value={invalidProjectRequest ? "" : (selected ?? "")}
                onChange={(event) => {
                  const next = event.target.value;
                  if (!requestSettingsLeave({ from: active, to: next })) return;
                  const topics = topicsOf(next);
                  const nextTopic = topics.some(([id]) => id === topic)
                    ? topic
                    : (topics[0]?.[0] ?? null);
                  go(nextTopic, next);
                }}
              >
                {invalidProjectRequest && (
                  <option value="" disabled>
                    {t("settingsProjectChoose")}
                  </option>
                )}
                {projectChoices.map((project) => (
                  <option key={project.id} value={project.id}>
                    {project.name}
                  </option>
                ))}
              </select>
            </label>
            {selected && topicsOf(selected).length > 0 && (
              <nav className="settings-project-correction" aria-label={t("settingsTopics")}>
                <p>{t("settingsChooseAvailableTopic")}</p>
                {topicsOf(selected).map(([id, Icon]) => (
                  <a
                    key={id}
                    href={address(id, selected, area)}
                    onClick={(event) => {
                      event.preventDefault();
                      if (requestSettingsLeave({ from: active, to: id })) go(id, selected);
                    }}
                  >
                    <Icon size={16} aria-hidden />
                    {t(label(id))}
                  </a>
                ))}
              </nav>
            )}
          </section>
        ) : (
          render()
        )}
      </SettingsShell>
    </section>
  );
}
