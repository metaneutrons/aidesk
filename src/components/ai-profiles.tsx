"use client";
import { locales, localeNames, resolveLocale, type Locale } from "../domain/locale";
import { settingsPath } from "../domain/navigation";
import { useEffect, useId, useRef, useState } from "react";
import { useLocale } from "next-intl";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { z } from "zod";
import { aiTasks, isAiTask, type AiTask } from "../domain/ai";
import { operatorSettingsOutput } from "../domain/operator-project-settings";
import { mergeFields } from "../domain/settings-merge";
import { Disclosure, Group, Row, Switch } from "./form";
import { SettingsLoadState, useSettingsResource } from "./settings-resource";
import { useSettingsLeaveGuard } from "./settings-leave-guard";
// The AI tasks of one project: which model provider and model each task uses, its
// limits, and whether it may run. A task that is on sends project data to the
// provider of its connection, so the switch says so, and switching on is applied
// only by a person who may approve; for anyone else the button proposes it.
const profileSchema = z.object({
  task: z.enum(aiTasks),
  version: z.number(),
  connectionId: z.string().nullable(),
  model: z.string().nullable(),
  fallbackConnectionId: z.string().nullable(),
  fallbackModel: z.string().nullable(),
  timeoutSeconds: z.number(),
  maxOutputTokens: z.number(),
  dailyTokenBudget: z.number(),
  enabled: z.boolean(),
  lastTest: z
    .object({
      status: z.enum(["succeeded", "failed"]),
      code: z.string().nullable(),
      createdAt: z.iso.datetime(),
      profileVersion: z.number().int().min(0),
      profileModel: z.string().nullable(),
      profileConnectionId: z.uuid().nullable(),
      model: z.string().nullable(),
    })
    .nullable(),
});
type Profile = z.infer<typeof profileSchema>;
const profilesSchema = z
  .array(z.looseObject({ task: z.string() }))
  .transform((entries) => entries.filter(({ task }) => isAiTask(task)))
  .pipe(z.array(profileSchema));
const connectionSchema = z.object({
  id: z.string(),
  name: z.string(),
  kind: z.string(),
  direction: z.string(),
  status: z.string(),
});
const connectionsSchema = z.array(connectionSchema);
const configContextSchema = z.object({
  config: z.object({ defaultLanguage: z.enum(locales) }),
  locale: z.enum(locales).optional(),
});
const promptLanguageSchema = z.object({ default: z.string(), own: z.string().nullable() });
const textPromptEntrySchema = z.object({
  key: z.string(),
  languages: z.record(z.enum(locales), promptLanguageSchema),
});
const textPromptsSchema = z.array(textPromptEntrySchema);
const testResponseSchema = z.object({
  status: z.enum(["succeeded", "failed"]),
  code: z.string().nullable(),
  runId: z.string().nullable(),
  model: z.string().nullable(),
  profileVersion: z.number().int().min(0),
  profileModel: z.string().nullable(),
  profileConnectionId: z.uuid().nullable(),
});
type Draft = Partial<ProfileFields>;
interface ProfileFields {
  connectionId: string;
  model: string;
  fallbackConnectionId: string;
  fallbackModel: string;
  timeoutSeconds: number;
  maxOutputTokens: number;
  dailyTokenBudget: number;
  enabled: boolean;
}
const profileFieldKeys = [
  "connectionId",
  "model",
  "fallbackConnectionId",
  "fallbackModel",
  "timeoutSeconds",
  "maxOutputTokens",
  "dailyTokenBudget",
  "enabled",
] as const satisfies readonly (keyof ProfileFields)[];
function profileFields(profile: Profile): ProfileFields {
  return {
    connectionId: profile.connectionId ?? "",
    model: profile.model ?? "",
    fallbackConnectionId: profile.fallbackConnectionId ?? "",
    fallbackModel: profile.fallbackModel ?? "",
    timeoutSeconds: profile.timeoutSeconds,
    maxOutputTokens: profile.maxOutputTokens,
    dailyTokenBudget: profile.dailyTokenBudget,
    enabled: profile.enabled,
  };
}
function draftFromFields(current: ProfileFields, value: ProfileFields): Draft {
  return Object.fromEntries(
    profileFieldKeys.filter((key) => value[key] !== current[key]).map((key) => [key, value[key]]),
  );
}
type Message = "aiApplied" | "aiProposed" | "configStale" | "error";
interface TestFeedback {
  status: "succeeded" | "failed";
  code: string | null;
  createdAt: string;
  profileVersion: number;
  profileModel: string | null;
  profileConnectionId: string | null;
  model: string | null;
}
const taskLabel = (task: Profile["task"]) => `aiTask_${task.replace(".", "_")}` as const;
function profileDraftChanged(profile: Profile, draft: Draft): boolean {
  const saved = profileFields(profile);
  return Object.entries(draft).some(([key, value]) => value !== saved[key as keyof typeof saved]);
}
interface ProfileConflict {
  key: keyof ProfileFields;
  local: ProfileFields[keyof ProfileFields];
  current: ProfileFields[keyof ProfileFields];
}
function omitProperty<T extends object>(value: T, key: string): T {
  return Object.fromEntries(Object.entries(value).filter(([name]) => name !== key)) as T;
}
export function AiProfiles({
  projectId,
  name,
  canWrite,
  canApprove,
  connectionsStamp,
  canManageConnections,
  workspaceEnabled,
}: {
  projectId: string;
  name: string;
  canWrite: boolean;
  canApprove: boolean;
  connectionsStamp: number;
  canManageConnections: boolean;
  workspaceEnabled: boolean;
}) {
  const t = useTranslations();
  const locale = useLocale();
  const router = useRouter();
  const titleId = useId();
  const profilesResource = useSettingsResource(
    `/api/v1/projects/${projectId}/ai-profiles/catalog`,
    profilesSchema,
  );
  const providersResource = useSettingsResource(
    `/api/v1/projects/${projectId}/connections`,
    connectionsSchema,
  );
  const configResource = useSettingsResource(
    `/api/v1/projects/${projectId}/config`,
    configContextSchema,
  );
  const textPromptsResource = useSettingsResource(
    `/api/v1/projects/${projectId}/texts`,
    textPromptsSchema,
  );
  const operatorSettingsResource = useSettingsResource(
    `/api/v1/projects/${projectId}/operator-settings`,
    operatorSettingsOutput,
  );
  const profiles = profilesResource.data;
  const providers = (providersResource.data ?? []).filter((row) => row.direction === "ai");
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const draftsRef = useRef(drafts);
  draftsRef.current = drafts;
  const [conflicts, setConflicts] = useState<Partial<Record<AiTask, ProfileConflict[]>>>({});
  const conflictsRef = useRef(conflicts);
  conflictsRef.current = conflicts;
  const [conflictChoices, setConflictChoices] = useState<
    Partial<Record<AiTask, Partial<Record<keyof ProfileFields, "local" | "current">>>>
  >({});
  const choicesRef = useRef(conflictChoices);
  choicesRef.current = conflictChoices;
  const baseProfiles = useRef<Partial<Record<AiTask, Profile>>>({});
  const [message, setMessage] = useState<Message | null>(null);
  const [testing, setTesting] = useState<AiTask | null>(null);
  const [saving, setSaving] = useState<AiTask | null>(null);
  const [testFeedback, setTestFeedback] = useState<Partial<Record<AiTask, TestFeedback>>>({});
  const dirty = Boolean(
    profiles?.some((profile) => {
      const current = drafts[profile.task];
      return current ? profileDraftChanged(profile, current) : false;
    }),
  );
  useSettingsLeaveGuard(dirty);
  useEffect(() => {
    if (!profiles) return;
    let nextDrafts = { ...draftsRef.current };
    let nextConflicts = { ...conflictsRef.current };
    let nextChoices = { ...choicesRef.current };
    for (const profile of profiles) {
      const task = profile.task;
      const previous = baseProfiles.current[task];
      const localDraft = nextDrafts[task];
      if (!localDraft) {
        baseProfiles.current[task] = profile;
        nextConflicts = omitProperty(nextConflicts, task);
        nextChoices = omitProperty(nextChoices, task);
        continue;
      }
      if (!previous) {
        baseProfiles.current[task] = profile;
        continue;
      }
      const base = profileFields(previous);
      const local = { ...base, ...localDraft };
      const current = profileFields(profile);
      const merged = mergeFields(base, local, current, profileFieldKeys);
      const updatedDraft = draftFromFields(current, merged.value);
      if (Object.keys(updatedDraft).length) nextDrafts[task] = updatedDraft;
      else nextDrafts = omitProperty(nextDrafts, task);

      let taskChoices = nextChoices[task] ?? {};
      const byKey = new Map<keyof ProfileFields, ProfileConflict>();
      for (const key of merged.conflicts)
        byKey.set(key, { key, local: local[key], current: current[key] });
      for (const existing of nextConflicts[task] ?? []) {
        if (taskChoices[existing.key] === undefined && !byKey.has(existing.key))
          byKey.set(existing.key, {
            key: existing.key,
            local: local[existing.key],
            current: current[existing.key],
          });
      }
      const taskConflicts = [...byKey.values()];
      if (taskConflicts.length) nextConflicts[task] = taskConflicts;
      else nextConflicts = omitProperty(nextConflicts, task);
      for (const key of merged.conflicts) taskChoices = omitProperty(taskChoices, key);
      if (Object.keys(taskChoices).length) nextChoices[task] = taskChoices;
      else nextChoices = omitProperty(nextChoices, task);
      baseProfiles.current[task] = profile;
    }
    draftsRef.current = nextDrafts;
    setDrafts(nextDrafts);
    setConflicts(nextConflicts);
    setConflictChoices(nextChoices);
  }, [profiles]);
  useEffect(() => {
    if (connectionsStamp > 0) void providersResource.load();
  }, [connectionsStamp, providersResource.load]);
  async function save(profile: Profile, shown: Required<Draft>) {
    if (saving !== null) return;
    setSaving(profile.task);
    const submittedDraft = { ...(draftsRef.current[profile.task] ?? {}) };
    setMessage(null);
    const response = await fetch(`/api/v1/projects/${projectId}/ai-profiles/${profile.task}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        expectedVersion: profile.version,
        connectionId: shown.connectionId,
        model: shown.model,
        fallbackConnectionId: shown.fallbackConnectionId === "" ? null : shown.fallbackConnectionId,
        fallbackModel: shown.fallbackConnectionId === "" ? null : shown.fallbackModel,
        timeoutSeconds: shown.timeoutSeconds,
        maxOutputTokens: shown.maxOutputTokens,
        dailyTokenBudget: shown.dailyTokenBudget,
        enabled: shown.enabled,
        idempotencyKey: crypto.randomUUID(),
      }),
    }).catch(() => null);
    if (!response?.ok) {
      setMessage(response?.status === 409 ? "configStale" : "error");
      if (response?.status === 409) void profilesResource.load();
      setSaving(null);
      return;
    }
    setMessage(response.status === 202 ? "aiProposed" : "aiApplied");
    setDrafts((current) => {
      if (JSON.stringify(current[profile.task] ?? {}) !== JSON.stringify(submittedDraft))
        return current;
      return omitProperty(current, profile.task);
    });
    await profilesResource.load();
    router.refresh();
    setSaving(null);
  }
  async function runSyntheticTest(profile: Profile) {
    const task = profile.task;
    if (testing !== null || !profile.enabled) return;
    setTesting(task);
    setTestFeedback((current) => {
      return omitProperty(current, task);
    });
    const response = await fetch(`/api/v1/projects/${projectId}/ai-profiles/${task}/test`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    }).catch(() => null);
    const parsed = response?.ok
      ? testResponseSchema.safeParse(await response.json().catch(() => null))
      : null;
    if (parsed?.success) {
      setTestFeedback((current) => ({
        ...current,
        [task]: {
          status: parsed.data.status,
          code: parsed.data.code,
          createdAt: new Date().toISOString(),
          profileVersion: parsed.data.profileVersion,
          profileModel: parsed.data.profileModel,
          profileConnectionId: parsed.data.profileConnectionId,
          model: parsed.data.model,
        },
      }));
      await profilesResource.load();
    } else {
      setTestFeedback((current) => ({
        ...current,
        [task]: {
          status: "failed",
          code: response?.status === 429 ? "ai_budget_exceeded" : "request",
          createdAt: new Date().toISOString(),
          profileVersion: profile.version,
          profileModel: profile.model,
          profileConnectionId: profile.connectionId,
          model: null,
        },
      }));
    }
    setTesting(null);
  }

  const [selectedLanguage, setSelectedLanguage] = useState<Locale>();
  const defaultLanguage =
    configResource.data?.locale ?? configResource.data?.config.defaultLanguage ?? "en";
  const language = selectedLanguage ?? defaultLanguage;
  const builtinPrompt = t("aiPromptBuiltIn");
  const projectText = (key: string, language: Locale) => {
    const entry = textPromptsResource.data?.find((row) => row.key === key);
    if (!entry) return builtinPrompt;
    const text = entry.languages[language];
    return text.own ?? text.default;
  };
  const promptContextReady =
    configResource.data !== null &&
    textPromptsResource.data !== null &&
    (!workspaceEnabled || operatorSettingsResource.data !== null);
  const promptsFor = (task: AiTask): { label: string; value: string }[] => {
    const operatorPrompts = operatorSettingsResource.data?.prompts;
    if (task === "reply.draft")
      return [
        {
          label: t("aiPromptFirstEmail", { language: defaultLanguage.toUpperCase() }),
          value: workspaceEnabled ? (operatorPrompts?.firstEmail ?? builtinPrompt) : builtinPrompt,
        },
        {
          label: t("aiPromptReplyLanguage", { language: language.toUpperCase() }),
          value: workspaceEnabled
            ? (operatorPrompts?.reply ?? projectText("assist.reply", language))
            : projectText("assist.reply", language),
        },
        {
          label: t("aiPromptRewrite"),
          value: workspaceEnabled ? (operatorPrompts?.rewrite ?? builtinPrompt) : builtinPrompt,
        },
      ];
    if (task === "note.draft")
      return [
        {
          label: t("aiPromptNoteLanguage", { language: language.toUpperCase() }),
          value: projectText("assist.note", language),
        },
        ...(workspaceEnabled
          ? [{ label: t("aiPromptRewrite"), value: operatorPrompts?.rewrite ?? builtinPrompt }]
          : []),
      ];
    if (task === "agent.respond")
      return [
        {
          label: t("aiPromptAgentLanguage", { language: language.toUpperCase() }),
          value: projectText("agent.respond", language),
        },
      ];
    return [{ label: t("aiPrompt"), value: t("aiPromptFixedDescription") }];
  };
  const contextResources = [
    { key: "config", problem: configResource.problem, retry: configResource.load },
    { key: "texts", problem: textPromptsResource.problem, retry: textPromptsResource.load },
    ...(workspaceEnabled
      ? [
          {
            key: "operator",
            problem: operatorSettingsResource.problem,
            retry: operatorSettingsResource.load,
          },
        ]
      : []),
    ...(canManageConnections
      ? [{ key: "providers", problem: providersResource.problem, retry: providersResource.load }]
      : []),
  ];
  const formatDate = (value: string) =>
    new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(
      new Date(value),
    );
  const chooseConflict = (
    profile: Profile,
    conflict: ProfileConflict,
    choice: "local" | "current",
  ) => {
    const value = conflict[choice];
    setDrafts((current) => {
      let taskDraft = { ...(current[profile.task] ?? {}) };
      const saved = profileFields(profile)[conflict.key];
      if (value === saved) taskDraft = omitProperty(taskDraft, conflict.key);
      else taskDraft[conflict.key] = value as never;
      const next = Object.keys(taskDraft).length
        ? { ...current, [profile.task]: taskDraft }
        : omitProperty(current, profile.task);
      draftsRef.current = next;
      return next;
    });
    setConflictChoices((current) => ({
      ...current,
      [profile.task]: { ...(current[profile.task] ?? {}), [conflict.key]: choice },
    }));
  };
  if (profiles === null)
    return (
      <SettingsLoadState
        title={t("aiProfilesTitle", { project: name })}
        problem={profilesResource.problem}
        retry={() => void profilesResource.load()}
      />
    );
  return (
    <section className="ai-profiles" aria-labelledby={`${titleId}-title`}>
      <h3 id={`${titleId}-title`}>{t("aiProfilesTitle", { project: name })}</h3>
      <p className="muted">{t("aiProfilesHint")}</p>
      {profilesResource.problem && (
        <p className="error" role="alert">
          {t(profilesResource.problem === "denied" ? "settingsNoAccess" : "settingsLoadFailed")}{" "}
          <button type="button" className="secondary" onClick={() => void profilesResource.load()}>
            {t("retryLoad")}
          </button>
        </p>
      )}
      {canManageConnections && providersResource.problem && (
        <p className="error" role="alert">
          {t(providersResource.problem === "denied" ? "settingsNoAccess" : "settingsLoadFailed")}{" "}
          <button type="button" className="secondary" onClick={() => void providersResource.load()}>
            {t("retryLoad")}
          </button>
        </p>
      )}
      {canManageConnections && providers.length === 0 && (
        <p className="muted">{t("aiNoProviders")}</p>
      )}
      {profiles.map((profile) => {
        const id = profile.task;
        const draft = drafts[id] ?? {};
        const shown = {
          connectionId: draft.connectionId ?? profile.connectionId ?? "",
          model: draft.model ?? profile.model ?? "",
          fallbackConnectionId: draft.fallbackConnectionId ?? profile.fallbackConnectionId ?? "",
          fallbackModel: draft.fallbackModel ?? profile.fallbackModel ?? "",
          timeoutSeconds: draft.timeoutSeconds ?? profile.timeoutSeconds,
          maxOutputTokens: draft.maxOutputTokens ?? profile.maxOutputTokens,
          dailyTokenBudget: draft.dailyTokenBudget ?? profile.dailyTokenBudget,
          enabled: draft.enabled ?? profile.enabled,
        };
        const change = (values: Draft) => {
          const saved = profileFields(profile);
          const changedKeys = Object.keys(values) as (keyof ProfileFields)[];
          setDrafts((current) => {
            let taskDraft = { ...(current[id] ?? {}) };
            for (const key of changedKeys) {
              const value = values[key];
              if (value === saved[key]) taskDraft = omitProperty(taskDraft, key);
              else taskDraft[key] = value as never;
            }
            const next = Object.keys(taskDraft).length
              ? { ...current, [id]: taskDraft }
              : omitProperty(current, id);
            draftsRef.current = next;
            return next;
          });
          const keysWithConflict = changedKeys.filter((key) =>
            (conflicts[id] ?? []).some((conflict) => conflict.key === key),
          );
          if (keysWithConflict.length) {
            setConflicts((current) => ({
              ...current,
              [id]: (current[id] ?? []).map((conflict) =>
                keysWithConflict.includes(conflict.key)
                  ? { ...conflict, local: values[conflict.key] as never }
                  : conflict,
              ),
            }));
            setConflictChoices((current) => ({
              ...current,
              [id]: {
                ...(current[id] ?? {}),
                ...Object.fromEntries(keysWithConflict.map((key) => [key, "local"])),
              },
            }));
          }
        };
        const changed = profileDraftChanged(profile, draft);
        const taskConflicts = conflicts[id] ?? [];
        const taskChoices = conflictChoices[id] ?? {};
        const conflictsResolved = taskConflicts.every(
          (conflict) => taskChoices[conflict.key] !== undefined,
        );
        // Switching on, or pointing a task that is on at another provider, needs a
        // person who may approve.
        const needsApproval =
          shown.enabled &&
          (!profile.enabled ||
            shown.connectionId !== profile.connectionId ||
            (shown.fallbackConnectionId !== "" &&
              shown.fallbackConnectionId !== (profile.fallbackConnectionId ?? "")));
        const modelName = /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/;
        // The fallback is named completely or not at all.
        const ready =
          shown.connectionId !== "" &&
          modelName.test(shown.model) &&
          (shown.fallbackConnectionId === "") === (shown.fallbackModel === "") &&
          (shown.fallbackModel === "" || modelName.test(shown.fallbackModel));
        const known = providers.some((row) => row.id === shown.connectionId);
        const savedProvider = providers.find((row) => row.id === profile.connectionId);
        const feedback = testFeedback[id] ?? profile.lastTest;
        const feedbackCurrent =
          feedback?.profileVersion === profile.version &&
          feedback.profileModel === profile.model &&
          feedback.profileConnectionId === profile.connectionId;
        const taskContext = t(`aiContext_${id.replace(".", "_")}` as never);
        const isMailDesign = profile.task === "email.design";
        return (
          <fieldset key={id} className="plain" disabled={!canWrite}>
            <Group
              title={t(taskLabel(profile.task))}
              note={
                isMailDesign
                  ? taskContext
                  : t(profile.task === "image.read" ? "aiModelHintImage" : "aiModelHintDraft")
              }
            >
              <Switch
                label={t("aiEnabled")}
                hint={t("aiEnabledHint")}
                checked={shown.enabled}
                onChange={(checked) => {
                  change({ enabled: checked });
                }}
              />
              <Row label={t("aiConnection")}>
                {(props) => (
                  <select
                    {...props}
                    value={shown.connectionId}
                    disabled={!canManageConnections}
                    onChange={(event) => {
                      change({ connectionId: event.target.value });
                    }}
                  >
                    {!known && shown.connectionId !== "" && (
                      <option value={shown.connectionId}>{t("aiConnectionCurrent")}</option>
                    )}
                    {shown.connectionId === "" && <option value="">{t("aiConnectionNone")}</option>}
                    {providers.map((row) => (
                      <option key={row.id} value={row.id} disabled={row.status === "disabled"}>
                        {`${row.name} (${t(`connectionKind_${row.kind}`)})`}
                      </option>
                    ))}
                  </select>
                )}
              </Row>
              <Row label={t("aiModel")}>
                {(props) => (
                  <input
                    {...props}
                    type="text"
                    value={shown.model}
                    maxLength={100}
                    onChange={(event) => {
                      change({ model: event.target.value });
                    }}
                  />
                )}
              </Row>
              <Disclosure title={t("aiMore")} hint={t("aiMoreHint")}>
                <Row label={t("aiFallbackConnection")} hint={t("aiFallbackHint")}>
                  {(props) => (
                    <select
                      {...props}
                      value={shown.fallbackConnectionId}
                      disabled={!canManageConnections}
                      onChange={(event) => {
                        change({
                          fallbackConnectionId: event.target.value,
                          ...(event.target.value === "" ? { fallbackModel: "" } : {}),
                        });
                      }}
                    >
                      <option value="">{t("aiFallbackNone")}</option>
                      {shown.fallbackConnectionId !== "" &&
                        !providers.some((row) => row.id === shown.fallbackConnectionId) && (
                          <option value={shown.fallbackConnectionId}>
                            {t("aiConnectionCurrent")}
                          </option>
                        )}
                      {providers.map((row) => (
                        <option key={row.id} value={row.id} disabled={row.status === "disabled"}>
                          {`${row.name} (${t(`connectionKind_${row.kind}`)})`}
                        </option>
                      ))}
                    </select>
                  )}
                </Row>
                <Row label={t("aiFallbackModel")}>
                  {(props) => (
                    <input
                      {...props}
                      type="text"
                      value={shown.fallbackModel}
                      maxLength={100}
                      disabled={shown.fallbackConnectionId === ""}
                      onChange={(event) => {
                        change({ fallbackModel: event.target.value });
                      }}
                    />
                  )}
                </Row>
                <Row label={t("aiTimeout")}>
                  {(props) => (
                    <input
                      {...props}
                      type="number"
                      min={1}
                      max={300}
                      value={shown.timeoutSeconds}
                      onChange={(event) => {
                        change({ timeoutSeconds: Number(event.target.value) });
                      }}
                    />
                  )}
                </Row>
                <Row label={t("aiMaxOutput")}>
                  {(props) => (
                    <input
                      {...props}
                      type="number"
                      min={1}
                      max={16000}
                      value={shown.maxOutputTokens}
                      onChange={(event) => {
                        change({ maxOutputTokens: Number(event.target.value) });
                      }}
                    />
                  )}
                </Row>
                <Row label={t("aiDailyBudget")}>
                  {(props) => (
                    <input
                      {...props}
                      type="number"
                      min={1}
                      max={100000000}
                      value={shown.dailyTokenBudget}
                      onChange={(event) => {
                        change({ dailyTokenBudget: Number(event.target.value) });
                      }}
                    />
                  )}
                </Row>
              </Disclosure>
              <details className="ai-prompt-context">
                <summary>{t("aiPromptContext")}</summary>
                {!isMailDesign && <p className="muted">{taskContext}</p>}
                <p>
                  {t("aiProviderAndModel", {
                    provider:
                      savedProvider?.name ??
                      (profile.connectionId ? t("aiConnectionCurrent") : t("aiConnectionNone")),
                    model: profile.model ?? "–",
                  })}
                </p>
                <p>
                  {t("aiBudgetContext", {
                    budget: new Intl.NumberFormat(locale).format(profile.dailyTokenBudget),
                    output: new Intl.NumberFormat(locale).format(profile.maxOutputTokens),
                  })}
                </p>
                {!promptContextReady && <p className="muted">{t("aiPromptContextLoading")}</p>}
                {contextResources
                  .filter((resource) => resource.problem !== null)
                  .map((resource) => (
                    <p className="error" role="alert" key={resource.key}>
                      {t(resource.problem === "denied" ? "settingsNoAccess" : "settingsLoadFailed")}{" "}
                      <button
                        type="button"
                        className="secondary"
                        onClick={() => void resource.retry()}
                      >
                        {t("retryLoad")}
                      </button>
                    </p>
                  ))}
                {promptContextReady && (
                  <div className="ai-prompt-list">
                    {["reply.draft", "note.draft", "agent.respond"].includes(profile.task) && (
                      <Row label={t("textsLanguage")}>
                        {(props) => (
                          <select
                            {...props}
                            value={language}
                            onChange={(event) => {
                              setSelectedLanguage(resolveLocale(event.target.value));
                            }}
                          >
                            {locales.map((code) => (
                              <option key={code} value={code}>
                                {localeNames[code]}
                              </option>
                            ))}
                          </select>
                        )}
                      </Row>
                    )}
                    {promptsFor(profile.task).map((prompt) => (
                      <div key={prompt.label}>
                        <strong>{prompt.label}</strong>
                        <pre>{prompt.value}</pre>
                      </div>
                    ))}
                  </div>
                )}
                <nav aria-label={t("aiPromptSettingsLinks")}>
                  <a href={settingsPath("texts", projectId)}>{t("aiOpenTexts")}</a>
                  {workspaceEnabled && (
                    <a href={settingsPath("general", projectId)}>{t("aiOpenGeneral")}</a>
                  )}
                  {canManageConnections && (
                    <a href={settingsPath("connections", projectId)}>{t("aiOpenConnections")}</a>
                  )}
                </nav>
              </details>
              {taskConflicts.length > 0 && (
                <section className="ai-profile-conflicts" aria-label={t("configConflictTitle")}>
                  <h4>{t("configConflictTitle")}</h4>
                  <p className="muted">{t("configConflictHint")}</p>
                  <ul>
                    {taskConflicts.map((conflict) => {
                      const choice = taskChoices[conflict.key];
                      const label = t(`aiProfileField_${conflict.key}` as never);
                      const showValue = (value: ProfileFields[keyof ProfileFields]) =>
                        typeof value === "boolean"
                          ? t(value ? "configValueOn" : "configValueOff")
                          : typeof value === "number"
                            ? new Intl.NumberFormat(locale).format(value)
                            : value === ""
                              ? "–"
                              : value;
                      return (
                        <li key={conflict.key}>
                          <strong>{label}</strong>
                          <div
                            className="configuration-conflict-options"
                            role="group"
                            aria-label={label}
                          >
                            <label>
                              <input
                                type="radio"
                                name={`${titleId}-${id}-${conflict.key}`}
                                checked={choice === "local"}
                                onChange={() => {
                                  chooseConflict(profile, conflict, "local");
                                }}
                              />
                              {t("configKeepMine", { value: showValue(conflict.local) })}
                            </label>
                            <label>
                              <input
                                type="radio"
                                name={`${titleId}-${id}-${conflict.key}`}
                                checked={choice === "current"}
                                onChange={() => {
                                  chooseConflict(profile, conflict, "current");
                                }}
                              />
                              {t("configUseCurrent", { value: showValue(conflict.current) })}
                            </label>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                </section>
              )}
              {canWrite && (
                <div className="row">
                  <span />
                  <div className="row-control ai-profile-actions">
                    <button
                      type="button"
                      className="secondary"
                      disabled={
                        !profile.enabled || changed || !ready || saving !== null || testing !== null
                      }
                      onClick={() => {
                        void runSyntheticTest(profile);
                      }}
                    >
                      {t(
                        testing === id
                          ? "aiTestRunning"
                          : profile.task === "image.read"
                            ? "aiTestVision"
                            : "aiTestModelInvocation",
                      )}
                    </button>
                    <button
                      type="button"
                      className="primary"
                      disabled={
                        !changed ||
                        !ready ||
                        !conflictsResolved ||
                        saving !== null ||
                        testing !== null
                      }
                      onClick={() => {
                        void save(profile, shown);
                      }}
                    >
                      {t(needsApproval && !canApprove ? "aiPropose" : "aiSave")}
                    </button>
                  </div>
                </div>
              )}
              {feedback && (
                <p
                  className={
                    !feedbackCurrent
                      ? "muted"
                      : feedback.status === "succeeded"
                        ? "success"
                        : "error"
                  }
                  role="status"
                >
                  {feedbackCurrent
                    ? t(feedback.status === "succeeded" ? "aiTestSucceeded" : "aiTestFailed", {
                        model: feedback.model ?? t("aiUnknownModel"),
                        date: formatDate(feedback.createdAt),
                      })
                    : t("aiTestOutdated", {
                        status: t(
                          feedback.status === "succeeded"
                            ? "aiTestStatusSucceeded"
                            : "aiTestStatusFailed",
                        ),
                        model: feedback.model ?? t("aiUnknownModel"),
                        date: formatDate(feedback.createdAt),
                      })}
                  {feedback.code ? ` (${feedback.code})` : ""}
                </p>
              )}
              {canWrite && !profile.enabled && (
                <p className="muted">{t("aiTestRequiresEnabled")}</p>
              )}
              {canWrite && changed && <p className="muted">{t("aiTestSaveFirst")}</p>}
              {canWrite && <p className="muted">{t("aiSyntheticTaskNotice")}</p>}
            </Group>
          </fieldset>
        );
      })}
      {message && (
        <p
          className={message === "error" || message === "configStale" ? "error" : "muted"}
          role="status"
        >
          {t(message)}
        </p>
      )}
    </section>
  );
}
