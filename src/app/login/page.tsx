import { headers } from "next/headers";
import { NextIntlClientProvider } from "next-intl";
import { negotiateLocale } from "../../domain/locale";
import { safeReturnTo } from "../../domain/navigation";
import { Login } from "../../components/login";
import { signInProviders } from "../../server/sso-providers";
import english from "../../i18n/en.json";
import german from "../../i18n/de.json";
export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ next?: string; sso?: string }>;
}) {
  const locale = negotiateLocale((await headers()).get("accept-language"));
  const { next, sso } = await searchParams;
  const returnTo = safeReturnTo(next);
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
        ssoFailed={sso === "failed"}
        development={process.env.DEV_BOOTSTRAP === "true" && process.env.NODE_ENV === "development"}
      />
    </NextIntlClientProvider>
  );
}
