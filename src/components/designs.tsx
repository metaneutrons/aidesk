"use client";
import { Fragment, useCallback, useEffect, useId, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { z } from "zod";
import { Actions, Group, Row } from "./form";
import { useZone } from "./time-zone";
import { useSettingsLeaveGuard } from "./settings-leave-guard";
const designSchema = z.object({
  version: z.number(),
  active: z.boolean(),
  config: z.record(z.string(), z.unknown()),
  createdAt: z.string(),
});
type Design = z.infer<typeof designSchema>;
const previewSchema = z.object({ version: z.number(), html: z.string(), text: z.string() });
const statusSchema = z.object({ status: z.string(), code: z.string().nullable() });
type Language = "en" | "de";
interface Draft {
  accent: string;
  fontFamily: "sans" | "serif" | "mono";
  headerText: string;
  logoUrl: string;
  footer: Record<Language, string>;
  signature: Record<Language, string>;
}
const emptyDraft: Draft = {
  accent: "",
  fontFamily: "sans",
  headerText: "",
  logoUrl: "",
  footer: { en: "", de: "" },
  signature: { en: "", de: "" },
};
const fonts: Draft["fontFamily"][] = ["sans", "serif", "mono"];
const languages: Language[] = ["en", "de"];
function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}
function perLanguage(value: unknown): Record<Language, string> {
  const record = (typeof value === "object" && value !== null ? value : {}) as Record<
    string,
    unknown
  >;
  return { en: text(record.en), de: text(record.de) };
}
// The form starts from the settings of an existing version.
function draftOf(config: Record<string, unknown>): Draft {
  const font = fonts.find((entry) => entry === config.fontFamily);
  return {
    accent: text(config.accent),
    fontFamily: font ?? "sans",
    headerText: text(config.headerText),
    logoUrl: text(config.logoUrl),
    footer: perLanguage(config.footer),
    signature: perLanguage(config.signature),
  };
}
// Empty fields are left out, so the stored version only holds what was set.
function configOf(draft: Draft): Record<string, unknown> {
  const filled = (values: Record<Language, string>) =>
    Object.fromEntries(languages.filter((l) => values[l].trim()).map((l) => [l, values[l].trim()]));
  return {
    ...(draft.accent ? { accent: draft.accent } : {}),
    fontFamily: draft.fontFamily,
    ...(draft.headerText.trim() ? { headerText: draft.headerText.trim() } : {}),
    ...(draft.logoUrl.trim() ? { logoUrl: draft.logoUrl.trim() } : {}),
    footer: filled(draft.footer),
    signature: filled(draft.signature),
  };
}
function omitProjectDraft(drafts: Record<string, Draft>, projectId: string): Record<string, Draft> {
  return Object.fromEntries(Object.entries(drafts).filter(([id]) => id !== projectId));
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
  locale,
}: {
  projects: { id: string; name: string }[];
  locale: string;
}) {
  const t = useTranslations();
  const zone = useZone();
  const fieldId = useId();
  // The list of projects arrives after the first render, so the choice is
  // kept apart and falls back to the first project.
  const [chosen, setChosen] = useState("");
  const projectId = projects.some((project) => project.id === chosen)
    ? chosen
    : (projects[0]?.id ?? "");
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
  const [language, setLanguage] = useState<Language>("en");
  // The version shown in the preview: 0 is the built-in design, "draft" the form.
  const [shown, setShown] = useState<number | "draft">(0);
  const [preview, setPreview] = useState<{
    projectId: string;
    which: number | "draft";
    language: Language;
    version: number;
    html: string;
    text: string;
    request: number;
  } | null>(null);
  const [test, setTest] = useState<"idle" | "queued" | "sent" | "failed">("idle");
  const [testCode, setTestCode] = useState<string | null>(null);
  const [testProject, setTestProject] = useState<string | null>(null);
  // Only the newest request may apply its answer.
  const previewRequest = useRef(0);
  const loadRequest = useRef(0);
  const testRequest = useRef(0);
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
    testRequest.current += 1;
    setDesigns(null);
    setDesignsProject(null);
    setPreview(null);
    setShown(0);
    setTest("idle");
    setTestCode(null);
    setTestProject(null);
    void load();
  }, [load]);
  const active = designs?.find((design) => design.active)?.version ?? 0;
  const render = useCallback(
    async (which: number | "draft", forLanguage: Language, current: Draft) => {
      const request = ++previewRequest.current;
      const requestProject = projectId;
      const body =
        which === "draft"
          ? { config: configOf(current), language: forLanguage }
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
        });
        setFailure(false);
      } else setFailure(true);
    },
    [projectId],
  );
  useEffect(() => {
    if (!projectId || designs === null || designsProject !== projectId) return;
    void render(shown, language, draftRef.current);
    // The draft is previewed on request or on a language change, not on each keystroke.
  }, [shown, language, designs, designsProject, render]);
  async function sendTest(version: number) {
    const request = ++testRequest.current;
    const requestProject = projectId;
    setTestProject(requestProject);
    setTest("queued");
    setTestCode(null);
    const response = await post(`/projects/${requestProject}/designs/test`, {
      version,
      language,
    }).catch(() => null);
    const id = response?.ok ? z.object({ id: z.string() }).safeParse(await response.json()) : null;
    if (!id?.success) {
      if (request !== testRequest.current || projectRef.current !== requestProject) return;
      setTest("failed");
      setTestCode(response?.status === 429 ? "rate_limited" : "request");
      return;
    }
    for (let attempt = 0; attempt < 40; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      if (request !== testRequest.current || projectRef.current !== requestProject) return;
      const status = await fetch(`/api/v1/test-mails/${id.data.id}`).catch(() => null);
      const parsed = status?.ok ? statusSchema.safeParse(await status.json()) : null;
      if (request !== testRequest.current || projectRef.current !== requestProject) return;
      if (parsed?.success && parsed.data.status === "succeeded") {
        setTest("sent");
        return;
      }
      if (parsed?.success && parsed.data.status === "review") {
        setTest("failed");
        setTestCode(parsed.data.code ?? "unknown");
        return;
      }
    }
    setTest("failed");
    setTestCode("timeout");
  }
  if (projects.length === 0) return null;
  const date = (value: string) =>
    new Intl.DateTimeFormat(locale, { ...zone, dateStyle: "medium", timeStyle: "short" }).format(
      new Date(value),
    );
  const label = (version: number) =>
    version === 0 ? t("designBuiltIn") : t("designVersion", { version });
  const setField = <K extends keyof Draft>(key: K, value: Draft[K]) => {
    setDrafts((current) => ({
      ...current,
      [projectId]: { ...(current[projectId] ?? emptyDraft), [key]: value },
    }));
  };
  const currentPreview =
    preview?.projectId === projectId && preview.which === shown && preview.language === language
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
  return (
    <section className="designs" aria-labelledby={`${fieldId}-title`}>
      <h3 id={`${fieldId}-title`}>{t("designsTitle")}</h3>
      {failure && (
        <p className="error" role="alert">
          {t("error")}
        </p>
      )}
      {projects.length > 1 && (
        <>
          <label htmlFor={`${fieldId}-project`}>{t("designProject")}</label>
          <select
            id={`${fieldId}-project`}
            value={projectId}
            onChange={(event) => {
              setChosen(event.target.value);
              setFailure(false);
            }}
          >
            {projects.map((project) => (
              <option key={project.id} value={project.id}>
                {project.name}
              </option>
            ))}
          </select>
        </>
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
                  setDrafts((current) => ({
                    ...current,
                    [projectId]: draftOf(row.config),
                  }));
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
                disabled={test === "queued"}
                onClick={() => {
                  void sendTest(row.version);
                }}
              >
                {t("designTest")}
              </button>
            </li>
          ))}
        </ul>
      )}
      {test !== "idle" && testProject === projectId && (
        <p className={test === "failed" ? "error" : "muted"} role="status">
          {test === "queued" && t("designTestQueued")}
          {test === "sent" && t("designTestSent")}
          {test === "failed" && t("designTestFailed", { code: testCode ?? "unknown" })}
        </p>
      )}
      <div className="design-preview">
        <h3>
          {t("designPreview")}
          {currentPreview &&
            `: ${shown === "draft" ? t("designDraft") : label(currentPreview.version)}`}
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
              {entry === "en" ? "English" : "Deutsch"}
            </option>
          ))}
        </select>
        {currentPreview && (
          <>
            {/* A new frame for each answer: a changed srcdoc on a frame that still loads can leave it blank. */}
            <iframe
              key={currentPreview.request}
              className="design-frame"
              title={t("designPreview")}
              sandbox=""
              srcDoc={currentPreview.html}
            />
            <details>
              <summary>{t("designPlainText")}</summary>
              <pre>{currentPreview.text}</pre>
            </details>
          </>
        )}
      </div>
      <form
        className="stack"
        onSubmit={(event) => {
          event.preventDefault();
          const requestProject = projectId;
          const submitted = draft;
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
                return omitProjectDraft(current, requestProject);
              });
              if (projectRef.current !== requestProject) return;
              await load();
            })
            .catch(() => {
              if (projectRef.current === requestProject) setFailure(true);
            });
        }}
      >
        <h3>{t("designNew")}</h3>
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
          <Row label={t("designHeader")}>
            {(props) => (
              <input
                {...props}
                value={draft.headerText}
                maxLength={100}
                onChange={(event) => {
                  setField("headerText", event.target.value);
                }}
              />
            )}
          </Row>
          <Row label={t("designLogo")}>
            {(props) => (
              <input
                {...props}
                type="url"
                value={draft.logoUrl}
                placeholder="https://"
                onChange={(event) => {
                  setField("logoUrl", event.target.value);
                }}
              />
            )}
          </Row>
          {languages.map((entry) => (
            <Fragment key={entry}>
              <Row
                label={`${t("designFooter")} (${entry === "en" ? "English" : "Deutsch"})`}
                stacked
              >
                {(props) => (
                  <textarea
                    {...props}
                    value={draft.footer[entry]}
                    maxLength={500}
                    rows={2}
                    onChange={(event) => {
                      setField("footer", { ...draft.footer, [entry]: event.target.value });
                    }}
                  />
                )}
              </Row>
              <Row
                label={`${t("designSignature")} (${entry === "en" ? "English" : "Deutsch"})`}
                stacked
              >
                {(props) => (
                  <textarea
                    {...props}
                    value={draft.signature[entry]}
                    maxLength={1000}
                    rows={3}
                    onChange={(event) => {
                      setField("signature", { ...draft.signature, [entry]: event.target.value });
                    }}
                  />
                )}
              </Row>
            </Fragment>
          ))}
        </Group>
        <Actions>
          <button
            type="button"
            className="secondary"
            onClick={() => {
              if (shown === "draft") void render("draft", language, draftRef.current);
              else setShown("draft");
            }}
          >
            {t("designPreviewDraft")}
          </button>
          <button className="primary" type="submit">
            {t("designCreate")}
          </button>
        </Actions>
      </form>
    </section>
  );
}
