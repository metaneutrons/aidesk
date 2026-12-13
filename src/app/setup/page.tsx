import { messagesFor } from "../../i18n/catalogs";
import { headers } from "next/headers";
import { eq } from "drizzle-orm";
import { NextIntlClientProvider } from "next-intl";
import { negotiateLocale } from "../../domain/locale";
import { OwnerSetup } from "../../components/owner-setup";
import { db } from "../../server/db";
import { user } from "../../server/db/schema";
export const dynamic = "force-dynamic";
export default async function SetupPage() {
  const locale = negotiateLocale((await headers()).get("accept-language"));
  const [owner] = await db()
    .select({ id: user.id })
    .from(user)
    .where(eq(user.owner, true))
    .limit(1);
  return (
    <NextIntlClientProvider locale={locale} messages={await messagesFor(locale)} timeZone="UTC">
      <OwnerSetup claimed={Boolean(owner)} />
    </NextIntlClientProvider>
  );
}
