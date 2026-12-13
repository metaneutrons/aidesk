import { messagesFor } from "./catalogs";
import { getRequestConfig } from "next-intl/server";
import { headers } from "next/headers";
import { negotiateLocale } from "../domain/locale";
export default getRequestConfig(async () => {
  const locale = negotiateLocale((await headers()).get("accept-language"));
  return { locale, messages: await messagesFor(locale), timeZone: "UTC" };
});
