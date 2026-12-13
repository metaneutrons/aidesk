"use client";
import {
  locales,
  localeNames as languageNames,
  resolveLocale,
  type Locale as Lang,
} from "../domain/locale";
import { useCallback, useId, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { z } from "zod";
import { Disclosure, Group, Row } from "./form";
import { SettingsLoadState, useSettingsResource } from "./settings-resource";
import { useSettingsLeaveGuard } from "./settings-leave-guard";
// The wording a project sets for itself: the acknowledgement, the line before
// the ticket link and the texts of the customer page. Each text has built-in
// wording in each supported language; saving sets the project's own, and returning
// to the built-in wording is a change too (a new version).
type DescriptionKey = Extract<keyof typeof import("../i18n/en.json"), `projectText_${string}`>;
const language = z.object({ default: z.string(), own: z.string().nullable(), version: z.number() });
const entrySchema = z.object({
  key: z.string(),
  description: z.string(),
  placeholders: z.array(z.string()),
  required: z.array(z.string()),
  languages: z.record(z.enum(locales), language),
});
type Entry = z.infer<typeof entrySchema>;
const entriesSchema = z.array(entrySchema);

type Message = "textApplied" | "textProposed" | "configStale" | "error";

function omitDraft(drafts: Record<string, string>, id: string): Record<string, string> {
  return Object.fromEntries(Object.entries(drafts).filter(([key]) => key !== id));
}
export function Texts({
  projectId,
  name,
  canWrite,
}: {
  projectId: string;
  name: string;
  canWrite: boolean;
}) {
  const t = useTranslations();
  const router = useRouter();
  const titleId = useId();
  const resource = useSettingsResource(`/api/v1/projects/${projectId}/texts`, entriesSchema);
  const entries = resource.data;
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const draftsRef = useRef(drafts);
  draftsRef.current = drafts;
  const [message, setMessage] = useState<Message | null>(null);
  // The text that is being translated, and why a suggestion could not be made.
  const [working, setWorking] = useState<string | null>(null);
  const initialLanguage = resolveLocale(useLocale());
  const [sources, setSources] = useState<Record<string, Lang>>({});
  const [shownLanguage, setShownLanguage] = useState<Record<string, Lang>>({});
  const [suggestFailed, setSuggestFailed] = useState<string | null>(null);
  const dirty = Boolean(
    entries?.some((entry) =>
      locales.some((lang) => {
        const id = `${entry.key}:${lang}`;
        return (
          drafts[id] !== undefined &&
          drafts[id] !== (entry.languages[lang].own ?? entry.languages[lang].default)
        );
      }),
    ),
  );
  useSettingsLeaveGuard(dirty);

  const updateDraft = useCallback((entry: Entry, lang: Lang, value: string) => {
    const id = `${entry.key}:${lang}`;
    const baseline = entry.languages[lang].own ?? entry.languages[lang].default;
    setDrafts((current) => {
      if (value === baseline) {
        if (current[id] === undefined) return current;
        return omitDraft(current, id);
      }
      return { ...current, [id]: value };
    });
  }, []);
  async function write(entry: Entry, lang: Lang, text: string | null) {
    const id = `${entry.key}:${lang}`;
    const submittedDraft = draftsRef.current[id];
    setMessage(null);
    const response = await fetch(`/api/v1/projects/${projectId}/texts/${entry.key}/${lang}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        text,
        expectedVersion: entry.languages[lang].version,
        idempotencyKey: crypto.randomUUID(),
      }),
    }).catch(() => null);
    if (!response?.ok) {
      setMessage(response?.status === 409 ? "configStale" : "error");
      if (response?.status === 409) void resource.load();
      return;
    }
    setMessage(response.status === 202 ? "textProposed" : "textApplied");
    setDrafts((current) => {
      if (current[id] !== submittedDraft) return current;
      return omitDraft(current, id);
    });
    await resource.load();
    router.refresh();
  }
  // The wording in the other language as a suggestion in the field, to read, edit and save.
  async function suggest(entry: Entry, lang: Lang, from: Lang): Promise<void> {
    const id = `${entry.key}:${lang}`;
    const draftAtStart = draftsRef.current[id];
    setWorking(id);
    setSuggestFailed(null);
    const response = await fetch(`/api/v1/projects/${projectId}/texts/${entry.key}/translate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ from, language: lang }),
    }).catch(() => null);
    const body: unknown = response ? await response.json().catch(() => null) : null;
    const text = z.object({ text: z.string() }).safeParse(body);
    const code = z.object({ error: z.string() }).safeParse(body);
    if (response?.ok && text.success) {
      if (draftsRef.current[id] === draftAtStart) updateDraft(entry, lang, text.data.text);
    } else setSuggestFailed(code.success ? code.data.error : "unavailable");
    setWorking(null);
  }
  if (entries === null)
    return (
      <SettingsLoadState
        title={t("textsTitle", { project: name })}
        problem={resource.problem}
        retry={() => void resource.load()}
      />
    );
  return (
    <section className="texts" aria-labelledby={`${titleId}-title`}>
      <h3 id={`${titleId}-title`}>{t("textsTitle", { project: name })}</h3>
      {resource.problem && (
        <p className="error" role="alert">
          {t(resource.problem === "denied" ? "settingsNoAccess" : "settingsLoadFailed")}{" "}
          <button type="button" className="secondary" onClick={() => void resource.load()}>
            {t("retryLoad")}
          </button>
        </p>
      )}
      <p className="muted">{t("textsHint")}</p>
      <Group>
        {entries.map((entry) => {
          const lang = shownLanguage[entry.key] ?? initialLanguage;
          const source = sources[entry.key];
          const from = source && source !== lang ? source : lang === "en" ? "de" : "en";
          const descriptionKey = `projectText_${entry.key.replace(".", "_")}` as DescriptionKey;
          const description = t.has(descriptionKey) ? t(descriptionKey) : entry.description;
          const state = entry.languages[lang];
          const id = `${entry.key}:${lang}`;
          const shown = drafts[id] ?? state.own ?? state.default;
          const changed = shown !== (state.own ?? state.default);
          const own = locales.filter((code) => entry.languages[code].own !== null);
          return (
            <Disclosure
              key={entry.key}
              title={description}
              groupName={description}
              hint={
                own.length > 0
                  ? t("textsCustomized", {
                      languages: own.map((code) => languageNames[code]).join(", "),
                    })
                  : t("textsBuiltIn")
              }
            >
              <div className="text-body">
                <Row label={t("textsLanguage")}>
                  {(props) => (
                    <select
                      {...props}
                      value={lang}
                      onChange={(event) => {
                        const next = resolveLocale(event.target.value);
                        setShownLanguage((current) => ({ ...current, [entry.key]: next }));
                      }}
                    >
                      {locales.map((code) => (
                        <option key={code} value={code}>
                          {languageNames[code]}
                        </option>
                      ))}
                    </select>
                  )}
                </Row>
                <Row label={`${description} (${languageNames[lang]})`} stacked>
                  {(props) => (
                    <textarea
                      {...props}
                      lang={lang}
                      rows={3}
                      value={shown}
                      disabled={!canWrite}
                      maxLength={2000}
                      onChange={(event) => {
                        updateDraft(entry, lang, event.target.value);
                      }}
                    />
                  )}
                </Row>
                {entry.placeholders.length > 0 && (
                  <p className="row-hint">
                    {t("textsPlaceholders", {
                      list: entry.placeholders.map((placeholder) => `{${placeholder}}`).join(", "),
                    })}
                  </p>
                )}
                {canWrite && (
                  <div className="text-actions">
                    <button
                      type="button"
                      className="primary"
                      disabled={!changed}
                      onClick={() => {
                        void write(entry, lang, shown);
                      }}
                    >
                      {t("textSave", { language: languageNames[lang] })}
                    </button>
                    <select
                      aria-label={t("textsSource")}
                      value={from}
                      disabled={working !== null}
                      onChange={(event) => {
                        const next = resolveLocale(event.target.value);
                        setSources((current) => ({ ...current, [entry.key]: next }));
                      }}
                    >
                      {locales
                        .filter((code) => code !== lang)
                        .map((code) => (
                          <option key={code} value={code}>
                            {languageNames[code]}
                          </option>
                        ))}
                    </select>
                    <button
                      type="button"
                      className="secondary"
                      disabled={working !== null}
                      onClick={() => {
                        void suggest(entry, lang, from);
                      }}
                    >
                      {t(working === id ? "textsTranslateWorking" : "textsTranslate", {
                        language: languageNames[from],
                      })}
                    </button>
                    <button
                      type="button"
                      className="secondary"
                      disabled={state.own === null}
                      onClick={() => {
                        void write(entry, lang, null);
                      }}
                    >
                      {t("textReset", { language: languageNames[lang] })}
                    </button>
                  </div>
                )}
              </div>
            </Disclosure>
          );
        })}
      </Group>
      {suggestFailed && (
        <p className="error" role="alert">
          {t("textsTranslateFailed", { code: suggestFailed })}
        </p>
      )}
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
