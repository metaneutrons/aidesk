import { messagesFor } from "../../i18n/catalogs";
import { headers } from "next/headers";
import { NextIntlClientProvider } from "next-intl";
import { negotiateLocale } from "../../domain/locale";
import { OwnerRecovery } from "../../components/owner-recovery";
export const dynamic = "force-dynamic";
export default async function RecoverPage() {
  const locale = negotiateLocale((await headers()).get("accept-language"));
  return (
    <NextIntlClientProvider locale={locale} messages={await messagesFor(locale)} timeZone="UTC">
      <OwnerRecovery />
    </NextIntlClientProvider>
  );
}
