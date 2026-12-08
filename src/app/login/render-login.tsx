import { headers } from "next/headers";
import { NextIntlClientProvider } from "next-intl";
import { negotiateLocale } from "../../domain/locale";
import { Login } from "../../components/login";
import { signInProviders } from "../../server/sso-providers";
import english from "../../i18n/en.json";
import german from "../../i18n/de.json";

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
    <NextIntlClientProvider
      locale={locale}
      messages={locale === "de" ? german : english}
      timeZone="UTC"
    >
      <Login
        returnTo={returnTo}
        providers={providers}
        ssoFailed={ssoFailed}
        development={process.env.DEV_BOOTSTRAP === "true" && process.env.NODE_ENV === "development"}
      />
    </NextIntlClientProvider>
  );
}
