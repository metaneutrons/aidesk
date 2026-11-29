import { z } from "zod";
import { knowledgeQuery } from "../../knowledge";
import {
  createIssueDraft,
  discardIssueDraft,
  draftInput,
  draftUpdate,
  linkInput,
  linkIssue,
  listIssues,
  publishInput,
  publishIssue,
  reconcileIssueDraft,
  refreshIssues,
  searchIssues,
  unlinkIssue,
  updateIssueDraft,
} from "../../issues";
import * as out from "../schemas";
import type { Route } from "../route-types";

export const IssuesRoutes: Route[] = [
  {
    id: "issues.list",
    mcp: { tool: "tickets_issues" },
    method: "GET",
    path: "/tickets/{ticketId}/issues",
    tag: "Issues",
    summary:
      "The repositories of the project that can hold issues (none: nothing to offer), the issues linked to the ticket with their last known state, and the drafts of issues. Closing an issue changes nothing about the ticket",
    access: "ticket.read",
    response: out.issuesOut,
    run: ({ principal, params }) => listIssues(principal, params.ticketId ?? ""),
  },
  {
    id: "issues.search",
    mcp: { tool: "tickets_issue_search" },
    method: "GET",
    path: "/tickets/{ticketId}/issues/search",
    tag: "Issues",
    summary:
      "Search the issues of the repositories of the project for words. A repository that does not answer is listed under problems",
    access: "ticket.read",
    query: z.object({ q: knowledgeQuery.describe("Words to search for") }),
    response: out.issueSearchOut,
    run: ({ principal, params, query }) =>
      searchIssues(principal, params.ticketId ?? "", query.get("q")),
  },
  {
    id: "issues.link",
    mcp: { tool: "tickets_link_issue" },
    method: "POST",
    path: "/tickets/{ticketId}/issues/link",
    tag: "Issues",
    summary:
      "Link the ticket to an issue of one of the project's repositories. Needs ticket.note. Linking twice is one link; nothing is written to the repository",
    access: "ticket.note",
    body: linkInput,
    response: z.object({
      id: z.uuid(),
      repository: z.string(),
      number: z.number().int(),
      created: z.boolean(),
    }),
    run: ({ principal, params, input }) => linkIssue(principal, params.ticketId ?? "", input),
  },
  {
    id: "issues.unlink",
    mcp: { not: "Removing a link is a decision of a person" },
    method: "POST",
    path: "/tickets/{ticketId}/issues/{linkId}/unlink",
    tag: "Issues",
    summary: "Remove the link between the ticket and an issue; the issue stays as it is",
    access: "ticket.note",
    response: z.object({ removed: z.literal(true) }),
    run: ({ principal, params }) =>
      unlinkIssue(principal, params.ticketId ?? "", params.linkId ?? ""),
  },
  {
    id: "issues.refresh",
    mcp: { tool: "tickets_refresh_issues" },
    method: "POST",
    path: "/tickets/{ticketId}/issues/refresh",
    tag: "Issues",
    summary:
      "Read the state of the linked issues again. One that cannot be read keeps its last known state and says why it was not refreshed",
    access: "ticket.read",
    response: out.issuesOut,
    run: ({ principal, params }) => refreshIssues(principal, params.ticketId ?? ""),
  },
  {
    id: "issues.draft_create",
    mcp: { tool: "tickets_create_issue_draft" },
    method: "POST",
    path: "/tickets/{ticketId}/issue-drafts",
    tag: "Issues",
    summary:
      "Write a draft of an issue for a repository of the project. Needs ticket.note. Nothing of the ticket is added to it, and nothing is published: a person with github.publish does that after reading it",
    access: "ticket.note",
    body: draftInput,
    response: z.object({ id: z.uuid(), version: z.number().int() }),
    status: 201,
    run: ({ principal, params, input }) =>
      createIssueDraft(principal, params.ticketId ?? "", input),
  },
  {
    id: "issues.draft_update",
    mcp: { not: "A draft is changed by the person who is writing it" },
    method: "PUT",
    path: "/issue-drafts/{draftId}",
    tag: "Issues",
    summary:
      "Change the title and the text of a draft that was not published. Names the version that was read",
    access: "ticket.note",
    body: draftUpdate,
    response: z.object({ id: z.uuid(), version: z.number().int() }),
    run: ({ principal, params, input }) => updateIssueDraft(principal, params.draftId ?? "", input),
  },
  {
    id: "issues.draft_discard",
    mcp: { not: "Discarding a draft is a decision of a person" },
    method: "POST",
    path: "/issue-drafts/{draftId}/discard",
    tag: "Issues",
    summary: "Discard a draft that was not published",
    access: "ticket.note",
    response: z.object({ discarded: z.literal(true) }),
    run: ({ principal, params }) => discardIssueDraft(principal, params.draftId ?? ""),
  },
  {
    id: "issues.publish",
    mcp: { not: "Writing to a repository is a decision of a person with the right to publish" },
    method: "POST",
    path: "/issue-drafts/{draftId}/publish",
    tag: "Issues",
    summary:
      "Publish a draft as an issue of its repository, exactly as it is written, with the right github.publish. A draft is published once: asking again returns the same issue. When GitHub refuses, the draft stays for another try; when the outcome is unknown the state is uncertain and the repository has to be checked (reconcile) before another try",
    access: "github.publish",
    body: publishInput,
    response: out.issuePublishOut,
    run: ({ principal, params, input }) => publishIssue(principal, params.draftId ?? "", input),
  },
  {
    id: "issues.reconcile",
    mcp: { not: "Looking up a publication is part of the decision to publish" },
    method: "POST",
    path: "/issue-drafts/{draftId}/reconcile",
    tag: "Issues",
    summary:
      "Look for the issue that a publication of unknown outcome may have created. Found: the draft is published and linked. Not found: it is failed and can be published again",
    access: "github.publish",
    response: out.issuePublishOut.partial({ version: true, errorCode: true }),
    run: ({ principal, params }) => reconcileIssueDraft(principal, params.draftId ?? ""),
  },
];
