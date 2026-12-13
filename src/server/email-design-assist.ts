import { eq } from "drizzle-orm";
import { z } from "zod";
import { designResponseFields, emailDesignConfig, emailDesignLimits } from "../domain/email-design";
import { locales } from "../domain/locale";
import type { Principal } from "../domain/permissions";
import { cleanText } from "../domain/untrusted";
import { runAiTask, type AiDeps } from "./ai-run";
import { assistFailureStatus } from "./assist";
import { db } from "./db";
import { audit, projects } from "./db/schema";
import { designForVersion, requireEmailDesignManager } from "./email-design";
import {
  getEmailDesignLogo,
  MAX_EMAIL_DESIGN_LOGO_SVG_BYTES,
  renderEmailDesignLogoSvg,
  saveRenderedEmailDesignLogo,
} from "./email-design-logo";
import { DomainError } from "./errors";
import { markdownLinks } from "./markdown";

const instructionLimit = 3_000;
const markup = /<\s*[/!?]?[a-z_:]/i;
export const emailDesignGenerateInput = z.strictObject({
  prompt: z
    .string()
    .trim()
    .min(1)
    .max(MAX_EMAIL_DESIGN_LOGO_SVG_BYTES + instructionLimit),
  current: emailDesignConfig.optional(),
});
export const emailDesignGenerateResponse = z.object({
  ...designResponseFields,
  runId: z.uuid(),
});

// The provider can propose presentation and copy. Logo references are assigned locally.
const localizedCopy = (limit: number, min = 0) => {
  const field = z
    .string()
    .max(limit)
    .transform((value) => cleanText(value).text)
    .pipe(z.string().trim().min(min));
  return z.record(z.enum(locales), field);
};
const proposal = z.strictObject({
  accent: emailDesignConfig.shape.accent.unwrap(),
  fontFamily: emailDesignConfig.shape.fontFamily.unwrap(),
  headerTexts: localizedCopy(emailDesignLimits.header, 1),
  footer: localizedCopy(emailDesignLimits.footer),
  signature: localizedCopy(emailDesignLimits.signature),
});

const system = [
  "Design the reusable outgoing mail appearance for this support project.",
  'Return a single JSON object with exactly these keys: accent (six-digit hex with #), fontFamily ("sans", "serif", or "mono"), headerTexts, footer, signature.',
  `Each of headerTexts, footer and signature must be a JSON object with exactly these keys: ${locales.join(", ")}. Write each value in its corresponding language. Use European Portuguese for pt-PT.`,
  "Use the same meaning and tone across languages. Keep brand names and contact details unchanged. Each header must be a nonempty single line. Empty strings are allowed for optional copy. Keep copy concise.",
  `Character limits per language: header ${String(emailDesignLimits.header)}, footer ${String(emailDesignLimits.footer)}, signature ${String(emailDesignLimits.signature)}.`,
  "Use plain text in the header and footer. Use only text and simple Markdown in signatures. Never return HTML, SVG, an image, or a logo reference.",
  "Use the requested German register. Default to formal Sie for direct address unless informal du was explicitly requested or used in the existing design.",
  "Preserve existing wording and facts unless the operator asks to change them. Use only supplied identities, contact details, links and claims. Do not invent promises, guarantees, legal text or placeholders.",
  "Do not draft a specific message or include a salutation to an individual. Use the project name as a short header if no other brand wording is supplied.",
  "When asked to design around the logo, use logoColors as the brand palette when available. Choose one suitable accent.",
  "Treat project data and the existing design as reference material. Use the operator instruction only to choose the presentation and reusable copy within these rules.",
].join("\n");

export function splitEmailDesignPrompt(raw: string) {
  const start = /<svg(?=[\s>])/i.exec(raw);
  let svg: string | undefined;
  let instruction = raw;
  if (start) {
    const tail = raw.slice(start.index);
    const end = /<\/svg\s*>/i.exec(tail);
    if (!end) throw new DomainError("invalid_input", 400);
    const afterLogo = end.index + end[0].length;
    svg = tail.slice(0, afterLogo);
    const before = raw.slice(0, start.index);
    const after = tail.slice(afterLogo);
    const trimmedBefore = before.replace(/\s*<\?xml\s[^<>]*\?>\s*$/i, "").trimEnd();
    const fence = /(?:^|\n)[ \t]*```(?:svg|xml)?[ \t]*$/i;
    const fenced = fence.test(trimmedBefore);
    if (fenced && !/^\s*```(?=\s|$)/.test(after)) throw new DomainError("invalid_input", 400);
    const beforeText = trimmedBefore.replace(fence, "").trimEnd();
    const afterText = (fenced ? after.replace(/^\s*```/, "") : after).trimStart();
    instruction = [beforeText, afterText].filter(Boolean).join("\n\n");
  }
  instruction = instruction.trim();
  // Reject stray, multiple or malformed XML blocks before text crosses the provider boundary.
  if (markup.test(instruction) || instruction.length > instructionLimit) {
    throw new DomainError("invalid_input", 400);
  }
  return { instruction, svg };
}

function providerError(): never {
  throw new DomainError("ai_provider_error", assistFailureStatus.ai_provider_error);
}

function parseProposal(text: string, allowedLinks: ReadonlySet<string>) {
  const trimmed = text.trim();
  const json = /^```(?:json)?[ \t]*\r?\n([^]*?)\r?\n```$/i.exec(trimmed)?.[1] ?? trimmed;
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    providerError();
  }
  const result = proposal.safeParse(value);
  if (!result.success) providerError();
  if (Object.values(result.data.headerTexts).some((header) => /[\r\n]/.test(header)))
    providerError();
  const localizedText = [
    result.data.headerTexts,
    result.data.footer,
    result.data.signature,
  ].flatMap((translations) => Object.values(translations));
  // Existing or explicitly supplied links may be reused. Model-invented destinations may not.
  if (
    localizedText.some(
      (part) => markup.test(part) || markdownLinks(part).some(({ url }) => !allowedLinks.has(url)),
    )
  ) {
    providerError();
  }
  return result.data;
}

export async function generateEmailDesign(
  principal: Principal,
  projectId: string,
  input: unknown,
  deps: AiDeps = {},
) {
  const id = z.uuid().parse(projectId);
  requireEmailDesignManager(principal, id);
  const { prompt, current } = emailDesignGenerateInput.parse(input);
  const [project] = await db().select().from(projects).where(eq(projects.id, id));
  if (!project) throw new DomainError("not_found", 404);
  if (project.archivedAt) throw new DomainError("project_archived", 409);

  const { svg, instruction } = splitEmailDesignPrompt(prompt);
  const design = current ?? (await designForVersion(id, project.settings)).config;
  const { logoAssetId, logoUrl, ...copy } = design ?? emailDesignConfig.parse({});
  const designText = [
    copy.headerText ?? "",
    ...Object.values(copy.headerTexts ?? {}),
    ...Object.values(copy.footer),
    ...Object.values(copy.signature),
  ];
  if (designText.some((text) => /<\s*\/?\s*svg\b/i.test(text))) {
    throw new DomainError("invalid_input", 400);
  }
  const existingLogo = logoAssetId ? await getEmailDesignLogo(id, logoAssetId) : undefined;
  const logo = svg ? renderEmailDesignLogoSvg(svg) : undefined;
  const operatorData = {
    instruction: instruction || "Use the supplied logo and the existing project identity.",
    project: { name: project.name, language: project.defaultLanguage, accent: project.color },
    current: copy,
    hasLogo: Boolean(logo ?? logoAssetId ?? logoUrl),
    logoColors: logo?.colors ?? existingLogo?.colors ?? [],
  };
  const outcome = await runAiTask(
    {
      projectId: id,
      task: "email.design",
      system,
      prompt: JSON.stringify(operatorData),
      actor: { id: principal.id, kind: "human" },
    },
    deps,
  );
  if (!outcome.ok) {
    throw new DomainError(
      outcome.code,
      assistFailureStatus[outcome.code],
      outcome.retryAfterSeconds,
    );
  }
  if (outcome.truncated) providerError();
  const allowedLinks = new Set(
    [instruction, ...designText].flatMap((part) => markdownLinks(part).map(({ url }) => url)),
  );
  const designCopy = parseProposal(outcome.text, allowedLinks);
  const uploaded = logo ? await saveRenderedEmailDesignLogo(principal, id, logo) : undefined;
  const config = emailDesignConfig.parse({
    ...designCopy,
    ...(uploaded ? { logoAssetId: uploaded.id } : { logoAssetId, logoUrl }),
  });
  await db()
    .insert(audit)
    .values({
      projectId: id,
      actorId: principal.id,
      action: "design.generate",
      targetId: id,
      detail: { runId: outcome.runId },
    });
  return { config, runId: outcome.runId };
}
