import { z } from "zod";
import { legacyLocales, locales, resolveLocale, supportedLocale } from "./locale";
import copy from "./mail-copy.json";
// The configurable part of a project's outgoing mail. Content comes from the
// message; a design only chooses how it is presented, never what is sent, and
// holds no raw HTML.
const fonts = {
  sans: "-apple-system,BlinkMacSystemFont,Segoe UI,Arial,sans-serif",
  serif: "Georgia,Cambria,Times New Roman,serif",
  mono: "SFMono-Regular,Menlo,Consolas,monospace",
} as const;
export const fontStacks = fonts;
export const emailDesignLimits = {
  header: 100,
  footer: 500,
  signature: 1000,
} as const;
const text = (max: number) => z.string().trim().max(max);
// A logo is a public https address that recipients' mail programs load. It
// carries no credentials, and private attachments are never a source for it.
const logoUrl = z
  .url({ protocol: /^https$/ })
  .max(500)
  .refine((value) => {
    const url = new URL(value);
    return url.username === "" && url.password === "";
  });
export const emailDesignConfig = z
  .object({
    accent: z
      .string()
      .regex(/^#[0-9a-f]{6}$/i)
      .optional(),
    fontFamily: z.enum(["sans", "serif", "mono"]).default("sans"),
    headerText: text(emailDesignLimits.header).min(1).optional(),
    headerTexts: z.partialRecord(z.enum(locales), text(emailDesignLimits.header)).optional(),
    logoUrl: logoUrl.optional(),
    logoAssetId: z.uuid().optional(),
    // Per language of the recipient; a missing language uses the project's
    // default language, and then nothing.
    footer: z.partialRecord(z.enum(locales), text(emailDesignLimits.footer)).default({}),
    signature: z.partialRecord(z.enum(locales), text(emailDesignLimits.signature)).default({}),
  })
  .strict();
export type EmailDesignConfig = z.infer<typeof emailDesignConfig>;
const legacyCopy = (limit: number) => z.partialRecord(z.enum(legacyLocales), text(limit));
export const designResponseFields = {
  config: emailDesignConfig.extend({
    headerTexts: legacyCopy(emailDesignLimits.header).optional(),
    footer: legacyCopy(emailDesignLimits.footer).default({}),
    signature: legacyCopy(emailDesignLimits.signature).default({}),
  }),
  localizedConfig: emailDesignConfig
    .optional()
    .describe(
      "Complete design for clients supporting all project languages. Takes precedence over config.",
    ),
};

export function designResponse<T extends { config: unknown }>(row: T) {
  const localizedConfig = emailDesignConfig.parse(row.config);
  const legacy = (values: EmailDesignConfig["footer"]) =>
    Object.fromEntries(
      legacyLocales.flatMap((code) => (values[code] === undefined ? [] : [[code, values[code]]])),
    );
  const { headerTexts, footer, signature, ...common } = localizedConfig;
  return {
    ...row,
    localizedConfig,
    config: {
      ...common,
      ...(headerTexts ? { headerTexts: legacy(headerTexts) } : {}),
      footer: legacy(footer),
      signature: legacy(signature),
    },
  };
}

export const defaultDesign: EmailDesignConfig = emailDesignConfig.parse({});
// The footer or signature for a recipient language, with the project's default
// language as the explicit fallback.
export function localized(
  texts: Partial<Record<string, string>>,
  language: string,
  fallback: string,
): string | null {
  const pick = (code: string) => {
    const locale = supportedLocale(code);
    const value = locale && texts[locale]?.trim();
    if (!value) return null;
    return value;
  };
  return pick(language) ?? pick(fallback);
}
// The line above the footer that leads the recipient to the ticket page. The
// project may replace the text.
export function portalLinkText(language: string, own?: string): string {
  return own ?? copy.portalLink[resolveLocale(language)];
}
