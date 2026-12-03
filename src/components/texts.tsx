"use client";
import { useCallback, useId, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { z } from "zod";
import { Disclosure, Group, Row, Segmented } from "./form";
import { SettingsLoadState, useSettingsResource } from "./settings-resource";
import { useSettingsLeaveGuard } from "./settings-leave-guard";
// The wording a project sets for itself: the acknowledgement, the line before
// the ticket link and the texts of the customer page. Each text has built-in
// wording in English and German; saving sets the project's own, and returning
// to the built-in wording is a change too (a new version).
const language = z.object({ default: z.string(), own: z.string().nullable(), version: z.number() });
const entrySchema = z.object({
  key: z.string(),
  description: z.string(),
  placeholders: z.array(z.string()),
  required: z.array(z.string()),
  languages: z.object({ en: language, de: language }),
});
type Entry = z.infer<typeof entrySchema>;
const entriesSchema = z.array(entrySchema);
type Lang = "en" | "de";
type Message = "textApplied" | "textProposed" | "configStale" | "error";
const languageNames: Record<Lang, string> = { en: "English", de: "Deutsch" };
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
  // The language that each text shows; a text opens in English.
  const [shownLanguage, setShownLanguage] = useState<Record<string, Lang>>({});
  const [suggestFailed, setSuggestFailed] = useState<string | null>(null);
  const dirty = Boolean(
    entries?.some((entry) =>
      (Object.keys(languageNames) as Lang[]).some((lang) => {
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
          const lang = shownLanguage[entry.key] ?? "en";
          const state = entry.languages[lang];
          const id = `${entry.key}:${lang}`;
          const shown = drafts[id] ?? state.own ?? state.default;
          const changed = shown !== (state.own ?? state.default);
          const own = (Object.keys(languageNames) as Lang[]).filter(
            (code) => entry.languages[code].own !== null,
          );
          return (
            <Disclosure
              key={entry.key}
              title={entry.description}
              groupName={entry.description}
              hint={
                own.length > 0
                  ? t("textsCustomized", {
                      languages: own.map((code) => languageNames[code]).join(", "),
                    })
                  : t("textsBuiltIn")
              }
            >
              <div className="text-body">
                <Segmented
                  label={t("textsLanguage")}
                  value={lang}
                  options={(Object.keys(languageNames) as Lang[]).map((code) => ({
                    value: code,
                    label: languageNames[code],
                  }))}
                  onChange={(next) => {
                    setShownLanguage((current) => ({ ...current, [entry.key]: next }));
                  }}
                />
                <Row label={`${entry.description} (${languageNames[lang]})`} stacked>
                  {(props) => (
                    <textarea
                      {...props}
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
                    <button
                      type="button"
                      className="secondary"
                      disabled={working !== null}
                      onClick={() => {
                        void suggest(entry, lang, lang === "en" ? "de" : "en");
                      }}
                    >
                      {t(working === id ? "textsTranslateWorking" : "textsTranslate", {
                        language: languageNames[lang === "en" ? "de" : "en"],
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
