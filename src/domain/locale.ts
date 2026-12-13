// The original v1 response fields are closed enums. New clients use the additive fields.
export const legacyLocales = ["en", "de"] as const;
export const legacyLocale = (locale: string) =>
  locale === "de" ? ("de" as const) : ("en" as const);
export const localeNames = {
  en: "English",
  de: "Deutsch",
  fr: "Français",
  es: "Español",
  nl: "Nederlands",
  "pt-PT": "Português (Portugal)",
  pl: "Polski",
  sv: "Svenska",
  da: "Dansk",
} as const;
export type Locale = keyof typeof localeNames;
export const locales = Object.keys(localeNames) as Locale[];

export function supportedLocale(value: string | null | undefined): Locale | undefined {
  const base = value?.toLowerCase().split(/[-_]/)[0];
  return locales.find((locale) => locale.split("-")[0] === base);
}

export function resolveLocale(value: string | null | undefined): Locale {
  return supportedLocale(value) ?? "en";
}
// A stored operator preference wins; without one the browser decides, with
// English as the explicit fallback.
export function effectiveLocale(preference: string | null, acceptLanguage: string | null): Locale {
  return preference ? resolveLocale(preference) : negotiateLocale(acceptLanguage);
}
export function negotiateLocale(header: string | null): Locale {
  if (!header) return "en";
  const choices = header
    .split(",")
    .map((entry, index) => {
      const [language = "", ...parameters] = entry.trim().split(";");
      const q = parameters.find((part) => part.trim().startsWith("q="));
      return {
        language: language.toLowerCase(),
        quality: q ? Number(q.trim().slice(2)) : 1,
        index,
      };
    })
    .filter(
      (choice) =>
        Number.isFinite(choice.quality) &&
        choice.quality > 0 &&
        choice.quality <= 1 &&
        supportedLocale(choice.language) !== undefined,
    )
    .sort((a, b) => b.quality - a.quality || a.index - b.index);
  return resolveLocale(choices[0]?.language);
}
