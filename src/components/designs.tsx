"use client";
import {
  locales as languages,
  localeNames,
  resolveLocale,
  type Locale as Language,
} from "../domain/locale";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { z } from "zod";
import {
  emailDesignConfig,
  emailDesignLimits,
  type EmailDesignConfig,
} from "../domain/email-design";
import { Actions, Group, Row } from "./form";
import { useZone } from "./time-zone";
import { useSettingsLeaveGuard } from "./settings-leave-guard";

const readDesign = <
  T extends { config: EmailDesignConfig; localizedConfig?: EmailDesignConfig | undefined },
>(
  row: T,
) => ({
  ...row,
  config: row.localizedConfig ?? row.config,
});
const designSchema = z
  .object({
    version: z.number(),
    active: z.boolean(),
    config: emailDesignConfig,
    localizedConfig: emailDesignConfig.optional(),
    createdAt: z.string(),
  })
  .transform(readDesign);
type Design = z.infer<typeof designSchema>;
const previewSchema = z.object({ version: z.number(), html: z.string(), text: z.string() });
const generatedSchema = z
  .object({
    config: emailDesignConfig,
    localizedConfig: emailDesignConfig.optional(),
    runId: z.uuid(),
  })
  .transform(readDesign);
const logoSchema = z.object({
  id: z.uuid(),
  preview: z.string().startsWith("data:image/png;base64,"),
});
const statusSchema = z.object({ status: z.string(), code: z.string().nullable() });

type PreviewTarget = number | "draft" | "suggestion";
type GenerateError =
  | "designGenerateNotConfigured"
  | "designGeneratePaused"
  | "designGenerateBudget"
  | "designGenerateTimeout"
  | "designGenerateQuota"
  | "designGenerateModel"
  | "designGenerateRateLimited"
  | "designGenerateInvalid"
  | "designLogoTooLarge"
  | "designGenerateFailed";
interface Draft {
  accent: string;
  fontFamily: "sans" | "serif" | "mono";
  headerTexts: Record<Language, string>;
  logoAssetId: string;
  logoUrl: string;
  footer: Record<Language, string>;
  signature: Record<Language, string>;
}
interface Suggestion {
  runId: string;
  config: Record<string, unknown>;
}
interface Preview {
  projectId: string;
  which: PreviewTarget;
  language: Language;
  version: number;
  html: string;
  text: string;
  request: number;
  suggestionRunId?: string;
}
interface TestRun {
  status: "queued" | "sent" | "failed";
  code: string | null;
}
interface UploadedLogo {
  id: string;
  preview: string;
}
const emptyDraft: Draft = {
  accent: "",
  fontFamily: "sans",
  headerTexts: perLanguage(null),
  logoAssetId: "",
  logoUrl: "",
  footer: perLanguage(null),
  signature: perLanguage(null),
};
const fonts: Draft["fontFamily"][] = ["sans", "serif", "mono"];

const generationErrors: Record<string, GenerateError> = {
  invalid_input: "designGenerateInvalid",
  attachment_too_large: "designLogoTooLarge",
  ai_not_configured: "designGenerateNotConfigured",
  ai_disabled: "designGenerateNotConfigured",
  ai_paused: "designGeneratePaused",
  ai_budget_exceeded: "designGenerateBudget",
  ai_timeout: "designGenerateTimeout",
  ai_quota_exhausted: "designGenerateQuota",
  ai_model_unavailable: "designGenerateModel",
  ai_rate_limited: "designGenerateRateLimited",
  ai_provider_error: "designGenerateFailed",
};
const presets = ["formal", "warm", "technical", "logo"] as const;

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}
function perLanguage(value: unknown, fallback = ""): Record<Language, string> {
  const record = (typeof value === "object" && value !== null ? value : {}) as Record<
    string,
    unknown
  >;
  return Object.fromEntries(
    languages.map((code) => [code, text(record[code]) || fallback]),
  ) as Record<Language, string>;
}
// Old versions stored one headerText for both languages. Keep displaying that value
// until a newer, language-specific headerTexts object exists.
function draftOf(config: Record<string, unknown>): Draft {
  const font = fonts.find((entry) => entry === config.fontFamily);
  const headerTexts =
    typeof config.headerTexts === "object" && config.headerTexts !== null
      ? perLanguage(config.headerTexts)
      : perLanguage(null, text(config.headerText));
  return {
    accent: text(config.accent),
    fontFamily: font ?? "sans",
    headerTexts,
    logoAssetId: text(config.logoAssetId),
    logoUrl: text(config.logoUrl),
    footer: perLanguage(config.footer),
    signature: perLanguage(config.signature),
  };
}
// Empty values are left out. A logo asset is stored by its identifier; its preview
// data URL stays in temporary UI state and is never part of the design config.
function configOf(draft: Draft): Record<string, unknown> {
  const filled = (values: Record<Language, string>) =>
    Object.fromEntries(
      languages
        .filter((language) => values[language].trim())
        .map((language) => [language, values[language].trim()]),
    );
  const headerTexts = filled(draft.headerTexts);
  return {
    ...(draft.accent.trim() ? { accent: draft.accent.trim() } : {}),
    fontFamily: draft.fontFamily,
    ...(Object.keys(headerTexts).length ? { headerTexts } : {}),
    ...(draft.logoAssetId.trim() ? { logoAssetId: draft.logoAssetId.trim() } : {}),
    ...(draft.logoUrl.trim() ? { logoUrl: draft.logoUrl.trim() } : {}),
    footer: filled(draft.footer),
    signature: filled(draft.signature),
  };
}
function omitProject<T>(values: Record<string, T>, projectId: string): Record<string, T> {
  return Object.fromEntries(Object.entries(values).filter(([id]) => id !== projectId));
}
async function post(path: string, body: object): Promise<Response> {
  return fetch(`/api/v1${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

export function Designs({
  projects,
  projectId,
  locale,
}: {
  projects: { id: string; name: string }[];
  projectId: string;
  locale: string;
}) {
  const t = useTranslations();
  const zone = useZone();
  const fieldId = useId();
  const previewHeading = useRef<HTMLHeadingElement>(null);
  const draftHeading = useRef<HTMLHeadingElement>(null);
  const projectRef = useRef(projectId);
  projectRef.current = projectId;
  const [designs, setDesigns] = useState<Design[] | null>(null);
  const [designsProject, setDesignsProject] = useState<string | null>(null);
  const [failure, setFailure] = useState(false);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const draft = drafts[projectId] ?? emptyDraft;
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const dirty = Object.entries(drafts).some(
    ([id, current]) =>
      projects.some((project) => project.id === id) &&
      JSON.stringify(current) !== JSON.stringify(emptyDraft),
  );
  useSettingsLeaveGuard(dirty);
  const [prompts, setPrompts] = useState<Record<string, string>>({});
  const prompt = prompts[projectId] ?? "";
  const [generationStatus, setGenerationStatus] = useState<
    Record<string, { running: boolean; error: GenerateError | null }>
  >({});
  const [suggestions, setSuggestions] = useState<Record<string, Suggestion>>({});
  const [logoSvg, setLogoSvg] = useState<Record<string, string>>({});
  const [uploadedLogos, setUploadedLogos] = useState<Record<string, UploadedLogo[]>>({});
  const [logoUploadStatus, setLogoUploadStatus] = useState<
    Record<string, "idle" | "uploading" | "failed" | "invalid" | "tooLarge">
  >({});
  const [language, setLanguage] = useState<Language>(() => resolveLocale(locale));
  // The version shown in the preview: 0 is the built-in design, "draft" the form,
  // and "suggestion" the returned AI design before a person chooses to use it.
  const [shown, setShown] = useState<PreviewTarget>(0);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [testRuns, setTestRuns] = useState<Record<string, TestRun>>({});
  const previewRequest = useRef(0);
  const loadRequest = useRef(0);
  const generationRequest = useRef<Record<string, number>>({});
  const logoRequest = useRef<Record<string, number>>({});
  const testRequest = useRef<Record<string, number>>({});
  const load = useCallback(async () => {
    if (!projectId) return;
    const request = ++loadRequest.current;
    const response = await fetch(`/api/v1/projects/${projectId}/designs`).catch(() => null);
    const parsed = response?.ok ? z.array(designSchema).safeParse(await response.json()) : null;
    if (request !== loadRequest.current || projectRef.current !== projectId) return;
    if (parsed?.success) {
      setDesigns(parsed.data);
      setDesignsProject(projectId);
      setFailure(false);
    } else setFailure(true);
  }, [projectId]);
  useEffect(() => {
    previewRequest.current += 1;
    setDesigns(null);
    setDesignsProject(null);
    setPreview(null);
    setShown(0);
    void load();
  }, [load]);
  const active = designs?.find((design) => design.active)?.version ?? 0;
  const render = useCallback(
    async (
      which: PreviewTarget,
      forLanguage: Language,
      requestProject: string,
      current: Draft,
      suggestion?: Suggestion,
    ) => {
      const request = ++previewRequest.current;
      const body =
        which === "draft"
          ? { config: configOf(current), language: forLanguage }
          : which === "suggestion"
            ? { config: suggestion?.config ?? {}, language: forLanguage }
            : { version: which, language: forLanguage };
      const response = await post(`/projects/${requestProject}/designs/preview`, body).catch(
        () => null,
      );
      const parsed = response?.ok ? previewSchema.safeParse(await response.json()) : null;
      if (request !== previewRequest.current || projectRef.current !== requestProject) return;
      if (parsed?.success) {
        setPreview({
          ...parsed.data,
          projectId: requestProject,
          which,
          language: forLanguage,
          request,
          ...(which === "suggestion" && suggestion ? { suggestionRunId: suggestion.runId } : {}),
        });
        setFailure(false);
      } else setFailure(true);
    },
    [],
  );
  const currentSuggestion = suggestions[projectId];
  useEffect(() => {
    if (!projectId || designs === null || designsProject !== projectId) return;
    if (shown === "suggestion") {
      if (currentSuggestion)
        void render("suggestion", language, projectId, draftRef.current, currentSuggestion);
      return;
    }
    void render(shown, language, projectId, draftRef.current);
  }, [shown, language, designs, designsProject, render, projectId, currentSuggestion]);

  function setDraftForProject<K extends keyof Draft>(forProject: string, key: K, value: Draft[K]) {
    setDrafts((current) => ({
      ...current,
      [forProject]: { ...(current[forProject] ?? emptyDraft), [key]: value },
    }));
  }
  function setField<K extends keyof Draft>(key: K, value: Draft[K]) {
    setDraftForProject(projectId, key, value);
  }
  function setPromptForProject(forProject: string, value: string) {
    setPrompts((current) => ({ ...current, [forProject]: value }));
  }
  async function generate() {
    const requestProject = projectId;
    const request = (generationRequest.current[requestProject] ?? 0) + 1;
    generationRequest.current[requestProject] = request;
    const submittedPrompt = prompt;
    const submittedConfig = drafts[requestProject]
      ? emailDesignConfig.safeParse(configOf(draftRef.current))
      : undefined;
    setGenerationStatus((current) => ({
      ...current,
      [requestProject]: { running: true, error: null },
    }));
    setSuggestions((current) => omitProject(current, requestProject));
    const response = await post(`/projects/${requestProject}/designs/generate`, {
      prompt: submittedPrompt,
      ...(submittedConfig?.success ? { current: submittedConfig.data } : {}),
    }).catch(() => null);
    const body: unknown = (await response?.json().catch(() => null)) as unknown;
    if (generationRequest.current[requestProject] !== request) return;
    const parsed = response?.ok ? generatedSchema.safeParse(body) : null;
    if (!parsed?.success) {
      const bodyObject = (typeof body === "object" && body !== null ? body : {}) as Record<
        string,
        unknown
      >;
      const code = text(bodyObject.code) || text(bodyObject.error);
      const error = generationErrors[code] ?? "designGenerateFailed";
      setGenerationStatus((current) => ({
        ...current,
        [requestProject]: { running: false, error },
      }));
      return;
    }
    setSuggestions((current) => ({
      ...current,
      [requestProject]: { config: parsed.data.config, runId: parsed.data.runId },
    }));
    setGenerationStatus((current) => ({
      ...current,
      [requestProject]: { running: false, error: null },
    }));
  }
  async function uploadLogo() {
    const requestProject = projectId;
    const svg = logoSvg[requestProject]?.trim() ?? "";
    if (!svg) return;
    const request = (logoRequest.current[requestProject] ?? 0) + 1;
    logoRequest.current[requestProject] = request;
    setLogoUploadStatus((current) => ({ ...current, [requestProject]: "uploading" }));
    const response = await post(`/projects/${requestProject}/designs/logo`, { svg }).catch(
      () => null,
    );
    const body: unknown = (await response?.json().catch(() => null)) as unknown;
    if (logoRequest.current[requestProject] !== request) return;
    const parsed = response?.ok ? logoSchema.safeParse(body) : null;
    if (!parsed?.success) {
      const status =
        response?.status === 400 || response?.status === 415
          ? "invalid"
          : response?.status === 413
            ? "tooLarge"
            : "failed";
      setLogoUploadStatus((current) => ({ ...current, [requestProject]: status }));
      return;
    }
    setUploadedLogos((current) => {
      const existing = current[requestProject] ?? [];
      return {
        ...current,
        [requestProject]: [...existing.filter((logo) => logo.id !== parsed.data.id), parsed.data],
      };
    });
    setLogoUploadStatus((current) => ({ ...current, [requestProject]: "idle" }));
  }
  async function sendTest(which: number | "draft", draftSnapshot?: Draft) {
    const requestProject = projectId;
    if (testRuns[requestProject]?.status === "queued") return;
    const request = (testRequest.current[requestProject] ?? 0) + 1;
    testRequest.current[requestProject] = request;
    const forLanguage = language;
    const body =
      which === "draft"
        ? { config: configOf({ ...(draftSnapshot ?? draftRef.current) }), language: forLanguage }
        : { version: which, language: forLanguage };
    setTestRuns((current) => ({ ...current, [requestProject]: { status: "queued", code: null } }));
    const response = await post(`/projects/${requestProject}/designs/test`, body).catch(() => null);
    const id = response?.ok ? z.object({ id: z.string() }).safeParse(await response.json()) : null;
    if (testRequest.current[requestProject] !== request) return;
    if (!id?.success) {
      setTestRuns((current) => ({
        ...current,
        [requestProject]: {
          status: "failed",
          code: response?.status === 429 ? "rate_limited" : "request",
        },
      }));
      return;
    }
    for (let attempt = 0; attempt < 40; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      if (testRequest.current[requestProject] !== request) return;
      const status = await fetch(`/api/v1/test-mails/${id.data.id}`).catch(() => null);
      const parsed = status?.ok ? statusSchema.safeParse(await status.json()) : null;
      if (testRequest.current[requestProject] !== request) return;
      if (parsed?.success && parsed.data.status === "succeeded") {
        setTestRuns((current) => ({
          ...current,
          [requestProject]: { status: "sent", code: null },
        }));
        return;
      }
      if (parsed?.success && parsed.data.status === "review") {
        setTestRuns((current) => ({
          ...current,
          [requestProject]: {
            status: "failed",
            code: parsed.data.code ?? "unknown",
          },
        }));
        return;
      }
    }
    if (testRequest.current[requestProject] === request)
      setTestRuns((current) => ({
        ...current,
        [requestProject]: { status: "failed", code: "timeout" },
      }));
  }

  if (!projectId || !projects.some((project) => project.id === projectId)) return null;
  const date = (value: string) =>
    new Intl.DateTimeFormat(locale, { ...zone, dateStyle: "medium", timeStyle: "short" }).format(
      new Date(value),
    );
  const label = (version: number) =>
    version === 0 ? t("designBuiltIn") : t("designVersion", { version });
  const currentPreview =
    preview?.projectId === projectId &&
    preview.which === shown &&
    preview.language === language &&
    (shown !== "suggestion" || preview.suggestionRunId === currentSuggestion?.runId)
      ? preview
      : null;
  const rows: { version: number; createdAt: string | null; config: Record<string, unknown> }[] = [
    ...(designs ?? []).map((design) => ({
      version: design.version,
      createdAt: design.createdAt,
      config: design.config,
    })),
    { version: 0, createdAt: null, config: {} },
  ];
  const generation = generationStatus[projectId] ?? { running: false, error: null };
  const logoStatus = logoUploadStatus[projectId] ?? "idle";
  const projectTest = testRuns[projectId];
  const chooseLogo = (logo: UploadedLogo) => {
    setDrafts((current) => ({
      ...current,
      [projectId]: {
        ...(current[projectId] ?? emptyDraft),
        logoAssetId: logo.id,
        logoUrl: "",
      },
    }));
  };
  const useSuggestion = () => {
    if (!currentSuggestion || currentPreview?.which !== "suggestion") return;
    setDrafts((current) => ({
      ...current,
      [projectId]: draftOf(currentSuggestion.config),
    }));
    setShown("draft");
    draftHeading.current?.focus();
  };

  return (
    <section className="designs" aria-labelledby={`${fieldId}-title`}>
      <h3 id={`${fieldId}-title`}>{t("designsTitle")}</h3>
      {failure && (
        <p className="error" role="alert">
          {t("error")}
        </p>
      )}
      {designs === null || designsProject !== projectId ? (
        <p className="muted">{t("loading")}</p>
      ) : (
        <ul className="design-list">
          {rows.map((row) => (
            <li key={row.version}>
              <strong>{label(row.version)}</strong>
              <span>
                {row.version === active ? t("designActive") : row.createdAt && date(row.createdAt)}
              </span>
              <button
                type="button"
                className="secondary"
                aria-pressed={shown === row.version}
                aria-label={`${t("designShow")}: ${label(row.version)}`}
                onClick={() => {
                  setShown(row.version);
                }}
              >
                {t("designShow")}
              </button>
              <button
                type="button"
                className="secondary"
                aria-label={`${t("designCopy")}: ${label(row.version)}`}
                onClick={() => {
                  setDrafts((current) => ({ ...current, [projectId]: draftOf(row.config) }));
                  setShown("draft");
                }}
              >
                {t("designCopy")}
              </button>
              {row.version !== active && (
                <button
                  type="button"
                  className="secondary"
                  aria-label={`${t("designSelect")}: ${label(row.version)}`}
                  onClick={() => {
                    const requestProject = projectId;
                    void post(`/projects/${requestProject}/designs/select`, {
                      version: row.version,
                    }).then(async (response) => {
                      if (projectRef.current !== requestProject) return;
                      if (!response.ok) setFailure(true);
                      await load();
                    });
                  }}
                >
                  {t("designSelect")}
                </button>
              )}
              <button
                type="button"
                className="secondary"
                aria-label={`${t("designTest")}: ${label(row.version)}`}
                disabled={projectTest?.status === "queued"}
                onClick={() => void sendTest(row.version)}
              >
                {t("designTest")}
              </button>
            </li>
          ))}
        </ul>
      )}
      {projectTest && (
        <p className={projectTest.status === "failed" ? "error" : "muted"} role="status">
          {projectTest.status === "queued" && t("designTestQueued")}
          {projectTest.status === "sent" && t("designTestSent")}
          {projectTest.status === "failed" &&
            t("designTestFailed", { code: projectTest.code ?? "unknown" })}
        </p>
      )}
      <div className="design-preview">
        <h3 ref={previewHeading} tabIndex={-1}>
          {t("designPreview")}
          {currentPreview &&
            `: ${shown === "draft" ? t("designDraft") : shown === "suggestion" ? t("designSuggestion") : label(currentPreview.version)}`}
        </h3>
        <label htmlFor={`${fieldId}-language`}>{t("designLanguage")}</label>
        <select
          id={`${fieldId}-language`}
          value={language}
          onChange={(event) => {
            setLanguage(event.target.value as Language);
          }}
        >
          {languages.map((entry) => (
            <option key={entry} value={entry}>
              {localeNames[entry]}
            </option>
          ))}
        </select>
        {currentPreview ? (
          <>
            {/* A new frame for each answer prevents a changed srcdoc leaving a loading frame blank. */}
            <iframe
              key={currentPreview.request}
              className="design-frame"
              title={t("designPreview")}
              sandbox=""
              srcDoc={currentPreview.html}
            />
            {shown === "suggestion" && (
              <button type="button" className="primary" onClick={useSuggestion}>
                {t("designUseSuggestion")}
              </button>
            )}
            <details>
              <summary>{t("designPlainText")}</summary>
              <pre>{currentPreview.text}</pre>
            </details>
          </>
        ) : !failure ? (
          <div className="design-preview-placeholder" aria-hidden="true" />
        ) : null}
      </div>

      <section className="design-generator" aria-labelledby={`${fieldId}-generator-title`}>
        <h3 id={`${fieldId}-generator-title`}>{t("designGeneratorTitle")}</h3>
        <p className="muted">{t("designPromptHint")}</p>
        <div className="design-presets" role="group" aria-label={t("designPromptPresets")}>
          {presets.map((preset) => (
            <button
              key={preset}
              type="button"
              className="secondary"
              onClick={() => {
                setPromptForProject(projectId, t(`designPromptPreset_${preset}`));
              }}
            >
              {t(`designPreset_${preset}`)}
            </button>
          ))}
        </div>
        <label htmlFor={`${fieldId}-prompt`}>{t("designPrompt")}</label>
        <textarea
          id={`${fieldId}-prompt`}
          value={prompt}
          rows={6}
          onChange={(event) => {
            setPromptForProject(projectId, event.target.value);
          }}
        />
        <div className="design-generator-actions">
          <button
            type="button"
            className="primary"
            disabled={!prompt.trim() || generation.running}
            onClick={() => void generate()}
          >
            {generation.running ? t("designGenerating") : t("designGenerate")}
          </button>
          {currentSuggestion && (
            <button
              type="button"
              className="secondary"
              onClick={() => {
                setShown("suggestion");
                previewHeading.current?.focus();
              }}
            >
              {t("designPreviewSuggestion")}
            </button>
          )}
        </div>
        {generation.running && (
          <p className="muted" role="status">
            {t("designGenerating")}
          </p>
        )}
        {generation.error && (
          <p className="error" role="alert">
            {t(generation.error)}
          </p>
        )}
        {currentSuggestion && (
          <p className="muted" role="status">
            {t("designSuggestionReady")}
          </p>
        )}
      </section>

      <form
        className="stack"
        onSubmit={(event) => {
          event.preventDefault();
          const requestProject = projectId;
          const submitted = { ...draft };
          void post(`/projects/${requestProject}/designs`, configOf(submitted))
            .then(async (response) => {
              if (!response.ok) {
                if (projectRef.current === requestProject) setFailure(true);
                return;
              }
              setDrafts((current) => {
                if (
                  JSON.stringify(current[requestProject] ?? emptyDraft) !==
                  JSON.stringify(submitted)
                )
                  return current;
                return omitProject(current, requestProject);
              });
              if (projectRef.current !== requestProject) return;
              await load();
            })
            .catch(() => {
              if (projectRef.current === requestProject) setFailure(true);
            });
        }}
      >
        <h3 ref={draftHeading} tabIndex={-1}>
          {t("designNew")}
        </h3>
        <Group>
          <Row label={t("designAccent")}>
            {(props) => (
              <input
                {...props}
                value={draft.accent}
                placeholder="#5668e8"
                pattern="#[0-9a-fA-F]{6}"
                onChange={(event) => {
                  setField("accent", event.target.value);
                }}
              />
            )}
          </Row>
          <Row label={t("designFont")}>
            {(props) => (
              <select
                {...props}
                value={draft.fontFamily}
                onChange={(event) => {
                  setField("fontFamily", event.target.value as Draft["fontFamily"]);
                }}
              >
                {fonts.map((font) => (
                  <option key={font} value={font}>
                    {t(`designFont_${font}`)}
                  </option>
                ))}
              </select>
            )}
          </Row>
          <Row label={`${t("designHeader")} (${localeNames[language]})`}>
            {(props) => (
              <input
                {...props}
                lang={language}
                value={draft.headerTexts[language]}
                maxLength={emailDesignLimits.header}
                onChange={(event) => {
                  setField("headerTexts", { ...draft.headerTexts, [language]: event.target.value });
                }}
              />
            )}
          </Row>
          <Row label={t("designLogoUrl")}>
            {(props) => (
              <input
                {...props}
                type="url"
                value={draft.logoUrl}
                placeholder="https://"
                onChange={(event) => {
                  setDrafts((current) => ({
                    ...current,
                    [projectId]: {
                      ...(current[projectId] ?? emptyDraft),
                      logoAssetId: "",
                      logoUrl: event.target.value,
                    },
                  }));
                }}
              />
            )}
          </Row>
          <Row label={`${t("designFooter")} (${localeNames[language]})`} stacked>
            {(props) => (
              <textarea
                {...props}
                lang={language}
                value={draft.footer[language]}
                maxLength={emailDesignLimits.footer}
                rows={2}
                onChange={(event) => {
                  setField("footer", { ...draft.footer, [language]: event.target.value });
                }}
              />
            )}
          </Row>
          <Row label={`${t("designSignature")} (${localeNames[language]})`} stacked>
            {(props) => (
              <textarea
                {...props}
                lang={language}
                value={draft.signature[language]}
                maxLength={emailDesignLimits.signature}
                rows={3}
                onChange={(event) => {
                  setField("signature", { ...draft.signature, [language]: event.target.value });
                }}
              />
            )}
          </Row>
        </Group>

        <section className="design-logo-import" aria-labelledby={`${fieldId}-logo-title`}>
          <h4 id={`${fieldId}-logo-title`}>{t("designLogoUploadTitle")}</h4>
          <p className="muted">{t("designLogoUploadHint")}</p>
          <label htmlFor={`${fieldId}-logo-svg`}>{t("designLogoSvg")}</label>
          <textarea
            id={`${fieldId}-logo-svg`}
            value={logoSvg[projectId] ?? ""}
            rows={5}
            onChange={(event) => {
              setLogoSvg((current) => ({ ...current, [projectId]: event.target.value }));
            }}
          />
          <label htmlFor={`${fieldId}-logo-file`}>{t("designLogoFile")}</label>
          <input
            id={`${fieldId}-logo-file`}
            type="file"
            accept=".svg,image/svg+xml"
            onChange={(event) => {
              const file = event.target.files?.[0];
              if (!file) return;
              void file
                .text()
                .then((value) => {
                  setLogoSvg((current) => ({ ...current, [projectId]: value }));
                })
                .catch(() => {
                  setLogoUploadStatus((current) => ({ ...current, [projectId]: "invalid" }));
                });
            }}
          />
          <button
            type="button"
            className="secondary"
            disabled={!logoSvg[projectId]?.trim() || logoStatus === "uploading"}
            onClick={() => void uploadLogo()}
          >
            {logoStatus === "uploading" ? t("designLogoUploading") : t("designLogoUpload")}
          </button>
          {logoStatus === "failed" && (
            <p className="error" role="alert">
              {t("designLogoUploadFailed")}
            </p>
          )}
          {logoStatus === "invalid" && (
            <p className="error" role="alert">
              {t("designLogoInvalid")}
            </p>
          )}
          {logoStatus === "tooLarge" && (
            <p className="error" role="alert">
              {t("designLogoTooLarge")}
            </p>
          )}
          {draft.logoAssetId && (
            <div className="design-selected-logo">
              <span>{t("designLogoCurrent")}</span>
              {uploadedLogos[projectId]?.find((logo) => logo.id === draft.logoAssetId) && (
                <img
                  src={
                    uploadedLogos[projectId].find((logo) => logo.id === draft.logoAssetId)?.preview
                  }
                  alt={t("designLogoPreviewAlt")}
                />
              )}
              <button
                type="button"
                className="secondary"
                onClick={() => {
                  setDrafts((current) => ({
                    ...current,
                    [projectId]: {
                      ...(current[projectId] ?? emptyDraft),
                      logoAssetId: "",
                      logoUrl: "",
                    },
                  }));
                }}
              >
                {t("designLogoRemove")}
              </button>
            </div>
          )}
          {(uploadedLogos[projectId] ?? []).length > 0 && (
            <ul className="design-logo-options">
              {(uploadedLogos[projectId] ?? []).map((logo) => (
                <li key={logo.id}>
                  <img src={logo.preview} alt={t("designLogoPreviewAlt")} />
                  <button
                    type="button"
                    className="secondary"
                    aria-pressed={draft.logoAssetId === logo.id}
                    onClick={() => {
                      chooseLogo(logo);
                    }}
                  >
                    {draft.logoAssetId === logo.id ? t("designLogoSelected") : t("designLogoUse")}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>

        <Actions>
          <button
            type="button"
            className="secondary"
            onClick={() => {
              if (shown === "draft") void render("draft", language, projectId, draftRef.current);
              else setShown("draft");
            }}
          >
            {t("designPreviewDraft")}
          </button>
          <button
            type="button"
            className="secondary"
            disabled={projectTest?.status === "queued"}
            onClick={() => void sendTest("draft", { ...draft })}
          >
            {t("designTestDraft")}
          </button>
          <button className="primary" type="submit">
            {t("designCreate")}
          </button>
        </Actions>
      </form>
    </section>
  );
}
