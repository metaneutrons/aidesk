import type { Metadata } from "next";
import { headers } from "next/headers";
import { negotiateLocale } from "../../domain/locale";
import german from "../../i18n/de.json";
import english from "../../i18n/en.json";

export async function generateMetadata(): Promise<Metadata> {
  const locale = negotiateLocale((await headers()).get("accept-language"));
  const messages = locale === "de" ? german : english;
  return {
    title: messages.portalHomeTitle,
    robots: { index: false, follow: false },
    referrer: "no-referrer",
  };
}

export default async function PortalHomePage() {
  const locale = negotiateLocale((await headers()).get("accept-language"));
  const messages = locale === "de" ? german : english;
  return (
    <main className="portal" lang={locale}>
      <h1>{messages.portalHomeTitle}</h1>
      <p>{messages.portalHomeInstructions}</p>
    </main>
  );
}
