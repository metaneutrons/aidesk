import { z } from "zod";
import { projectTrashPolicyWrite, trashEntry, trashPolicy } from "../../../domain/trash";
import { erasureResult } from "../../../domain/erasure";
import {
  listTrash,
  moveTicketToTrash,
  restoreTrashedTicket,
  purgeTrashedTicket,
  getTrashPolicy,
  setTrashPolicy,
  getProjectTrashPolicy,
  setProjectTrashPolicy,
} from "../../trash";
import { projectQuery } from "../route-helpers";
import type { Route } from "../route-types";

const trashPurgeInput = z.strictObject({ expectedTrashedAt: z.iso.datetime() });

export const TrashRoutes: Route[] = [
  {
    id: "trash.list",
    method: "GET",
    path: "/trash",
    tag: "Trash",
    summary: "List tickets in the recycle bin for accessible projects",
    access: "ticket.read",
    mcp: { not: "Recycle-bin management belongs to the operator interface" },
    query: projectQuery,
    response: z.array(trashEntry),
    run: ({ principal, query }) => listTrash(principal, query.getAll("project")),
  },
  {
    id: "tickets.trash",
    method: "POST",
    path: "/tickets/{ticketId}/trash",
    tag: "Trash",
    summary: "Move a ticket into the recycle bin",
    access: "data.erase",
    mcp: { not: "Recycle-bin management belongs to the operator interface" },
    response: z.object({ trashed: z.literal(true) }),
    run: ({ principal, params }) => moveTicketToTrash(principal, params.ticketId ?? ""),
  },
  {
    id: "trash.restore",
    method: "POST",
    path: "/trash/{ticketId}/restore",
    tag: "Trash",
    summary: "Restore a ticket from the recycle bin",
    access: "data.erase",
    mcp: { not: "Recycle-bin management belongs to the operator interface" },
    response: z.object({ restored: z.literal(true) }),
    run: ({ principal, params }) => restoreTrashedTicket(principal, params.ticketId ?? ""),
  },
  {
    id: "trash.erase",
    method: "POST",
    path: "/trash/{ticketId}/erase",
    tag: "Trash",
    summary: "Permanently erase a ticket after verifying that it is still in the recycle bin",
    access: "data.erase",
    mcp: { not: "Recycle-bin management belongs to the operator interface" },
    body: trashPurgeInput,
    response: erasureResult,
    run: async ({ principal, params, input }) =>
      purgeTrashedTicket(
        principal,
        params.ticketId ?? "",
        trashPurgeInput.parse(input).expectedTrashedAt,
      ),
  },
  {
    id: "trash.project_policy_get",
    method: "GET",
    path: "/projects/{projectId}/trash/policy",
    tag: "Trash",
    summary: "Read the effective retention period for a project's recycle bin",
    access: "data.erase",
    mcp: { not: "Recycle-bin management belongs to the operator interface" },
    response: trashPolicy,
    run: ({ principal, params }) => getProjectTrashPolicy(principal, params.projectId ?? ""),
  },
  {
    id: "trash.project_policy_set",
    method: "PUT",
    path: "/projects/{projectId}/trash/policy",
    tag: "Trash",
    summary: "Set a project's retention period and explicitly confirm a shorter period",
    access: "data.erase",
    mcp: { not: "Recycle-bin management belongs to the operator interface" },
    body: projectTrashPolicyWrite,
    response: trashPolicy,
    run: ({ principal, params, input }) =>
      setProjectTrashPolicy(principal, params.projectId ?? "", input),
  },
  {
    id: "trash.policy_get",
    method: "GET",
    path: "/trash/policy",
    tag: "Trash",
    summary: "Read the installation-wide ticket recycle-bin retention period",
    access: "owner",
    mcp: { not: "Recycle-bin management belongs to the operator interface" },
    response: trashPolicy,
    run: ({ principal }) => getTrashPolicy(principal),
  },
  {
    id: "trash.policy_set",
    method: "PUT",
    path: "/trash/policy",
    tag: "Trash",
    summary: "Set the ticket recycle-bin retention period in days",
    access: "owner",
    mcp: { not: "Recycle-bin management belongs to the operator interface" },
    body: trashPolicy,
    response: trashPolicy,
    run: ({ principal, input }) => setTrashPolicy(principal, input),
  },
];
