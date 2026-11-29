import { z } from "zod";
import { issuePortalGrant, portalLinkInput, portalUrl, revokePortalGrant } from "../../portal";
import { portalDomainInput } from "../../../domain/portal-domains";
import {
  addPortalDomain,
  listPortalDomains,
  removePortalDomain,
  verifyPortalDomain,
} from "../../portal-domains";
import * as out from "../schemas";
import type { Route } from "../route-types";
import { list } from "../route-helpers";

export const PortalRoutes: Route[] = [
  {
    id: "tickets.portal_link",
    mcp: { not: "A portal link is a credential for the customer's page" },
    method: "POST",
    path: "/tickets/{ticketId}/portal-link",
    tag: "Customer portal",
    summary: "Issue the portal link of the ticket's requester; it is shown once",
    access: "ticket.reply",
    body: portalLinkInput,
    response: out.portalLinkOut,
    status: 201,
    headers: { "Cache-Control": "no-store" },
    run: async ({ principal, params, input }) => {
      const grant = await issuePortalGrant(principal, params.ticketId ?? "", input);
      return { url: await portalUrl(grant.token, grant.projectId), expiresAt: grant.expiresAt };
    },
  },
  {
    id: "tickets.portal_revoke",
    mcp: { not: "A portal link is a credential for the customer's page" },
    method: "POST",
    path: "/tickets/{ticketId}/portal-link/revoke",
    tag: "Customer portal",
    summary: "Disable the portal link of the ticket's requester",
    access: "ticket.reply",
    response: z.object({ revoked: z.boolean() }),
    run: ({ principal, params }) => revokePortalGrant(principal, params.ticketId ?? ""),
  },
  {
    id: "portal_domains.list",
    mcp: {
      not: "The names of the customer page are configuration of the installation, for people",
    },
    method: "GET",
    path: "/projects/{projectId}/portal-domains",
    tag: "Customer portal",
    summary:
      "The names under which the customer page of the project is reached next to the shared address, with the record that proves each",
    access: "project.manage",
    response: list(out.portalDomain),
    run: ({ principal, params }) => listPortalDomains(principal, params.projectId ?? ""),
  },
  {
    id: "portal_domains.add",
    mcp: {
      not: "The names of the customer page are configuration of the installation, for people",
    },
    method: "POST",
    path: "/projects/{projectId}/portal-domains",
    tag: "Customer portal",
    summary:
      "Claim a name for the customer page. It serves the page only after the text record that the answer names exists in the DNS and the claim is verified",
    access: "project.manage",
    body: portalDomainInput,
    response: out.portalDomain,
    status: 201,
    run: ({ principal, params, input }) =>
      addPortalDomain(principal, params.projectId ?? "", input),
  },
  {
    id: "portal_domains.verify",
    mcp: {
      not: "The names of the customer page are configuration of the installation, for people",
    },
    method: "POST",
    path: "/projects/{projectId}/portal-domains/{domainId}/verify",
    tag: "Customer portal",
    summary:
      "Look for the text record of a claim in the DNS; when it is there the name is valid for this project, and it can be asked again as often as needed",
    access: "project.manage",
    response: out.portalDomainChecked,
    run: ({ principal, params }) =>
      verifyPortalDomain(principal, params.projectId ?? "", params.domainId ?? ""),
  },
  {
    id: "portal_domains.remove",
    mcp: {
      not: "The names of the customer page are configuration of the installation, for people",
    },
    method: "POST",
    path: "/projects/{projectId}/portal-domains/{domainId}/remove",
    tag: "Customer portal",
    summary:
      "Remove a name. Links that were sent with it stop working on it and keep working on the shared address",
    access: "project.manage",
    response: z.object({ removed: z.boolean(), host: z.string() }),
    run: ({ principal, params }) =>
      removePortalDomain(principal, params.projectId ?? "", params.domainId ?? ""),
  },
];
