import { z } from "zod";
import { exportProcessing, getProcessing, listProcessing } from "../../processing";
import { processingOverview } from "../../../domain/processing";
import {
  eraseRequester,
  eraseTicket,
  previewRequesterErasure,
  previewTicketErasure,
} from "../../erasure";
import {
  erasureConfirm,
  erasurePreview,
  erasureResult,
  requesterConfirm,
  requesterQuery,
} from "../../../domain/erasure";
import { exportRequester, reviewRequesterDrafts } from "../../requester-export";
import {
  requesterDraftReviewInput,
  requesterDraftReviewOut,
  requesterExportInput,
} from "../../../domain/requester-export";
import { previewRetention } from "../../retention";
import { retentionPreviewInput, retentionPreviewOut } from "../../../domain/retention";
import type { Route } from "../route-types";
import { csv } from "../route-helpers";

export const PrivacyRoutes: Route[] = [
  {
    id: "processing.list",
    mcp: { tool: "processing_list" },
    method: "GET",
    path: "/processing",
    tag: "Privacy",
    summary:
      "For every project whose configuration the caller may read: where the content of its tickets goes (mail connection, models by task, sources of knowledge, webhooks), what each receives and what is missing",
    access: "config.read",
    response: z.array(processingOverview),
    run: ({ principal }) => listProcessing(principal),
  },
  {
    id: "processing.get",
    mcp: { tool: "processing_get" },
    method: "GET",
    path: "/projects/{projectId}/processing",
    tag: "Privacy",
    summary:
      "Where the content of the tickets of a project goes: the entries with host, content classes, state and issues",
    access: "config.read",
    response: processingOverview,
    run: ({ principal, params }) => getProcessing(principal, params.projectId ?? ""),
  },
  {
    id: "processing.export",
    mcp: { not: "A file is not a tool result; processing_get reads the entries as data" },
    method: "GET",
    path: "/projects/{projectId}/processing/export",
    tag: "Privacy",
    summary:
      "The same list as a CSV file for the records of processing; the export is an entry of the audit",
    access: "config.read",
    binary: true,
    run: async ({ principal, params }) =>
      csv(await exportProcessing(principal, params.projectId ?? "")),
  },
  {
    id: "erasure.ticket_preview",
    mcp: { not: "An erasure cannot be undone, so a person does it after reading what goes" },
    method: "GET",
    path: "/tickets/{ticketId}/erasure",
    tag: "Privacy",
    summary:
      "What erasing a ticket would remove, and what is out of reach (webhook events delivered, issues created, exports)",
    access: "data.erase",
    response: erasurePreview,
    run: ({ principal, params }) => previewTicketErasure(principal, params.ticketId ?? ""),
  },
  {
    id: "erasure.ticket",
    mcp: { not: "An erasure cannot be undone, so a person does it after reading what goes" },
    method: "POST",
    path: "/tickets/{ticketId}/erase",
    tag: "Privacy",
    summary:
      "Erase a ticket from the database and the storage; names the counts that the preview gave, and a different count is a conflict. requireJunk:true also conflicts if a spam ticket was restored before deletion",
    access: "data.erase",
    body: erasureConfirm,
    response: erasureResult,
    run: ({ principal, params, input }) => eraseTicket(principal, params.ticketId ?? "", input),
  },
  {
    id: "erasure.requester_preview",
    mcp: { not: "An erasure cannot be undone, so a person does it after reading what goes" },
    method: "GET",
    path: "/projects/{projectId}/erasure/requester",
    tag: "Privacy",
    summary:
      "What erasing everything about a requester (their tickets, portal records and mail) would remove",
    access: "data.erase",
    query: requesterQuery,
    response: erasurePreview,
    run: ({ principal, params, query }) =>
      previewRequesterErasure(principal, params.projectId ?? "", Object.fromEntries(query)),
  },
  {
    id: "erasure.requester",
    mcp: { not: "An erasure cannot be undone, so a person does it after reading what goes" },
    method: "POST",
    path: "/projects/{projectId}/erasure/requester",
    tag: "Privacy",
    summary:
      "Erase everything about a requester; names the counts that the preview gave, and a different count is a conflict",
    access: "data.erase",
    body: requesterConfirm,
    response: erasureResult,
    run: ({ principal, params, input }) => eraseRequester(principal, params.projectId ?? "", input),
  },
  {
    id: "requester.export_review",
    mcp: {
      not: "Internal operator drafts are reviewed separately before an authorized requester export",
    },
    method: "POST",
    path: "/projects/{projectId}/requester-export/review",
    tag: "Privacy",
    summary:
      "Read operator-written drafts that match a requester, in a separate review step before the requester export may include them; the review is audited without its content or address",
    access: "data.export",
    body: requesterDraftReviewInput,
    response: requesterDraftReviewOut,
    run: ({ principal, params, input }) =>
      reviewRequesterDrafts(principal, params.projectId ?? "", input),
  },
  {
    id: "requester.export",
    mcp: { not: "A file is not a tool result, and it holds the personal data of one person" },
    method: "POST",
    path: "/projects/{projectId}/requester-export",
    tag: "Privacy",
    summary:
      "What the system holds about one requester of the project as a .zip file for a request for information. Every matching operator-written draft needs a separate review and explicit include or withhold choice; the decision is bound to the reviewed version and content. The archive is made for the request and kept nowhere; its manifest reports unavailable objects and draft counts without listing withheld drafts",
    access: "data.export",
    body: requesterExportInput,
    binary: true,
    run: async ({ principal, params, input }) => {
      const file = await exportRequester(principal, params.projectId ?? "", input);
      return new Response(new Uint8Array(file.content), {
        headers: {
          "Content-Type": "application/zip",
          "Content-Length": String(file.content.length),
          "Content-Disposition": `attachment; filename="${file.filename}"`,
          "X-Export-Digest": file.digest,
          "X-Export-Complete": String(file.complete),
          "X-Export-Missing-Objects": String(file.counts.missingObjects),
          "X-Export-Withheld-Drafts": String(file.counts.operatorDraftsWithheld),
          "X-Content-Type-Options": "nosniff",
          "Cache-Control": "private, no-store",
        },
      });
    },
  },
  {
    id: "retention.preview",
    mcp: { tool: "retention_preview" },
    method: "POST",
    path: "/projects/{projectId}/retention/preview",
    tag: "Privacy",
    summary:
      "A dry run: what the given retention periods (days, or null for none, for tickets, attachments, originals, translations and aiRuns) would remove now. Nothing is changed. Setting or shortening a period in the configuration needs a person with config.approve",
    access: "config.read",
    body: retentionPreviewInput,
    response: retentionPreviewOut,
    run: ({ principal, params, input }) =>
      previewRetention(principal, params.projectId ?? "", input),
  },
];
