import { locales, type Locale } from "./locale";
// Language detection for incoming mail, limited to the languages the product
// supports. It counts function words that belong to only one of them, which is
// reliable for ordinary sentences and says so when it is not: a short or mixed
// text yields no language instead of a guess.
const lists: Record<Locale, string> = {
  en: "the and you your with have has had are was were this that these those for not but from they them their what which when will would could should can please thanks thank hello there been about into than then also just only our any all how why where who its it's i'm i've don't doesn't can't won't isn't",
  de: "der die das und ich sie ist nicht ein eine einen einem einer mit für auf dem den des von zu wir sind wird werden habe haben hat hatte bitte danke hallo wie warum wo wer aber auch noch nur mein meine unser unsere kann können könnte müssen muss wenn dass diese dieser dieses nach bei über sehr schon doch oder wäre würde",
};
const words = (locale: Locale) => lists[locale].split(" ");
// Words that occur in both lists mean nothing for the decision.
const shared = new Set(words("en").filter((word) => words("de").includes(word)));
const own = (locale: Locale): ReadonlySet<string> =>
  new Set(words(locale).filter((word) => !shared.has(word)));
const stopwords: Record<Locale, ReadonlySet<string>> = { en: own("en"), de: own("de") };
export interface Detection {
  language: Locale | null;
  // too_short and ambiguous leave the language open.
  reason: "reliable" | "too_short" | "ambiguous";
  words: number;
}
// What a person wrote, without quoted history, code and links.
function prose(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`]*`/g, " ")
    .replace(/https?:\/\/\S+/g, " ")
    .split("\n")
    .filter((line) => !line.trimStart().startsWith(">"))
    .join("\n");
}
export function detectLanguage(text: string): Detection {
  const words = prose(text)
    .toLowerCase()
    .match(/[a-zäöüß']+/g);
  const count = words?.length ?? 0;
  if (!words || count < 8) return { language: null, reason: "too_short", words: count };
  const hits = { en: 0, de: 0 };
  for (const word of words)
    for (const locale of locales) if (stopwords[locale].has(word)) hits[locale] += 1;
  const [best, other] = hits.de >= hits.en ? (["de", "en"] as const) : (["en", "de"] as const);
  // Several own function words, clearly more than the other language's.
  if (hits[best] >= 3 && hits[best] >= 2 * hits[other] + 1)
    return { language: best, reason: "reliable", words: count };
  return { language: null, reason: "ambiguous", words: count };
}
export interface LanguageDecision {
  language: string;
  source: "ticket" | "requester" | "detected" | "project";
  // The detection could not name a language, so the fallback was used.
  undecided: boolean;
}
// Explicit ticket choice, then the requester's preference, then a reliable
// detection, then the project's default. The operator's interface language is
// not an input: it never decides what the customer receives.
export function decideLanguage(input: {
  ticketChoice?: string | null;
  requesterPreference?: string | null;
  detection?: Detection | null;
  projectDefault: string;
}): LanguageDecision {
  if (input.ticketChoice)
    return { language: input.ticketChoice, source: "ticket", undecided: false };
  if (input.requesterPreference)
    return { language: input.requesterPreference, source: "requester", undecided: false };
  if (input.detection?.language)
    return { language: input.detection.language, source: "detected", undecided: false };
  return { language: input.projectDefault, source: "project", undecided: input.detection != null };
}

const languageNames: Record<string, string> = { de: "German", en: "English" };
export function spokenLanguageName(language: string): string {
  const base = language.toLowerCase().split(/[-_]/)[0] ?? "";
  return languageNames[base] ?? language;
}

export type GermanRegister = "formal" | "informal";

export function detectGermanRegister(text: string): GermanRegister | null {
  const lines = text.split(/\r?\n/);
  const body: string[] = [];
  let quoted = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/^(?:on .+ wrote:|am .+ schrieb .+:)$/i.test(trimmed)) {
      quoted = true;
      continue;
    }
    if (quoted || trimmed.startsWith(">")) continue;
    if (
      /^--\s*$/.test(trimmed) ||
      /^(?:mit freundlichen grüßen|freundliche grüße|viele grüße|liebe grüße|best regards|kind regards|regards)[,!\s]*$/i.test(
        trimmed,
      )
    )
      break;
    body.push(trimmed);
  }
  const opening = body.slice(0, 3).join(" ");
  if (
    /^(?:sehr\s+geehrte[rs]?\s+(?:damen\s+und\s+herren|frau|herr)|guten\s+tag\s+(?:frau|herr))\b/i.test(
      opening,
    )
  )
    return "formal";
  const clean = body.join(" ");
  const formal = (clean.match(/\b(?:Sie|Ihnen|Ihr|Ihre|Ihren|Ihrem|Ihrer|Ihres)\b/g) ?? []).length;
  const informal = (
    clean.match(/\b(?:du|dir|dich|dein|deine|deinen|deinem|deiner|deines)\b/gi) ?? []
  ).length;
  if (formal > informal && formal > 0) return "formal";
  if (informal > formal && informal > 0) return "informal";
  return null;
}

export function customerReplyLanguageInstruction(
  language: string,
  register: GermanRegister | null = null,
  reliablyDetected = false,
): string {
  const name = spokenLanguageName(language);
  const baseLanguage = language.toLowerCase().split(/[-_]/)[0] ?? "";
  if (reliablyDetected && baseLanguage === "en")
    return "Required output language: English (en). Write the reply in English, following the latest original customer's wording and level of politeness. Only an explicit one-time language change in the operator's instruction may override this requirement.";

  const germanRegister = [
    "Preserve the customer's level of formality and polite or familiar form of address in any language that distinguishes them (for example French vous/tu); when it is unclear, choose the polite form.",
    "Apply the following German address-register rules only if the reply is in German; they do not change the required reply language and are not a reason to switch to German.",
    "If the actual latest original customer message is German, match its address register even when stored language metadata says another language.",
    "Sie, Ihnen or Ihr/Ihre, and formal greetings such as ‘Sehr geehrter Herr [Nachname]’ or ‘Sehr geehrte Frau [Nachname]’, mean formal Sie.",
    "Use du, dir, dich or dein/deine only when the customer clearly uses informal address.",
    "A greeting such as ‘Sehr geehrter Herr [Nachname]’ may address the operator: it signals formal address only. Do not copy that greeting or name into the reply, and do not assume it names or describes the customer.",
    "Never infer a customer's gender or title from a name or an inbound salutation. If the customer's title is not explicitly known from information about the customer, the opening must be exactly ‘Guten Tag,’; do not add a guessed title or name.",
    ...(register === "formal"
      ? [
          "When writing in German, the latest original customer message establishes formal address. Required German address register: formal Sie (Sie/Ihnen/Ihr). This overrides any conflicting operator draft, rewrite selection or canned text; convert it to formal Sie before returning.",
        ]
      : register === "informal"
        ? [
            "When writing in German, the latest original customer message establishes informal address. Required German address register: informal du (du/dir/dich/dein). This overrides any conflicting operator draft, rewrite selection or canned text; convert it to informal du before returning.",
          ]
        : [
            "When writing in German and the latest original customer's German address register is ambiguous, use neutral formal Sie and begin exactly ‘Guten Tag,’; do not guess a title, add a name or use du.",
          ]),
  ];
  return [
    reliablyDetected && baseLanguage === "de"
      ? "Required output language: German (de). Write the reply in German. Only an explicit one-time language change in the operator's instruction may override this requirement."
      : `Write customer-facing text in the actual language of the latest original customer message. The stored language code (${name}) is only a hint and may be a project-language fallback; the message text wins if it is in another language, including French or another unsupported language. Only an explicit one-time language change in the operator's instruction overrides the customer's language.`,
    ...germanRegister,
  ].join(" ");
}

export function firstEmailLanguageInstruction(
  projectLanguage: string,
  revision = false,
  draftRegister: GermanRegister | null = null,
): string {
  return [
    "This is a first email, so there is no incoming customer message to set the language or address register.",
    `Use an explicit language choice in the operator's one-time instruction first, then the language of text already typed when it is clear, then an explicit language in the project's standard prompt, and otherwise the project language (${spokenLanguageName(projectLanguage)}). Do not infer language from the subject or recipient name.`,
    "Apply German address-register rules only if German is chosen; they do not change the language precedence above. If German is chosen, an explicit register choice in the one-time instruction or project prompt takes priority; otherwise use the register in text already typed; if neither sets it, use polite formal German (Sie). Do not infer gender, title or familiarity from the recipient's name.",
    ...(draftRegister === "formal"
      ? [
          "When the first email is in German, its existing draft establishes formal address. Required register: formal German Sie. Preserve it unless an explicit instruction changes it.",
        ]
      : draftRegister === "informal"
        ? [
            "When the first email is in German, its existing draft establishes informal address. Required register: informal German du. Preserve it unless an explicit instruction changes it.",
          ]
        : [
            "When writing a German first email and the register is not explicit, use formal Sie and begin exactly ‘Guten Tag,’; never guess or add a title or name.",
          ]),
    ...(revision
      ? [
          "When revising the first email, preserve its language and register unless the operator's one-time instruction or the project's prompt explicitly asks to change them; otherwise use the precedence above.",
        ]
      : []),
  ].join(" ");
}

export function translationRegisterInstruction(): string {
  return [
    "Preserve the source text's language register, formality and directness; do not make a formal text informal or an informal text formal.",
    "When German is involved, Sie/Ihnen/Ihr and formal greetings such as ‘Sehr geehrter Herr [Nachname]’ indicate formal address; du/dir/dich/dein indicate informal address.",
    "When translating into German, preserve any clear register in the source; if it is unclear, use neutral German without guessing a person's gender, title, name or familiarity.",
    "Preserve formal and informal address in any language with that distinction, including French vous/tu.",
    "Do not add a greeting, name or title that is absent from the source. A formal greeting may address the writer's correspondent rather than the customer; translate it only when present and do not assume that addressee is the customer.",
    "When the target language has no formal/informal distinction, preserve the source's politeness and any greeting or sign-off without inventing forms of address.",
  ].join(" ");
}
