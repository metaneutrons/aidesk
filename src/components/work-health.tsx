"use client";
import { useCallback, useEffect, useId, useState } from "react";
import { useTranslations } from "next-intl";
import { z } from "zod";
import { workHealth, type workIncident } from "../domain/work-health";
import { Group } from "./form";
// The work that needs a person (see domain/work-health.ts): per project the counts, the incidents grouped by kind and
// cause, and the connections that fail. A failed or hanging job is run again from here; one that may already have
// reached the customer only after the person has said that it may arrive twice.
type Health = z.infer<typeof workHealth>;
type Incident = z.infer<typeof workIncident>;
const countKeys = [
  "unprocessedMail",
  "failedReplies",
  "failingConnections",
  "stuck",
  "backlog",
  "review",
  "uncertain",
] as const;
const statusText = {
  ok: "workOk",
  attention: "workAttention",
  urgent: "workUrgent",
} as const satisfies Record<Health["status"], string>;
// How long the oldest of a count has waited, where the health says it.
const oldestOf = (project: Health["projects"][number], key: (typeof countKeys)[number]) =>
  key === "backlog"
    ? project.oldestBacklogSeconds
    : key === "unprocessedMail"
      ? project.oldestUnprocessedMailSeconds
      : null;
export function WorkHealthPanel({ locale }: { locale: string }) {
  const t = useTranslations();
  const titleId = useId();
  const [health, setHealth] = useState<Health | null>(null);
  const [failed, setFailed] = useState(false);
  const load = useCallback(async () => {
    setFailed(false);
    const response = await fetch("/api/v1/operations/work").catch(() => null);
    const parsed = response?.ok ? workHealth.safeParse(await response.json()) : null;
    if (parsed?.success) setHealth(parsed.data);
    else setFailed(true);
  }, []);
  useEffect(() => {
    let current = true;
    void fetch("/api/v1/operations/work")
      .then(async (response) => {
        const parsed = response.ok ? workHealth.safeParse(await response.json()) : null;
        if (!current) return;
        if (parsed?.success) setHealth(parsed.data);
        else setFailed(true);
      })
      .catch(() => {
        if (current) setFailed(true);
      });
    return () => {
      current = false;
    };
  }, []);
  const time = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });
  return (
    <section className="connections work-health" aria-labelledby={`${titleId}-title`}>
      <h3 id={`${titleId}-title`}>{t("topicWork")}</h3>
      <p className="muted">{t("workHint")}</p>
      {failed && (
        <p className="error" role="alert">
          {t("workLoadFailed")}
        </p>
      )}
      {health && (
        <>
          <p role="status" className={`work-${health.status}`}>
            {t(statusText[health.status])}{" "}
            <span className="muted">
              {t("workCheckedAt", { time: time.format(new Date(health.checkedAt)) })}
            </span>
          </p>
          {health.isolated && <p className="urgent-text">{t("workIsolated")}</p>}
          {health.outgoingPaused && <p className="urgent-text">{t("workOutgoingPaused")}</p>}
          {health.projects.length === 0 && <p className="muted">{t("workNoProjects")}</p>}
          {health.projects.map((project) => {
            const counted = countKeys.filter((key) => project.counts[key] > 0);
            return (
              <Group
                key={project.projectId}
                title={project.name}
                note={project.level === "urgent" ? t("workProjectUrgent") : undefined}
              >
                {counted.length === 0 ? (
                  <div className="row">
                    <div className="row-label">{t("workProjectOk")}</div>
                  </div>
                ) : (
                  counted.map((key) => (
                    <div className="row" key={key}>
                      <div className="row-label">
                        {t(`workCount_${key}`)}
                        {oldestOf(project, key) !== null && (
                          <small className="row-hint">
                            {t("workOldest", {
                              minutes: Math.round((oldestOf(project, key) ?? 0) / 60),
                            })}
                          </small>
                        )}
                      </div>
                      <div className="row-control">{project.counts[key]}</div>
                    </div>
                  ))
                )}
                {project.failingConnections.map((connection) => (
                  <div className="row" key={connection.id}>
                    <div className="row-label">
                      {connection.name}
                      <small className="row-hint">
                        {t("workConnectionSince", {
                          kind: connection.kind,
                          time: time.format(new Date(connection.since)),
                        })}
                      </small>
                    </div>
                    <div className="row-control">
                      <code>{connection.code ?? "—"}</code>
                    </div>
                  </div>
                ))}
                {project.incidents.map((incident) => (
                  <IncidentRow
                    key={`${incident.kind}:${incident.type}:${incident.code ?? ""}`}
                    incident={incident}
                    time={time}
                    onResumed={load}
                  />
                ))}
              </Group>
            );
          })}
          <button type="button" className="secondary" onClick={() => void load()}>
            {t("workRefresh")}
          </button>
        </>
      )}
    </section>
  );
}
function IncidentRow({
  incident,
  time,
  onResumed,
}: {
  incident: Incident;
  time: Intl.DateTimeFormat;
  onResumed: () => Promise<void>;
}) {
  const t = useTranslations();
  const consentId = useId();
  const [accepted, setAccepted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<"done" | "partial" | null>(null);
  const uncertain = incident.kind === "uncertain";
  async function resume() {
    setBusy(true);
    setOutcome(null);
    let resumed = 0;
    for (const id of incident.jobIds) {
      const response = await fetch(`/api/v1/operations/jobs/${id}/resume`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(uncertain ? { acceptDuplicate: true } : {}),
      }).catch(() => null);
      if (response?.ok) resumed += 1;
    }
    setOutcome(resumed === incident.jobIds.length ? "done" : "partial");
    setBusy(false);
    setAccepted(false);
    await onResumed();
  }
  return (
    <div className="row stacked work-incident">
      <div className="row-label">
        {t(`workIncident_${incident.kind}`, { count: incident.count })}
        <small className="row-hint">
          <code>{incident.type}</code>
          {incident.code && (
            <>
              {" "}
              <code>{incident.code}</code>
            </>
          )}{" "}
          {t("workIncidentLast", { time: time.format(new Date(incident.lastAt)) })}
        </small>
        <small className="row-hint">
          {t("workIncidentJobs")} {incident.jobIds.join(", ")}
        </small>
      </div>
      <div className="row-control">
        {incident.resumable ? (
          <>
            {uncertain && (
              <label className="work-consent" htmlFor={consentId}>
                <input
                  id={consentId}
                  type="checkbox"
                  checked={accepted}
                  onChange={(event) => {
                    setAccepted(event.target.checked);
                  }}
                />
                {t("workAcceptDuplicate")}
              </label>
            )}
            <button
              type="button"
              className="secondary"
              disabled={busy || (uncertain && !accepted)}
              onClick={() => void resume()}
            >
              {t("workResume", { count: incident.jobIds.length })}
            </button>
            {outcome && (
              <span role="status" className={outcome === "done" ? "muted" : "error"}>
                {t(outcome === "done" ? "workResumed" : "workResumeFailed")}
              </span>
            )}
          </>
        ) : (
          <span className="muted">{t("workNotResumable")}</span>
        )}
      </div>
    </div>
  );
}
