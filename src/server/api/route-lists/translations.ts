import { z } from "zod";
import { locales } from "../../../domain/locale";
import { translationStatuses } from "../../../domain/translation";
import { deleteTranslations, listTranslations, requestTranslation } from "../../translation";
import * as out from "../schemas";
import type { Route } from "../route-types";
import { list } from "../route-helpers";

export const TranslationsRoutes: Route[] = [
  {
    id: "translations.request",
    mcp: { tool: "messages_request_translation" },
    method: "POST",
    path: "/messages/{messageId}/translations",
    tag: "Translations",
    summary:
      "Ask for a machine translation of the current revision of a message into a language. It is a record next to the message: it never replaces the source and sends nothing. Asking again returns the same record; a failed one is tried again",
    access: "ticket.read",
    body: z.object({ language: z.enum(locales) }).strict(),
    response: z.object({
      id: z.uuid(),
      status: z.enum(translationStatuses),
      language: z.string(),
    }),
    status: 202,
    run: ({ principal, params, input }) =>
      requestTranslation(
        principal,
        params.messageId ?? "",
        (input as { language: string }).language,
      ),
  },
  {
    id: "translations.list",
    mcp: { tool: "messages_translations" },
    method: "GET",
    path: "/messages/{messageId}/translations",
    tag: "Translations",
    summary:
      "The translations of a message with their state (queued, ready, failed, stale), the model and the revision of the profile that made them, and the reason of a failure",
    access: "ticket.read",
    response: list(out.translationOut),
    run: ({ principal, params }) => listTranslations(principal, params.messageId ?? ""),
  },
  {
    id: "translations.delete",
    mcp: { not: "Removing derived content is a decision of a person" },
    method: "POST",
    path: "/messages/{messageId}/translations/delete",
    tag: "Translations",
    summary: "Remove every translation of a message; the source stays",
    access: "ticket.reply",
    response: z.object({ deleted: z.number().int() }),
    run: ({ principal, params }) => deleteTranslations(principal, params.messageId ?? ""),
  },
];
