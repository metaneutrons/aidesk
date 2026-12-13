import { locales, resolveLocale, type Locale } from "./locale";
import copy from "./mail-copy.json";
import en from "../i18n/en.json";
import de from "../i18n/de.json";
import fr from "../i18n/fr.json";
import es from "../i18n/es.json";
import nl from "../i18n/nl.json";
import pt from "../i18n/pt-PT.json";
import pl from "../i18n/pl.json";
import sv from "../i18n/sv.json";
import da from "../i18n/da.json";
export const textLanguages = locales;
export type TextLanguage = Locale;
export const maxTextLength = 2000;
export interface TextKey {
  description: string;
  placeholders: readonly string[];
  required: readonly string[];
  defaults: Record<TextLanguage, string>;
}
const catalog = { en, de, fr, es, nl, "pt-PT": pt, pl, sv, da } satisfies Record<Locale, typeof en>;
const fromCatalog = (key: keyof typeof en) =>
  Object.fromEntries(locales.map((locale) => [locale, catalog[locale][key]])) as Record<
    Locale,
    string
  >;
export const textKeys = {
  acknowledgement: {
    description: "The mail that acknowledges a new ticket to the customer",
    placeholders: ["number"],
    required: ["number"],
    defaults: copy.acknowledgement,
  },
  autoResolveReminder: {
    description:
      "The mail that reminds a customer that a ticket is resolved automatically when nobody answers",
    placeholders: ["number", "days"],
    required: ["number"],
    defaults: copy.autoResolveReminder,
  },
  portalLink: {
    description: "The line in a mail that leads to the ticket page; the link follows it",
    placeholders: [],
    required: [],
    defaults: copy.portalLink,
  },
  "portal.request": {
    description: "Heading of the ticket page",
    placeholders: ["number"],
    required: ["number"],
    defaults: fromCatalog("portalRequest"),
  },
  "portal.conversation": {
    description: "Heading above the messages of the ticket page",
    placeholders: [],
    required: [],
    defaults: fromCatalog("portalConversation"),
  },
  "portal.you": {
    description: "How the customer's own messages are labelled",
    placeholders: [],
    required: [],
    defaults: fromCatalog("portalYou"),
  },
  "portal.reply": {
    description: "Label of the reply field",
    placeholders: [],
    required: [],
    defaults: fromCatalog("portalReply"),
  },
  "portal.send": {
    description: "Label of the button that sends a reply",
    placeholders: [],
    required: [],
    defaults: fromCatalog("portalSend"),
  },
  "portal.closed": {
    description: "Shown instead of the reply field when the request is closed",
    placeholders: [],
    required: [],
    defaults: fromCatalog("portalClosed"),
  },
  "portal.limited": {
    description: "Shown when a customer sends too many replies in a short time",
    placeholders: [],
    required: [],
    defaults: fromCatalog("portalLimited"),
  },
  "portal.failed": {
    description: "Shown when a reply could not be sent",
    placeholders: [],
    required: [],
    defaults: fromCatalog("portalFailed"),
  },
  "assist.reply": {
    description:
      "The standard instruction for the AI draft of a reply to the customer; the ticket and the conversation follow it as data",
    placeholders: [],
    required: [],
    defaults: copy["assist.reply"],
  },
  "assist.note": {
    description:
      "The standard instruction for the AI draft of an internal note; the ticket and the conversation follow it as data",
    placeholders: [],
    required: [],
    defaults: copy["assist.note"],
  },
  "agent.respond": {
    description:
      "The standard instruction for a managed agent that works tickets by itself; the ticket and the conversation follow it as data, and the rules of the product follow it",
    placeholders: [],
    required: [],
    defaults: copy["agent.respond"],
  },
} as const satisfies Record<string, TextKey>;
export type TextKeyName = keyof typeof textKeys;
export const textKeyNames = Object.keys(textKeys) as TextKeyName[];
export function isTextKey(value: string): value is TextKeyName {
  return Object.hasOwn(textKeys, value);
}
export function isTextLanguage(value: string): value is TextLanguage {
  return (textLanguages as readonly string[]).includes(value);
}
// The built-in language a recipient's language is served in.
export function baseLanguage(language: string): TextLanguage {
  return resolveLocale(language);
}
// What is wrong with a text for a key; empty when it can be used.
export function textProblems(key: TextKeyName, text: string): string[] {
  const entry: TextKey = textKeys[key];
  const problems: string[] = [];
  if (text.trim() === "") problems.push("The text is empty");
  if (text.length > maxTextLength)
    problems.push(`The text is longer than ${String(maxTextLength)} characters`);
  const used = new Set<string>();
  for (const found of text.matchAll(/\{([^{}]*)\}/g)) {
    const name = found[1] ?? "";
    if (entry.placeholders.includes(name)) used.add(name);
    else problems.push(`{${name}} is not a placeholder of ${key}`);
  }
  // Braces that do not belong to a placeholder would be read as markup.
  if (/[{}]/.exec(text.replace(/\{[^{}]*\}/g, ""))) problems.push("Unmatched braces");
  // The customer page reads its texts as ICU messages, where an apostrophe next
  // to a brace quotes it.
  if (/'[{}]|[{}]'/.test(text)) problems.push("An apostrophe next to a placeholder is not allowed");
  for (const name of entry.required) if (!used.has(name)) problems.push(`{${name}} is required`);
  return problems;
}
export function fillText(template: string, values: Record<string, string | number>): string {
  return template.replace(/\{([^{}]*)\}/g, (whole, name: string) =>
    name in values ? String(values[name]) : whole,
  );
}
// The text in use: the project's own, or else the built-in wording.
export function effectiveText(
  key: TextKeyName,
  language: string,
  overrides: Partial<Record<string, string>>,
): string {
  const entry: TextKey = textKeys[key];
  return overrides[key] ?? entry.defaults[baseLanguage(language)];
}
// The i18n key of the customer page that a text replaces.
export const portalMessageKeys: Record<string, string> = {
  "portal.request": "portalRequest",
  "portal.conversation": "portalConversation",
  "portal.you": "portalYou",
  "portal.reply": "portalReply",
  "portal.send": "portalSend",
  "portal.closed": "portalClosed",
  "portal.limited": "portalLimited",
  "portal.failed": "portalFailed",
};
