import type { Locale } from "../domain/locale";
import type en from "./en.json";

const loaders = {
  en: async () => (await import("./en.json")).default,
  de: async () => (await import("./de.json")).default,
  fr: async () => (await import("./fr.json")).default,
  es: async () => (await import("./es.json")).default,
  nl: async () => (await import("./nl.json")).default,
  "pt-PT": async () => (await import("./pt-PT.json")).default,
  pl: async () => (await import("./pl.json")).default,
  sv: async () => (await import("./sv.json")).default,
  da: async () => (await import("./da.json")).default,
} satisfies Record<Locale, () => Promise<typeof en>>;

export const messagesFor = (locale: Locale) => loaders[locale]();
