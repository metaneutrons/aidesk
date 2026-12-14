import { headers } from "next/headers";
import { negotiateLocale } from "../../../domain/locale";
import { messagesFor } from "../../../i18n/catalogs";
import { auth } from "../../../server/auth";
import { browserRequest } from "../../../server/device-pairing";
import { env } from "../../../server/env";
import { renderLogin } from "../../login/render-login";
import { Approval } from "./approval";

export const metadata = { referrer: "no-referrer", robots: { index: false } };

export default async function Connect({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const h = await headers();
  const t = await messagesFor(negotiateLocale(h.get("accept-language")));
  const { state, challenge, deviceName, error } = await searchParams;
  const parsed = browserRequest.safeParse({ state, challenge, deviceName });
  if (!parsed.success)
    return (
      <main className="login-shell">
        <section className="login-card">
          <h1>{t.connectFailed}</h1>
        </section>
      </main>
    );
  const session = await auth().api.getSession({ headers: h });
  if (!session)
    return renderLogin({
      returnTo: "/app/connect?" + new URLSearchParams(parsed.data).toString(),
      ssoFailed: error !== undefined,
    });
  return (
    <main className="login-shell">
      <section className="login-card">
        <div className="eyebrow">PostAIngang · {new URL(env().APP_URL).host}</div>
        <h1>{t.connectTitle}</h1>
        <p style={{ overflowWrap: "anywhere" }}>
          <strong>
            <bdi>{parsed.data.deviceName}</bdi>
          </strong>
          <br />
          <bdi>{session.user.email}</bdi>
        </p>
        <p>{t.connectWarning}</p>
        <Approval
          request={parsed.data}
          account={session.user.id}
          approve={t.connectApprove}
          cancel={t.cancel}
          failed={t.connectFailed}
        />
      </section>
    </main>
  );
}
