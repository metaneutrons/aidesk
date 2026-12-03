"use client";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { z } from "zod";
import { deletionEligibility } from "../domain/project-exports";
import { Actions, Group, Row } from "./form";
import { SettingsLoadState, type LoadProblem } from "./settings-resource";
import { useZone } from "./time-zone";
// The life of the projects: a project that a person manages is archived here, and an archived project is restored.
// An archived project keeps its data and is read-only: it takes no mail and is left out of the lists.
const archivedSchema = z.object({
  id: z.string(),
  name: z.string(),
  archivedAt: z.string(),
  deletionEligibility: deletionEligibility.optional(),
});
const exportSchema = z.object({
  id: z.string(),
  digest: z.string(),
  bytes: z.number(),
  counts: z.record(z.string(), z.number()),
  complete: z.boolean(),
  createdAt: z.string(),
});
type Export = z.infer<typeof exportSchema>;
type Message =
  "archived" | "restored" | "exported" | "deleted" | "tooLarge" | "needsExport" | "error";
export function ProjectLifecycle({
  manageable,
  locale,
  owner,
}: {
  manageable: { id: string; name: string }[];
  locale: string;
  owner: boolean;
}) {
  const t = useTranslations();
  const zone = useZone();
  const router = useRouter();
  const titleId = useId();
  const [archived, setArchived] = useState<z.infer<typeof archivedSchema>[] | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [exports, setExports] = useState<Record<string, Export[] | LoadProblem>>({});
  const [problem, setProblem] = useState<LoadProblem>(null);
  const request = useRef(0);
  const [typed, setTyped] = useState<Record<string, string>>({});
  const [message, setMessage] = useState<{ text: Message; name: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    const version = ++request.current;
    const response = await fetch("/api/v1/projects?archived=only").catch(() => null);
    const parsed = response?.ok
      ? z.array(archivedSchema).safeParse(await response.json().catch(() => null))
      : null;
    if (version !== request.current) return;
    if (!parsed?.success) {
      setProblem(response?.status === 403 ? "denied" : "error");
      return;
    }
    setProblem(null);
    setArchived(parsed.data);
    const found: Record<string, Export[] | LoadProblem> = {};
    for (const project of parsed.data) {
      const listed = await fetch(`/api/v1/projects/${project.id}/exports`).catch(() => null);
      if (version !== request.current) return;
      const list = listed?.ok
        ? z.array(exportSchema).safeParse(await listed.json().catch(() => null))
        : null;
      found[project.id] = list?.success ? list.data : listed?.status === 403 ? "denied" : "error";
    }
    if (version === request.current) setExports(found);
  }, []);
  useEffect(() => {
    void load();
    return () => {
      request.current++;
    };
  }, [load]);
  async function send(
    id: string,
    name: string,
    action: "archive" | "restore" | "exports" | "delete",
    body: unknown = {},
  ) {
    setBusy(true);
    setMessage(null);
    const response = await fetch(`/api/v1/projects/${id}/${action}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }).catch(() => null);
    const code =
      response && !response.ok
        ? ((await response.json().catch(() => null)) as { error?: string } | null)?.error
        : undefined;
    const done = {
      archive: "archived",
      restore: "restored",
      exports: "exported",
      delete: "deleted",
    } as const;
    setMessage({
      text: response?.ok
        ? done[action]
        : code === "project_export_too_large"
          ? "tooLarge"
          : code === "export_required"
            ? "needsExport"
            : "error",
      name,
    });
    setConfirming(null);
    await load();
    router.refresh();
    setBusy(false);
  }
  // A project that was just archived leaves the list of the managed ones in the same render in which it appears
  // under the archived ones. The parent reloads its projects later, and a row that disappears then shifts the page.
  const archivedIds = new Set((archived ?? []).map((project) => project.id));
  const active = manageable.filter((project) => !archivedIds.has(project.id));
  if (archived === null || problem)
    return <SettingsLoadState title={t("projectLifecycleTitle")} problem={problem} retry={load} />;
  const when = new Intl.DateTimeFormat(locale, { ...zone, dateStyle: "medium" });
  return (
    <section className="connections project-lifecycle" aria-labelledby={`${titleId}-title`}>
      <h3 id={`${titleId}-title`}>{t("projectLifecycleTitle")}</h3>
      <p className="muted">{t("projectLifecycleHint")}</p>
      {active.length > 0 && (
        <ul className="connection-list">
          {active.map((project) => (
            <li key={project.id}>
              <strong>{project.name}</strong>
              <span className="connection-actions">
                {confirming === project.id ? (
                  <>
                    <span className="attention">{t("projectArchiveAsk")}</span>
                    <button
                      type="button"
                      className="primary"
                      disabled={busy}
                      onClick={() => {
                        void send(project.id, project.name, "archive");
                      }}
                    >
                      {t("projectArchiveConfirm", { name: project.name })}
                    </button>
                    <button
                      type="button"
                      className="secondary"
                      onClick={() => {
                        setConfirming(null);
                      }}
                    >
                      {t("projectArchiveCancel")}
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className="secondary"
                    disabled={busy}
                    onClick={() => {
                      setConfirming(project.id);
                    }}
                  >
                    {t("projectArchive", { name: project.name })}
                  </button>
                )}
              </span>
            </li>
          ))}
        </ul>
      )}
      {archived.length > 0 && (
        <>
          <h4>{t("projectArchivedTitle")}</h4>
          <ul className="connection-list">
            {archived.map((project) => {
              const listed = exports[project.id];
              const projectExports = Array.isArray(listed) ? listed : [];
              const latestExport = projectExports[0];
              const deletionExport = projectExports.find(
                (made) => made.id === project.deletionEligibility?.exportId,
              );
              const latestDiffersFromDeletion =
                deletionExport && deletionExport.id !== latestExport?.id;
              return (
                <li key={project.id}>
                  <span>
                    <strong>{project.name}</strong>{" "}
                    <span className="muted">
                      {t("projectArchivedSince", {
                        date: when.format(new Date(project.archivedAt)),
                      })}
                    </span>
                  </span>
                  <span className="connection-actions">
                    <button
                      type="button"
                      className="secondary"
                      disabled={busy}
                      onClick={() => {
                        void send(project.id, project.name, "restore");
                      }}
                    >
                      {t("projectRestore", { name: project.name })}
                    </button>
                    <button
                      type="button"
                      className="secondary"
                      disabled={busy}
                      onClick={() => {
                        void send(project.id, project.name, "exports");
                      }}
                    >
                      {t("projectExport", { name: project.name })}
                    </button>
                  </span>
                  {typeof listed === "string" && (
                    <SettingsLoadState
                      title={t("projectExport", { name: project.name })}
                      problem={listed}
                      retry={load}
                    />
                  )}
                  {latestExport && (
                    <small key={latestExport.id} className="project-export muted">
                      {t("projectExportLatest", {
                        date: when.format(new Date(latestExport.createdAt)),
                        size: (latestExport.bytes / 1024 / 1024).toFixed(1),
                        digest: latestExport.digest.slice(0, 16),
                      })}{" "}
                      {!latestExport.complete && (
                        <span>
                          {t("projectExportIncomplete", {
                            count: latestExport.counts.missingObjects ?? 0,
                          })}{" "}
                        </span>
                      )}
                      <a
                        href={`/api/v1/projects/${project.id}/exports/${latestExport.id}`}
                        download
                      >
                        {t("projectExportDownload", { name: project.name })}
                      </a>
                    </small>
                  )}
                  {latestDiffersFromDeletion && (
                    <small key={deletionExport.id} className="project-export muted">
                      {t("projectExportDeletionReady", {
                        date: when.format(new Date(deletionExport.createdAt)),
                        digest: deletionExport.digest.slice(0, 16),
                      })}{" "}
                      <a
                        href={`/api/v1/projects/${project.id}/exports/${deletionExport.id}`}
                        download
                      >
                        {t("projectExportDownload", { name: project.name })}
                      </a>
                    </small>
                  )}
                  {owner && (
                    <form
                      className="project-delete stack"
                      onSubmit={(event) => {
                        event.preventDefault();
                        const exportId = project.deletionEligibility?.exportId;
                        if (exportId)
                          void send(project.id, project.name, "delete", {
                            confirmName: typed[project.id] ?? "",
                            exportId,
                          });
                      }}
                    >
                      <Group>
                        <Row label={t("projectDeleteType", { name: project.name })}>
                          {(props) => (
                            <input
                              {...props}
                              type="text"
                              autoComplete="off"
                              value={typed[project.id] ?? ""}
                              onChange={(event) => {
                                setTyped({ ...typed, [project.id]: event.target.value });
                              }}
                            />
                          )}
                        </Row>
                      </Group>
                      {!project.deletionEligibility?.eligible &&
                        project.deletionEligibility?.reason && (
                          <p className="muted" role="status">
                            {t(`projectDeleteGate_${project.deletionEligibility.reason}`)}
                          </p>
                        )}
                      <Actions>
                        <button
                          type="submit"
                          className="secondary danger"
                          disabled={
                            busy ||
                            !deletionExport ||
                            (typed[project.id] ?? "") !== project.name ||
                            !project.deletionEligibility?.eligible ||
                            !project.deletionEligibility.exportId
                          }
                        >
                          {t("projectDelete", { name: project.name })}
                        </button>
                      </Actions>
                    </form>
                  )}
                </li>
              );
            })}
          </ul>
        </>
      )}
      {message && (
        <p className={message.text === "error" ? "error" : "muted"} role="status">
          {t(`projectMessage_${message.text}`, { name: message.name })}
        </p>
      )}
    </section>
  );
}
