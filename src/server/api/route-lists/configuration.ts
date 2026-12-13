import { legacyLocale } from "../../../domain/locale";
import { z } from "zod";
import { translateTemplate, translateTemplateInput } from "../../translate-text";
import { configDecision, configWrite } from "../../../domain/configuration";
import { decideConfigChange, getConfig, listConfigChanges, putConfig } from "../../configuration";
import { aiProfileWrite, initialAiTasks } from "../../../domain/ai";
import { listAiProfiles, setAiProfile, testAiProfile } from "../../ai-profiles";
import { listTextVersions, listTexts, setText, textWrite } from "../../texts";
import {
  cannedForTicket,
  createCannedReply,
  deleteCannedReply,
  listCannedReplies,
  updateCannedReply,
} from "../../canned";
import { cannedForTicketOut, cannedInput, cannedOut, cannedRemoval } from "../../../domain/canned";
import { listTagAdmin, mergeTags, removeTag, renameTag, setTagColor } from "../../tag-admin";
import {
  tagAdminOut,
  tagChangeOut,
  tagColorInput,
  tagMerge,
  tagRemoval,
  tagRename,
} from "../../../domain/tags";
import { Reply } from "../reply";
import * as out from "../schemas";
import type { Route } from "../route-types";
import { list, validateQuery, changeReply } from "../route-helpers";

export const ConfigurationRoutes: Route[] = [
  {
    id: "config.get",
    mcp: { tool: "config_get" },
    method: "GET",
    path: "/projects/{projectId}/config",
    tag: "Configuration",
    summary: "The editable configuration of a project and the version to name when writing",
    access: "config.read",
    response: out.configRead,
    run: async ({ principal, params }) => {
      const result = await getConfig(principal, params.projectId ?? "");
      const locale = result.config.defaultLanguage;
      return {
        ...result,
        locale,
        config: { ...result.config, defaultLanguage: legacyLocale(locale) },
      };
    },
  },
  {
    id: "config.put",
    mcp: { tool: "config_put" },
    method: "PUT",
    path: "/projects/{projectId}/config",
    tag: "Configuration",
    summary:
      "Replace the configuration. Applies at once (200) or, for an agent under the review policy, becomes a proposal (202). With validate=true nothing is written and the outcome is only reported",
    access: "config.write",
    query: z.object({
      validate: z.boolean().optional().describe("Report the diff and the outcome without writing"),
    }),
    body: configWrite,
    response: out.configResult,
    alsoStatus: [202],
    run: async ({ principal, params, query, input }) => {
      const result = await putConfig(principal, params.projectId ?? "", input, {
        validate: query.get("validate") === "true",
      });
      return result.outcome === "proposed" && !result.validated ? new Reply(result, 202) : result;
    },
  },
  {
    id: "config.changes",
    mcp: { tool: "config_changes" },
    method: "GET",
    path: "/projects/{projectId}/config/changes",
    tag: "Configuration",
    summary: "Applied and proposed configuration changes, newest first",
    access: "config.read",
    query: z.object({
      status: z.enum(["pending", "applied", "rejected", "superseded"]).optional(),
    }),
    response: list(out.configChange),
    run: ({ principal, params, query }) =>
      listConfigChanges(principal, params.projectId ?? "", query.get("status") ?? undefined),
  },
  {
    id: "config.decide",
    mcp: { not: "Only people decide on proposals" },
    method: "POST",
    path: "/config/changes/{changeId}/decision",
    tag: "Configuration",
    summary: "Activate or reject a proposed change; only a person with config.approve",
    access: "config.approve",
    body: configDecision,
    response: out.configDecision,
    run: ({ principal, params, input }) =>
      decideConfigChange(principal, params.changeId ?? "", input),
  },
  {
    id: "ai_profiles.list",
    mcp: { tool: "ai_profiles_list" },
    method: "GET",
    path: "/projects/{projectId}/ai-profiles",
    tag: "AI",
    summary:
      "The original set of AI task profiles. A task without a profile has version 0. Use the profile catalog to discover all tasks supported by this server.",
    access: "config.read",
    response: list(out.aiProfileEntry),
    run: async ({ principal, params }) =>
      (await listAiProfiles(principal, params.projectId ?? "")).filter(({ task }) =>
        initialAiTasks.some((known) => known === task),
      ),
  },
  {
    id: "ai_profiles.catalog",
    mcp: { not: "The compatibility listing remains available as ai_profiles_list" },
    method: "GET",
    path: "/projects/{projectId}/ai-profiles/catalog",
    tag: "AI",
    summary: "All AI task profiles supported by the server, including available tasks at version 0",
    access: "config.read",
    response: list(out.aiProfileCatalogEntry),
    run: ({ principal, params }) => listAiProfiles(principal, params.projectId ?? ""),
  },
  {
    id: "ai_profiles.set",
    mcp: { tool: "ai_profiles_set" },
    method: "PUT",
    path: "/projects/{projectId}/ai-profiles/{task}",
    tag: "AI",
    summary:
      "Set the profile of a task. A profile is off unless enabled is true, and a profile that is on sends ticket content to the provider of its connection, so switching one on, or pointing one that is on at another connection, is applied only by a person with config.approve (200); anyone else, an agent under any policy, gets a proposal (202). Other changes follow the approval policy",
    access: "config.write",
    query: validateQuery,
    body: aiProfileWrite,
    response: out.aiProfileResult,
    alsoStatus: [202],
    run: async ({ principal, params, query, input }) => {
      const result = await setAiProfile(
        principal,
        params.projectId ?? "",
        params.task ?? "",
        input,
        {
          validate: query.get("validate") === "true",
        },
      );
      return result.outcome === "proposed" && !result.validated ? new Reply(result, 202) : result;
    },
  },
  {
    id: "ai_profiles.test",
    mcp: {
      not: "An explicit human action sends only a synthetic prompt to the configured provider",
    },
    method: "POST",
    path: "/projects/{projectId}/ai-profiles/{task}/test",
    tag: "AI",
    summary:
      "Run an explicit synthetic test of a saved AI task profile. It may use the task's daily token budget and cannot perform product actions",
    access: "config.write",
    body: z.strictObject({}),
    response: out.aiProfileTest,
    run: ({ principal, params }) =>
      testAiProfile(principal, params.projectId ?? "", params.task ?? ""),
  },
  {
    id: "texts.list",
    mcp: { tool: "texts_list" },
    method: "GET",
    path: "/projects/{projectId}/texts",
    tag: "Texts",
    summary:
      "The texts a project can set (acknowledgement, the line before the ticket link, the customer page), with the built-in wording, the project's own and the version",
    access: "config.read",
    response: list(out.textEntry),
    run: ({ principal, params }) => listTexts(principal, params.projectId ?? ""),
  },
  {
    id: "texts.versions",
    mcp: { tool: "texts_versions" },
    method: "GET",
    path: "/projects/{projectId}/texts/{key}/{language}/versions",
    tag: "Texts",
    summary: "Every version of one text in one language, newest first",
    access: "config.read",
    response: list(out.textVersion),
    run: ({ principal, params }) =>
      listTextVersions(principal, params.projectId ?? "", params.key ?? "", params.language ?? ""),
  },
  {
    id: "texts.set",
    mcp: { tool: "texts_set" },
    method: "PUT",
    path: "/projects/{projectId}/texts/{key}/{language}",
    tag: "Texts",
    summary:
      "Set the project's wording of a text in a supported locale, or return it to the built-in wording with null. Applies at once (200) or, for an agent under the review policy, becomes a proposal (202). Every change is a new version",
    access: "config.write",
    query: validateQuery,
    body: textWrite,
    response: out.textResult,
    alsoStatus: [202],
    run: async ({ principal, params, query, input }) => {
      const result = await setText(
        principal,
        params.projectId ?? "",
        params.key ?? "",
        params.language ?? "",
        input,
        { validate: query.get("validate") === "true" },
      );
      return result.outcome === "proposed" && !result.validated ? new Reply(result, 202) : result;
    },
  },
  {
    id: "canned.list",
    mcp: { tool: "canned_list" },
    method: "GET",
    path: "/projects/{projectId}/canned-replies",
    tag: "Canned replies",
    summary: "The canned replies of a project with their placeholders and the version",
    access: "config.read",
    response: list(cannedOut),
    run: ({ principal, params }) => listCannedReplies(principal, params.projectId ?? ""),
  },
  {
    id: "canned.create",
    mcp: { tool: "canned_create" },
    method: "POST",
    path: "/projects/{projectId}/canned-replies",
    tag: "Canned replies",
    summary:
      "Add a canned reply (name, language, body with {{customer_name}}, {{ticket_number}} and {{operator_name}}). Applies at once (201) or, for an agent under the review policy, becomes a proposal (202); with validate=true nothing is written (200)",
    access: "config.write",
    query: validateQuery,
    body: cannedInput,
    response: out.cannedResult,
    status: 201,
    alsoStatus: [200, 202],
    run: async ({ principal, params, query, input }) =>
      changeReply(
        await createCannedReply(principal, params.projectId ?? "", input, {
          validate: query.get("validate") === "true",
        }),
        201,
      ),
  },
  {
    id: "canned.update",
    mcp: { tool: "canned_update" },
    method: "PUT",
    path: "/projects/{projectId}/canned-replies/{replyId}",
    tag: "Canned replies",
    summary: "Change a canned reply; names the version that was read",
    access: "config.write",
    query: validateQuery,
    body: cannedInput,
    response: out.cannedResult,
    alsoStatus: [202],
    run: async ({ principal, params, query, input }) =>
      changeReply(
        await updateCannedReply(principal, params.projectId ?? "", params.replyId ?? "", input, {
          validate: query.get("validate") === "true",
        }),
        200,
      ),
  },
  {
    id: "canned.delete",
    mcp: { tool: "canned_delete" },
    method: "POST",
    path: "/projects/{projectId}/canned-replies/{replyId}/delete",
    tag: "Canned replies",
    summary: "Remove a canned reply; names the version that was read",
    access: "config.write",
    query: validateQuery,
    body: cannedRemoval,
    response: out.cannedResult,
    alsoStatus: [202],
    run: async ({ principal, params, query, input }) =>
      changeReply(
        await deleteCannedReply(principal, params.projectId ?? "", params.replyId ?? "", input, {
          validate: query.get("validate") === "true",
        }),
        200,
      ),
  },
  {
    id: "canned.for_ticket",
    mcp: { tool: "tickets_canned_replies" },
    method: "GET",
    path: "/tickets/{ticketId}/canned-replies",
    tag: "Canned replies",
    summary:
      "The canned replies of the project of a ticket with the placeholders filled in for the ticket and the caller, the language of the ticket first",
    access: "ticket.reply",
    response: list(cannedForTicketOut),
    run: ({ principal, params }) => cannedForTicket(principal, params.ticketId ?? ""),
  },
  {
    id: "tagadmin.list",
    mcp: { not: "Tags are changed in all tickets at once, so people do it" },
    method: "GET",
    path: "/projects/{projectId}/tag-admin",
    tag: "Tags",
    summary: "List the tags of a project with the number of tickets and the colour of each",
    access: "project.manage",
    response: list(tagAdminOut),
    run: ({ principal, params }) => listTagAdmin(principal, params.projectId ?? ""),
  },
  {
    id: "tagadmin.rename",
    mcp: { not: "Tags are changed in all tickets at once, so people do it" },
    method: "POST",
    path: "/projects/{projectId}/tag-admin/rename",
    tag: "Tags",
    summary:
      "Rename a tag in all tickets of the project; a name that is in use is a conflict (merge instead)",
    access: "project.manage",
    body: tagRename,
    response: tagChangeOut,
    run: ({ principal, params, input }) => renameTag(principal, params.projectId ?? "", input),
  },
  {
    id: "tagadmin.merge",
    mcp: { not: "Tags are changed in all tickets at once, so people do it" },
    method: "POST",
    path: "/projects/{projectId}/tag-admin/merge",
    tag: "Tags",
    summary:
      "Merge tags into one in all tickets of the project; a ticket that has several of them keeps one",
    access: "project.manage",
    body: tagMerge,
    response: tagChangeOut,
    run: ({ principal, params, input }) => mergeTags(principal, params.projectId ?? "", input),
  },
  {
    id: "tagadmin.color",
    mcp: { not: "Tags are changed in all tickets at once, so people do it" },
    method: "POST",
    path: "/projects/{projectId}/tag-admin/color",
    tag: "Tags",
    summary: "Give a tag a colour for its chips, or take the colour away with null",
    access: "project.manage",
    body: tagColorInput,
    response: tagChangeOut,
    run: ({ principal, params, input }) => setTagColor(principal, params.projectId ?? "", input),
  },
  {
    id: "tagadmin.remove",
    mcp: { not: "Tags are changed in all tickets at once, so people do it" },
    method: "POST",
    path: "/projects/{projectId}/tag-admin/remove",
    tag: "Tags",
    summary:
      "Remove a tag from all tickets of the project; names the number of tickets that was shown, and a different number is a conflict",
    access: "project.manage",
    body: tagRemoval,
    response: tagChangeOut,
    run: ({ principal, params, input }) => removeTag(principal, params.projectId ?? "", input),
  },
  {
    id: "texts.translate",
    mcp: { not: "A standard text is changed by a person who reads the suggestion" },
    method: "POST",
    path: "/projects/{projectId}/texts/{key}/translate",
    tag: "Texts",
    summary:
      "Suggest the standard text of the project in the selected language, from the wording that is in use. Nothing is saved",
    access: "config.write",
    body: translateTemplateInput,
    response: z.object({ text: z.string() }),
    run: ({ principal, params, input }) =>
      translateTemplate(principal, params.projectId ?? "", params.key ?? "", input),
  },
];
