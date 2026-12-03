"use client";
import { SettingsLoadState, type LoadProblem } from "./settings-resource";
import { useCallback, useEffect, useId, useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { Actions, Group, Row } from "./form";
import {
  limitBounds,
  limitDefaults,
  limitKeys,
  limitsOutput,
  type LimitKey,
} from "../domain/limits";
// The limits of the whole installation, for an owner: files at intake and in the portal, how long a
// session and a link to the customer page last. A change applies to what comes after it; the page says so
// next to the fields where it matters.
type Values = Record<LimitKey, number>;
const label = (key: LimitKey) => `limit_${key}` as const;
export function Limits() {
  const t = useTranslations();
  const router = useRouter();
  const titleId = useId();
  const [loadProblem, setLoadProblem] = useState<LoadProblem>(null);
  const [stored, setStored] = useState<Values | null>(null);
  const [draft, setDraft] = useState<Partial<Record<LimitKey, string>>>({});
  const [message, setMessage] = useState<"saved" | "error" | null>(null);
  const load = useCallback(async (current: () => boolean = () => true) => {
    const response = await fetch("/api/v1/workspace/limits").catch(() => null);
    const parsed = response?.ok
      ? limitsOutput.safeParse(await response.json().catch(() => null))
      : null;
    if (current())
      setLoadProblem(parsed?.success ? null : response?.status === 403 ? "denied" : "error");
    if (parsed?.success && current()) {
      setStored(parsed.data);
      setDraft({});
    }
  }, []);
  // In development React runs the effect twice, and the answer of the first run arrives after a person has begun to
  // type; it is dropped, so that it does not take away what was typed.
  useEffect(() => {
    let current = true;
    void load(() => current);
    return () => {
      current = false;
    };
  }, [load]);
  if (!stored || loadProblem)
    return (
      <SettingsLoadState title={t("limitsTitle")} problem={loadProblem} retry={() => void load()} />
    );
  const shown = (key: LimitKey) => draft[key] ?? String(stored[key]);
  const parsed = (key: LimitKey): number | null => {
    const value = Number(shown(key));
    const [low, high] = limitBounds[key];
    return shown(key).trim() !== "" && Number.isInteger(value) && value >= low && value <= high
      ? value
      : null;
  };
  const changed = limitKeys.filter((key) => parsed(key) !== null && parsed(key) !== stored[key]);
  const invalid = limitKeys.some((key) => parsed(key) === null);
  async function save(values: Partial<Values>) {
    setMessage(null);
    const response = await fetch("/api/v1/workspace/limits", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(values),
    }).catch(() => null);
    setMessage(response?.ok ? "saved" : "error");
    await load();
    router.refresh();
  }
  return (
    <section className="connections limits" aria-labelledby={`${titleId}-title`}>
      <h3 id={`${titleId}-title`}>{t("limitsTitle")}</h3>
      <p className="muted">{t("limitsHint")}</p>
      <form
        className="stack"
        onSubmit={(event) => {
          event.preventDefault();
          void save(Object.fromEntries(changed.map((key) => [key, parsed(key)])));
        }}
      >
        <Group>
          {limitKeys.map((key) => (
            <Row
              key={key}
              label={t(label(key))}
              hint={`${t("limitRange", {
                low: limitBounds[key][0],
                high: limitBounds[key][1],
                standard: limitDefaults[key],
              })} ${t(`limit_${key}_note`)}`}
            >
              {(props) => (
                <input
                  {...props}
                  type="number"
                  inputMode="numeric"
                  min={limitBounds[key][0]}
                  max={limitBounds[key][1]}
                  step={1}
                  value={shown(key)}
                  aria-invalid={parsed(key) === null}
                  onChange={(event) => {
                    setDraft({ ...draft, [key]: event.target.value });
                  }}
                />
              )}
            </Row>
          ))}
        </Group>
        <Actions
          status={
            message && (
              <span className={message === "error" ? "error" : undefined}>
                {t(message === "error" ? "limitsError" : "limitsSaved")}
              </span>
            )
          }
        >
          <button
            type="button"
            className="secondary"
            onClick={() => {
              void save(limitDefaults);
            }}
          >
            {t("limitsStandard")}
          </button>
          <button type="submit" className="primary" disabled={changed.length === 0 || invalid}>
            {t("limitsSave")}
          </button>
        </Actions>
      </form>
    </section>
  );
}
