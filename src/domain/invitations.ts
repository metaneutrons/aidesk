import { locales, type Locale } from "./locale";
import copy from "./mail-copy.json";
import { fillText } from "./texts";
import { z } from "zod";
import { actions } from "./permissions";
// The invitation of an operator by address: a person who manages a project adds a person by name and address with
// the actions they hold in it, and the person is told by mail. The mail carries no password and no link that signs
// in; the person signs in as every operator does, through the provider of their organization.
export const invitationInput = z
  .object({
    email: z.email().max(254),
    name: z.string().trim().min(1).max(100),
    actions: z
      .array(z.enum(actions))
      .max(actions.length)
      .transform((values) => [...new Set(values)]),
    language: z.enum(locales).optional(),
    sendMail: z.boolean().default(true),
  })
  .strict();
export const invitationOut = z.object({
  id: z.string(),
  email: z.string(),
  name: z.string(),
  created: z.boolean().describe("false when the address already belonged to an operator"),
  actions: z.array(z.string()).describe("What the person holds in the project now"),
  mail: z.enum(["queued", "skipped", "no_connection", "paused"]),
  mailId: z.string().nullable().describe("Follow it at GET /test-mails/{id}"),
  canSignIn: z
    .boolean()
    .describe(
      "Whether a provider with a verified domain exists for the address; without one the person cannot sign in yet",
    ),
});
export const invitationsPerDay = 20;
export const invitationSubject = (language: Locale, project: string) =>
  fillText(copy.inviteSubject[language], { project });
export function invitationMarkdown(
  language: Locale,
  values: { name: string; inviter: string; project: string; url: string },
): string {
  return fillText(copy.invite[language], values);
}
