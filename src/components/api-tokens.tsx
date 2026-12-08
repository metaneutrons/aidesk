"use client";

import { useCallback, useEffect, useId, useMemo, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { z } from "zod";
import { Actions, Group, Row } from "./form";

const tokenSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  hint: z.string(),
  createdAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
  lastUsedAt: z.iso.datetime().nullable(),
  revokedAt: z.iso.datetime().nullable(),
  userName: z.string().optional(),
  userEmail: z.string().optional(),
});
const createdSchema = tokenSchema.extend({ token: z.string() });
type Token = z.infer<typeof tokenSchema>;

// How long a new token lives; a token always expires, one year at most.
const lifetimes = [30, 90, 365] as const;

async function readJson<T>(response: Response | null, schema: z.ZodType<T>): Promise<T | null> {
  if (!response?.ok) return null;
  const parsed = schema.safeParse(await response.json().catch(() => null));
  return parsed.success ? parsed.data : null;
}

/**
 * Personal API tokens. `own`: the tokens of the signed-in person, with making a new one (in the account, under
 * security). `all`: every token of every person, for the owner, with revoking (in the workspace, under keys).
 */
export function ApiTokens({ scope }: { scope: "own" | "all" }) {
  const t = useTranslations();
  const locale = useLocale();
  const titleId = useId();
  const [tokens, setTokens] = useState<Token[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [name, setName] = useState("");
  const [days, setDays] = useState<(typeof lifetimes)[number]>(90);
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [revoking, setRevoking] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const listPath = scope === "own" ? "/api/v1/me/api-tokens" : "/api/v1/api-tokens";
  const format = useMemo(
    () => new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }),
    [locale],
  );

  const load = useCallback(async () => {
    const response = await fetch(listPath, { credentials: "same-origin", cache: "no-store" }).catch(
      () => null,
    );
    const parsed = await readJson(response, z.array(tokenSchema));
    setTokens(parsed);
    setFailed(parsed === null);
  }, [listPath]);

  useEffect(() => {
    void load();
  }, [load]);

  async function create() {
    setCreating(true);
    setError(null);
    setCopied(false);
    const response = await fetch("/api/v1/me/api-tokens", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: name.trim(), expiresInDays: days }),
    }).catch(() => null);
    const made = await readJson(response, createdSchema);
    setCreating(false);
    if (!made) {
      setError("apiTokenCreateError");
      return;
    }
    setCreated(made.token);
    setName("");
    await load();
  }

  async function revoke(token: Token) {
    setRevoking(token.id);
    setError(null);
    const path =
      scope === "own" ? `/api/v1/me/api-tokens/${token.id}` : `/api/v1/api-tokens/${token.id}`;
    const response = await fetch(path, { method: "DELETE", credentials: "same-origin" }).catch(
      () => null,
    );
    setRevoking(null);
    if (!response?.ok) {
      setError("apiTokenRevokeError");
      return;
    }
    await load();
  }

  const now = Date.now();
  const state = (token: Token) =>
    token.revokedAt
      ? "apiTokenRevoked"
      : Date.parse(token.expiresAt) <= now
        ? "apiTokenExpired"
        : "apiTokenActive";

  const list =
    tokens === null && !failed ? (
      <p className="muted">{t("apiTokensLoading")}</p>
    ) : failed ? (
      <p className="error" role="alert">
        {t("apiTokensLoadError")}
      </p>
    ) : tokens?.length === 0 ? (
      <p className="muted">{t("apiTokensEmpty")}</p>
    ) : (
      <ul className="token-list">
        {tokens?.map((token) => (
          <li key={token.id}>
            <strong>{token.name}</strong>
            <code>aidesk_pat_{token.hint}…</code>
            {token.userName && (
              <span>
                {token.userName} · {token.userEmail}
              </span>
            )}
            <span>{t(state(token))}</span>
            <span>{t("apiTokenExpires", { date: format.format(new Date(token.expiresAt)) })}</span>
            <span>
              {token.lastUsedAt
                ? t("operatorDeviceLastUsed", { date: format.format(new Date(token.lastUsedAt)) })
                : t("operatorDeviceNeverUsed")}
            </span>
            {state(token) === "apiTokenActive" && (
              <button
                className="secondary"
                type="button"
                aria-label={`${t("apiTokenRevoke")}: ${token.name}`}
                disabled={revoking !== null}
                onClick={() => void revoke(token)}
              >
                {t(revoking === token.id ? "apiTokenRevoking" : "apiTokenRevoke")}
              </button>
            )}
          </li>
        ))}
      </ul>
    );

  return (
    <section className="connections tokens" aria-labelledby={titleId}>
      {/* In the account the topic itself is called API tokens; on the page of the keys it is one section of several. */}
      <h3 id={titleId} className={scope === "own" ? "visually-hidden" : undefined}>
        {t(scope === "own" ? "apiTokensTitle" : "apiTokensAllTitle")}
      </h3>
      <p className="muted">{t(scope === "own" ? "apiTokensHint" : "apiTokensAllHint")}</p>
      {error && (
        <p className="error" role="alert">
          {t(error)}
        </p>
      )}
      {list}
      {scope === "own" && (
        <form
          className="stack"
          onSubmit={(event) => {
            event.preventDefault();
            void create();
          }}
        >
          <Group title={t("apiTokenCreate")}>
            <Row label={t("apiTokenName")}>
              {(props) => (
                <input
                  {...props}
                  value={name}
                  maxLength={100}
                  required
                  onChange={(event) => {
                    setName(event.target.value);
                  }}
                />
              )}
            </Row>
            <Row label={t("apiTokenLifetime")}>
              {(props) => (
                <select
                  {...props}
                  value={days}
                  onChange={(event) => {
                    const chosen = lifetimes.find((value) => String(value) === event.target.value);
                    if (chosen) setDays(chosen);
                  }}
                >
                  {lifetimes.map((value) => (
                    <option key={value} value={value}>
                      {t("apiTokenDays", { days: value })}
                    </option>
                  ))}
                </select>
              )}
            </Row>
          </Group>
          <Actions>
            <button className="primary" type="submit" disabled={creating || !name.trim()}>
              {t(creating ? "apiTokenCreating" : "apiTokenCreate")}
            </button>
          </Actions>
          {created && (
            <div className="issued-token" role="status">
              <p>{t("apiTokenShownOnce")}</p>
              <code>{created}</code>
              <div className="issued-token-actions">
                <button
                  type="button"
                  className="secondary"
                  onClick={() => {
                    void navigator.clipboard.writeText(created).then(() => {
                      setCopied(true);
                    });
                  }}
                >
                  {t(copied ? "apiTokenCopied" : "apiTokenCopy")}
                </button>
                <button
                  type="button"
                  className="secondary"
                  onClick={() => {
                    setCreated(null);
                  }}
                >
                  {t("apiTokenDone")}
                </button>
              </div>
            </div>
          )}
        </form>
      )}
    </section>
  );
}
