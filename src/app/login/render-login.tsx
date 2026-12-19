import { demoWebEmail } from "../../server/env";
import { messagesFor } from "../../i18n/catalogs";
import { headers } from "next/headers";
import { NextIntlClientProvider } from "next-intl";
import { negotiateLocale } from "../../domain/locale";
import { Login } from "../../components/login";
import { signInProviders } from "../../server/sso-providers";

// The sign-in, at /login or in place of a page that needs it: the address stays the one that was asked for, and the
// sign-in returns to it (no ?next= in the address).
export async function renderLogin({
  returnTo,
  ssoFailed,
}: {
  returnTo: string;
  ssoFailed: boolean;
}) {
  const locale = negotiateLocale((await headers()).get("accept-language"));
  const providers = await signInProviders().catch(() => []);
  return (
    <NextIntlClientProvider locale={locale} messages={await messagesFor(locale)} timeZone="UTC">
      <Login
        returnTo={returnTo}
        providers={providers}
        ssoFailed={ssoFailed}
        demoLogin={Boolean(demoWebEmail())}
        development={process.env.DEV_BOOTSTRAP === "true" && process.env.NODE_ENV === "development"}
      />
    </NextIntlClientProvider>
  );
}
