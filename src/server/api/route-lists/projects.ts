import { z } from "zod";
import {
  createProject,
  createProjectInput,
  listProjects,
  projectSettingsInput,
  setProjectSettings,
} from "../../operations";
import {
  getAgentControls,
  resumeAgentsInProject,
  setProjectAgentStop,
  stopInput,
} from "../../agent-controls";
import { archiveProject, restoreProject } from "../../archive";
import { usageQuery } from "../../../domain/usage";
import { getUsage } from "../../usage";
import { deleteProject, projectDeleteInput } from "../../project-delete";
import { createProjectExport, listProjectExports, readProjectExport } from "../../project-export";
import { getBranding, readLogo, removeLogo, setBranding, setLogo } from "../../branding";
import { brandingInput, brandingOut, logoInput } from "../../../domain/branding";
import * as out from "../schemas";
import type { Route } from "../route-types";
import { list } from "../route-helpers";

export const ProjectsRoutes: Route[] = [
  {
    id: "projects.list",
    mcp: { legacy: "projects_list" },
    method: "GET",
    path: "/projects",
    tag: "Projects",
    summary:
      "List the projects the caller may read; archived projects are left out unless `archived` asks for them",
    access: "project.read",
    query: z.object({
      assignments: z.literal("1").optional(),
      archived: z
        .enum(["hide", "include", "only"])
        .optional()
        .describe(
          "Leave archived projects out (default), list them with the others, or list only them",
        ),
    }),
    response: list(out.projectSummary),
    run: ({ principal, query }) => {
      const asked = z
        .enum(["hide", "include", "only"])
        .catch("hide")
        .parse(query.get("archived") ?? "hide");
      return listProjects(principal, asked, {
        includeAssignments: query.get("assignments") === "1",
      });
    },
  },
  {
    id: "usage.get",
    mcp: { not: "The usage of a project is shown to people in the settings" },
    method: "GET",
    path: "/projects/{projectId}/usage",
    tag: "Projects",
    summary:
      "The usage of a project over the last days: the calls of the AI by task and day (how they ended, tokens, the share of the daily budget used and what is left), the mail by day and what is stored. Needs config.read",
    access: "config.read",
    query: usageQuery,
    response: out.usageOut,
    run: ({ principal, params, query }) =>
      getUsage(principal, params.projectId ?? "", Object.fromEntries(query)),
  },
  {
    id: "projects.archive",
    mcp: { not: "Archiving a project is for people" },
    method: "POST",
    path: "/projects/{projectId}/archive",
    tag: "Projects",
    summary:
      "Archive a project: it keeps its data and becomes read-only, takes no mail and is left out of lists. Needs project.manage",
    access: "project.manage",
    response: out.projectArchive,
    run: ({ principal, params }) => archiveProject(principal, params.projectId ?? ""),
  },
  {
    id: "projects.exports_list",
    mcp: { not: "The export of a project is for people" },
    method: "GET",
    path: "/projects/{projectId}/exports",
    tag: "Projects",
    summary: "The exports that were made of a project, newest first, with the digest of each file",
    access: "project.manage",
    response: list(out.projectExport),
    run: ({ principal, params }) => listProjectExports(principal, params.projectId ?? ""),
  },
  {
    id: "projects.export_create",
    mcp: { not: "The export of a project is for people" },
    method: "POST",
    path: "/projects/{projectId}/exports",
    tag: "Projects",
    summary:
      "Export a project as a zip file: its rows, its settings without secrets and every object that its rows name, with a manifest. Refused (413) when it is larger than the ceiling of an export in one piece",
    access: "project.manage",
    response: out.projectExport,
    status: 201,
    run: ({ principal, params }) => createProjectExport(principal, params.projectId ?? ""),
  },
  {
    id: "projects.export_download",
    mcp: { not: "A file is not a tool result" },
    method: "GET",
    path: "/projects/{projectId}/exports/{exportId}",
    tag: "Projects",
    summary: "Download the file of an export (.zip)",
    access: "project.manage",
    binary: true,
    run: async ({ principal, params }) => {
      const file = await readProjectExport(
        principal,
        params.projectId ?? "",
        params.exportId ?? "",
      );
      return new Response(new Uint8Array(file.content), {
        headers: {
          "Content-Type": "application/zip",
          "Content-Length": String(file.content.length),
          "Content-Disposition": `attachment; filename="${file.filename}"`,
          "X-Export-Digest": file.digest,
          "X-Content-Type-Options": "nosniff",
          "Cache-Control": "private, no-store",
        },
      });
    },
  },
  {
    id: "projects.delete",
    mcp: { not: "Deleting a project is for its owner and cannot be undone" },
    method: "POST",
    path: "/projects/{projectId}/delete",
    tag: "Projects",
    summary:
      "Delete an archived project for good. Only the owner; the name of the project has to be given, and a complete export of its current archive generation has to exist",
    access: "owner",
    body: projectDeleteInput,
    response: out.projectDeleted,
    run: ({ principal, params, input }) => deleteProject(principal, params.projectId ?? "", input),
  },
  {
    id: "projects.restore",
    mcp: { not: "Restoring a project is for people" },
    method: "POST",
    path: "/projects/{projectId}/restore",
    tag: "Projects",
    summary:
      "Restore an archived project as it was. For the owner and for a person who manages the project",
    access: "project.manage",
    response: out.projectArchive,
    run: ({ principal, params }) => restoreProject(principal, params.projectId ?? ""),
  },
  {
    id: "projects.create",
    mcp: { not: "Only the instance owner creates projects" },
    method: "POST",
    path: "/projects",
    tag: "Projects",
    summary: "Create a project",
    access: "owner",
    body: createProjectInput,
    response: out.projectRow,
    status: 201,
    run: ({ principal, input }) => createProject(principal, input),
  },
  {
    id: "branding.get",
    mcp: { not: "How the customer page looks is for the people who run the project" },
    method: "GET",
    path: "/projects/{projectId}/portal-branding",
    tag: "Projects",
    summary: "Read how the customer page of a project is branded",
    access: "config.read",
    response: brandingOut,
    run: ({ principal, params }) => getBranding(principal, params.projectId ?? ""),
  },
  {
    id: "branding.set",
    mcp: { not: "How the customer page looks is for the people who run the project" },
    method: "PUT",
    path: "/projects/{projectId}/portal-branding",
    tag: "Projects",
    summary:
      "Set the name, the line of text, the colour of the buttons and the language of the customer page; null removes a field",
    access: "config.write",
    body: brandingInput,
    response: brandingOut,
    run: ({ principal, params, input }) => setBranding(principal, params.projectId ?? "", input),
  },
  {
    id: "branding.logo_set",
    mcp: { not: "How the customer page looks is for the people who run the project" },
    method: "PUT",
    path: "/projects/{projectId}/portal-branding/logo",
    tag: "Projects",
    summary: "Set the logo of the customer page (PNG, JPEG or WebP, at most 256 KiB, as base64)",
    access: "config.write",
    body: logoInput,
    response: brandingOut,
    run: ({ principal, params, input }) => setLogo(principal, params.projectId ?? "", input),
  },
  {
    id: "branding.logo_remove",
    mcp: { not: "How the customer page looks is for the people who run the project" },
    method: "POST",
    path: "/projects/{projectId}/portal-branding/logo/delete",
    tag: "Projects",
    summary: "Remove the logo of the customer page",
    access: "config.write",
    response: brandingOut,
    run: ({ principal, params }) => removeLogo(principal, params.projectId ?? ""),
  },
  {
    id: "branding.logo_get",
    mcp: { not: "A file is not a tool result" },
    method: "GET",
    path: "/projects/{projectId}/portal-branding/logo",
    tag: "Projects",
    summary: "The logo of the customer page, for a preview",
    access: "config.read",
    binary: true,
    run: async ({ principal, params }) => {
      const logo = await readLogo(principal, params.projectId ?? "");
      return new Response(new Uint8Array(logo.content), {
        headers: {
          "Content-Type": logo.type,
          "Content-Length": String(logo.content.length),
          "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy": "default-src 'none'",
          "Cache-Control": "private, no-store",
        },
      });
    },
  },
  {
    id: "projects.settings",
    mcp: { not: "Replaced by config_put, which follows the approval policy" },
    method: "POST",
    path: "/projects/{projectId}/settings",
    tag: "Projects",
    summary: "Change project behaviour (acknowledgements, portal links)",
    access: "project.manage",
    body: projectSettingsInput,
    response: out.settingsOut,
    run: ({ principal, params, input }) =>
      setProjectSettings(principal, params.projectId ?? "", input),
  },
  {
    id: "projects.agent_controls",
    mcp: { tool: "projects_agent_controls" },
    method: "GET",
    path: "/projects/{projectId}/agent-controls",
    tag: "Projects",
    summary:
      "Whether managed agents are stopped and outgoing mail is paused, for the project and for the whole workspace",
    access: "project.read",
    response: z.object({
      project: z.object({ stopAutonomous: z.boolean(), pauseOutgoing: z.boolean() }),
      workspace: z.object({ stopAutonomous: z.boolean(), pauseOutgoing: z.boolean() }),
    }),
    run: ({ principal, params }) => getAgentControls(principal, params.projectId ?? ""),
  },
  {
    id: "projects.agent_stop",
    mcp: { not: "Only a person stops or releases the managed agents of a project" },
    method: "PUT",
    path: "/projects/{projectId}/agent-stop",
    tag: "Projects",
    summary:
      "Stop the managed agents of a project, or let them work again. A stop cancels their queued and running runs; lifting it queues nothing",
    access: "ticket.assign",
    body: stopInput,
    response: z.object({ stopped: z.boolean() }),
    run: ({ principal, params, input }) =>
      setProjectAgentStop(principal, params.projectId ?? "", input),
  },
  {
    id: "projects.resume_agents",
    mcp: { not: "Only a person lets the managed agents of a project work again" },
    method: "POST",
    path: "/projects/{projectId}/resume-agents",
    tag: "Projects",
    summary:
      "After a stop: queue a run for every open ticket that a managed agent works and that still waits for an answer",
    access: "ticket.assign",
    response: z.object({ queued: z.number().int() }),
    run: ({ principal, params }) => resumeAgentsInProject(principal, params.projectId ?? ""),
  },
];
