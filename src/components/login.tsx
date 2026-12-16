"use client";
import { Wordmark } from "./wordmark";
import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import {
  ArrowRight,
  Building2,
  KeyRound,
  Layers3,
  LoaderCircle,
  LockKeyhole,
  ShieldCheck,
} from "lucide-react";
import { startAuthentication } from "@simplewebauthn/browser";
// Keep the configured ID for the SSO request, even when its display name differs.
function providerPresentation(id: string) {
  switch (id) {
    case "apple":
    case "apple-id":
      return { name: "Apple", icon: <span aria-hidden className="login-apple" /> };
    case "microsoft":
    case "entra-id":
    case "azure-ad":
      return { name: "Microsoft", icon: <span aria-hidden className="login-microsoft" /> };
    case "google":
      return { name: "Google", icon: <span aria-hidden className="login-google" /> };
    case "kanidm":
      return { name: "Kanidm", icon: <ShieldCheck size={19} aria-hidden /> };
    default:
      return { name: id, icon: <Building2 size={19} aria-hidden /> };
  }
}

type Step = "credentials" | "code";
export function Login({
  returnTo,
  providers,
  development,
  demoLogin = false,
  ssoFailed,
}: {
  returnTo: string;
  providers: string[];
  development: boolean;
  demoLogin?: boolean;
  ssoFailed: boolean;
}) {
  const t = useTranslations();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [step, setStep] = useState<Step>("credentials");
  // SSO is the normal way in; the password is the owners' recovery path.
  const [withPassword, setWithPassword] = useState(development || demoLogin);
  const [backup, setBackup] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<"login" | "code" | "passkey" | null>(null);
  // After the password, an owner with a passkey is asked for it first; the code stays as the way back.
  const [passkeyOffered, setPasskeyOffered] = useState(false);
  const [withCode, setWithCode] = useState(false);
  // Until hydration the inputs are server HTML without handlers; React would
  // replace anything typed then with the initial state. Keep them disabled.
  const [hydrated, setHydrated] = useState(false);
  useEffect(() => {
    setHydrated(true);
    // What the sign-in plugin (error) or an old link (next, sso) appended is taken off the address.
    const search = new URLSearchParams(window.location.search);
    const appended = ["next", "sso", "error", "error_description"].filter((key) => search.has(key));
    if (appended.length > 0) {
      for (const key of appended) search.delete(key);
      const rest = search.toString();
      window.history.replaceState(
        null,
        "",
        window.location.pathname + (rest ? `?${rest}` : "") + window.location.hash,
      );
    }
  }, []);
  async function post(path: string, body: object): Promise<Response> {
    return fetch(`/api/auth${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }
  // With a provider named, the sign-in needs no address: the provider is the one of the button.
  async function signIn(sso: boolean, providerId?: string): Promise<void> {
    setBusy(true);
    setFailed(null);
    try {
      if (sso) {
        const response = await post("/sign-in/sso", {
          ...(providerId === undefined ? { email } : { providerId }),
          callbackURL: returnTo,
          // A failure comes back to the same page, where the sign-in is shown with its message.
          errorCallbackURL: returnTo,
        });
        if (!response.ok) throw new Error("sign_in_failed");
        const data: unknown = await response.json();
        if (typeof data !== "object" || data === null || !("url" in data))
          throw new Error("invalid_sso_redirect");
        if (typeof data.url !== "string") throw new Error("invalid_sso_redirect");
        window.location.assign(data.url);
        return;
      }
      const response = await post("/sign-in/email", { email, password });
      if (!response.ok) throw new Error("sign_in_failed");
      const data: unknown = await response.json();
      if (typeof data === "object" && data !== null && "twoFactorRedirect" in data) {
        setPassword("");
        const status = await fetch("/api/auth/owner-passkey/status")
          .then(async (answer) => (answer.ok ? ((await answer.json()) as unknown) : null))
          .catch(() => null);
        setPasskeyOffered(
          typeof status === "object" &&
            status !== null &&
            "passkey" in status &&
            status.passkey === true,
        );
        setWithCode(false);
        setStep("code");
        setBusy(false);
        return;
      }
      window.location.assign(returnTo);
    } catch {
      setFailed("login");
      setBusy(false);
    }
  }
  async function verifyPasskey(): Promise<void> {
    setBusy(true);
    setFailed(null);
    try {
      const options = await fetch("/api/auth/passkey/generate-authenticate-options");
      if (!options.ok) throw new Error("passkey_options");
      const optionsJSON = (await options.json()) as Parameters<
        typeof startAuthentication
      >[0]["optionsJSON"];
      const assertion = await startAuthentication({ optionsJSON });
      const response = await post("/passkey/verify-authentication", { response: assertion });
      if (!response.ok) throw new Error("passkey_refused");
      window.location.assign(returnTo);
    } catch (error) {
      if (!(error instanceof DOMException && error.name === "NotAllowedError"))
        setFailed("passkey");
      setBusy(false);
    }
  }
  async function verify(): Promise<void> {
    setBusy(true);
    setFailed(null);
    const response = await post(
      backup ? "/two-factor/verify-backup-code" : "/two-factor/verify-totp",
      { code: code.trim() },
    ).catch(() => null);
    if (response?.ok) {
      window.location.assign(returnTo);
      return;
    }
    setFailed("code");
    setBusy(false);
  }
  const loginError = (failed === "login" || (ssoFailed && failed === null)) && (
    <p className="error" role="alert">
      {t(ssoFailed && failed === null ? "ssoError" : "loginError")}
    </p>
  );
  return (
    <main className="login-shell">
      <div className="login-brand">
        <span className="brand-mark">
          <Layers3 size={22} />
        </span>
        <Wordmark />
      </div>
      <section className="login-card">
        {development && <div className="eyebrow">{t("development")}</div>}
        <h1>{t("loginTitle")}</h1>
        {step === "code" && passkeyOffered && !withCode ? (
          <div className="login-actions">
            <p>{t("passkeyPrompt")}</p>
            {failed === "passkey" && (
              <p className="error" role="alert">
                {t("passkeyError")}
              </p>
            )}
            <button
              className="primary"
              type="button"
              disabled={busy || !hydrated}
              onClick={() => {
                void verifyPasskey();
              }}
            >
              {busy ? <LoaderCircle className="spin" size={17} /> : <KeyRound size={17} />}
              {t("passkeyUse")}
            </button>
            <button
              className="secondary"
              type="button"
              onClick={() => {
                setWithCode(true);
                setFailed(null);
              }}
            >
              {t("passkeyCode")}
            </button>
          </div>
        ) : step === "code" ? (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void verify();
            }}
          >
            <fieldset disabled={!hydrated}>
              <label>
                {t(backup ? "backupCode" : "totpCode")}
                <input
                  value={code}
                  inputMode={backup ? "text" : "numeric"}
                  autoComplete="one-time-code"
                  onChange={(event) => {
                    setCode(event.target.value);
                  }}
                  required
                />
              </label>
              <p className="muted">{t(backup ? "backupHint" : "totpHint")}</p>
              {failed === "code" && (
                <p className="error" role="alert">
                  {t("codeError")}
                </p>
              )}
              <button className="primary" type="submit" disabled={busy || !code.trim()}>
                {busy ? <LoaderCircle className="spin" size={17} /> : <ArrowRight size={17} />}
                {t("verify")}
              </button>
              <button
                className="secondary"
                type="button"
                onClick={() => {
                  setBackup(!backup);
                  setCode("");
                  setFailed(null);
                }}
              >
                {t(backup ? "useTotp" : "useBackupCode")}
              </button>
            </fieldset>
          </form>
        ) : (
          <>
            <form
              onSubmit={(event) => {
                event.preventDefault();
                void signIn(!withPassword);
              }}
            >
              <fieldset disabled={!hydrated}>
                <label>
                  {t("email")}
                  <input
                    type="email"
                    autoComplete="username"
                    value={email}
                    onChange={(event) => {
                      setEmail(event.target.value);
                    }}
                    required
                  />
                </label>
                {withPassword && (
                  <label>
                    {t("password")}
                    <input
                      type="password"
                      autoComplete="current-password"
                      value={password}
                      onChange={(event) => {
                        setPassword(event.target.value);
                      }}
                      required
                    />
                  </label>
                )}
                {loginError}
                {withPassword && (
                  <button className="primary" type="submit" disabled={busy}>
                    {busy ? <LoaderCircle className="spin" size={17} /> : <ArrowRight size={17} />}
                    {t("signIn")}
                  </button>
                )}
                {!demoLogin && (
                  <button
                    className={withPassword ? "secondary" : "primary"}
                    type={withPassword ? "button" : "submit"}
                    disabled={busy || !email}
                    onClick={
                      withPassword
                        ? () => {
                            void signIn(true);
                          }
                        : undefined
                    }
                  >
                    <ArrowRight size={18} aria-hidden />
                    {t("signInSso")}
                  </button>
                )}
              </fieldset>
            </form>
            {!demoLogin && (
              <>
                {" "}
                <div className="login-divider">{t("loginAlternative")}</div>
                <div className="login-actions">
                  <button
                    type="button"
                    className="login-option"
                    disabled={!hydrated || busy}
                    onClick={() => {
                      void verifyPasskey();
                    }}
                  >
                    <KeyRound size={19} aria-hidden />
                    <span>{t("signInPasskey")}</span>
                  </button>
                  {failed === "passkey" && (
                    <p role="alert" className="error">
                      {t("passkeyError")}
                    </p>
                  )}
                  {providers.map((providerId) => {
                    const { name, icon } = providerPresentation(providerId);
                    return (
                      <button
                        key={providerId}
                        type="button"
                        className="login-option"
                        disabled={busy || !hydrated}
                        onClick={() => {
                          void signIn(true, providerId);
                        }}
                      >
                        {icon}
                        <span>{t("signInProvider", { provider: name })}</span>
                      </button>
                    );
                  })}
                  {!withPassword && (
                    <button
                      className="text-button"
                      disabled={busy || !hydrated}
                      type="button"
                      onClick={() => {
                        setWithPassword(true);
                      }}
                    >
                      <LockKeyhole size={15} aria-hidden />
                      {t("ownerPassword")}
                    </button>
                  )}
                  {withPassword && (
                    <a className="text-button" href="/recover">
                      {t("forgotPassword")}
                    </a>
                  )}
                </div>
              </>
            )}
          </>
        )}
        {development && <p className="hint">{t("devLoginHint")}</p>}
      </section>
      <div className="login-orbit" aria-hidden="true" />
    </main>
  );
}
