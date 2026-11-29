import { z } from "zod";
import { getWorkspaceControls, setWorkspaceControls, workspaceInput } from "../../agent-controls";
import {
  ssoDeleteInput,
  ssoProvisioningInput,
  ssoRegisterInput,
  ssoUpdateInput,
} from "../../../domain/sso";
import {
  deleteSsoProvider,
  setSsoProvisioning,
  disableSsoProvider,
  enableSsoProvider,
  listSsoProviders,
  registerSsoProvider,
  requestSsoDomainRecord,
  testSsoProvider,
  updateSsoProvider,
  verifySsoDomain,
} from "../../sso-providers";
import { limitsInput } from "../../../domain/limits";
import { portalDomainInput } from "../../../domain/portal-domains";
import {
  addInstallationPortalDomain,
  listInstallationPortalDomains,
  removeInstallationPortalDomain,
  verifyInstallationPortalDomain,
} from "../../portal-domains";
import { readLimits, setLimits } from "../../limits";
import { keyStatus, keyStatusOut, rotateKeys } from "../../key-rotation";
import {
  applyUpdate,
  checkUpdates,
  scheduleInput,
  setUpdateSchedule,
  updateStatus,
  updatesOut,
} from "../../updates";
import * as out from "../schemas";
import type { Route } from "../route-types";
import { list } from "../route-helpers";

export const WorkspaceRoutes: Route[] = [
  {
    id: "keys.status",
    mcp: { not: "The keys of the installation are the owner's" },
    method: "GET",
    path: "/workspace/keys",
    tag: "Workspace",
    summary:
      "What still depends on the previous encryption key and the previous secret of the installation, by group of stored values; only the owner. Nothing is changed",
    access: "owner",
    response: keyStatusOut,
    run: ({ principal }) => keyStatus(principal),
  },
  {
    id: "keys.rotate",
    mcp: { not: "The keys of the installation are the owner's" },
    method: "POST",
    path: "/workspace/keys/rotate",
    tag: "Workspace",
    summary:
      "Re-protect every stored value that still depends on the previous key with the current one, one by one; only the owner, and only while a previous key is set in the environment. A value that no key opens is left as it is, and a run that stops can be repeated",
    access: "owner",
    response: keyStatusOut,
    run: ({ principal }) => rotateKeys(principal),
  },
  {
    id: "workspace.controls_get",
    mcp: { not: "The switches of the whole workspace are for its owner" },
    method: "GET",
    path: "/workspace/controls",
    tag: "Workspace",
    summary: "The stop of managed agents and the pause of outgoing mail for the whole workspace",
    access: "owner",
    response: z.object({ stopAutonomous: z.boolean(), pauseOutgoing: z.boolean() }),
    run: ({ principal }) => getWorkspaceControls(principal),
  },
  {
    id: "workspace.controls_set",
    mcp: { not: "The switches of the whole workspace are for its owner" },
    method: "PUT",
    path: "/workspace/controls",
    tag: "Workspace",
    summary:
      "Stop all managed agents or pause all outgoing mail, for every project. Naming one switch leaves the other as it is",
    access: "owner",
    body: workspaceInput,
    response: z.object({ stopAutonomous: z.boolean(), pauseOutgoing: z.boolean() }),
    run: ({ principal, input }) => setWorkspaceControls(principal, input),
  },
  {
    id: "workspace.portal_domains_list",
    mcp: {
      not: "The names of the customer page are configuration of the installation, for its owner",
    },
    method: "GET",
    path: "/portal-domains",
    tag: "Workspace",
    summary:
      "The names of the installation for the customer page: they serve every project that has no name of its own. Only the owner",
    access: "owner",
    response: list(out.portalDomain),
    run: ({ principal }) => listInstallationPortalDomains(principal),
  },
  {
    id: "workspace.portal_domains_add",
    mcp: {
      not: "The names of the customer page are configuration of the installation, for its owner",
    },
    method: "POST",
    path: "/portal-domains",
    tag: "Workspace",
    summary:
      "Claim a name for the whole installation. It serves the customer page only after the text record that the answer names exists in the DNS and the claim is verified",
    access: "owner",
    body: portalDomainInput,
    response: out.portalDomain,
    status: 201,
    run: ({ principal, input }) => addInstallationPortalDomain(principal, input),
  },
  {
    id: "workspace.portal_domains_verify",
    mcp: {
      not: "The names of the customer page are configuration of the installation, for its owner",
    },
    method: "POST",
    path: "/portal-domains/{domainId}/verify",
    tag: "Workspace",
    summary:
      "Look for the text record of a claim of the installation in the DNS; it can be asked again",
    access: "owner",
    response: out.portalDomainChecked,
    run: ({ principal, params }) =>
      verifyInstallationPortalDomain(principal, params.domainId ?? ""),
  },
  {
    id: "workspace.portal_domains_remove",
    mcp: {
      not: "The names of the customer page are configuration of the installation, for its owner",
    },
    method: "POST",
    path: "/portal-domains/{domainId}/remove",
    tag: "Workspace",
    summary:
      "Remove a name of the installation. Links that were sent with it keep working on the shared address",
    access: "owner",
    response: z.object({ removed: z.boolean(), host: z.string() }),
    run: ({ principal, params }) =>
      removeInstallationPortalDomain(principal, params.domainId ?? ""),
  },
  {
    id: "sso.providers_list",
    mcp: { not: "Identity providers are configuration of the installation, for its owner" },
    method: "GET",
    path: "/sso-providers",
    tag: "Workspace",
    summary:
      "The identity providers (OIDC and SAML) with their domain, state and the operators linked to each; only the owner",
    access: "owner",
    response: list(out.ssoProviderOut),
    run: ({ principal }) => listSsoProviders(principal),
  },
  {
    id: "sso.providers_register",
    mcp: { not: "Identity providers are configuration of the installation, for its owner" },
    method: "POST",
    path: "/sso-providers",
    tag: "Workspace",
    summary:
      "Register an OIDC or a SAML provider. It signs nobody in until the domain is verified with the text record that the answer names. The secret of the client is never returned",
    access: "owner",
    body: ssoRegisterInput,
    response: out.ssoRegisteredOut,
    status: 201,
    run: ({ principal, input, request }) => registerSsoProvider(principal, request.headers, input),
  },
  {
    id: "sso.providers_update",
    mcp: { not: "Identity providers are configuration of the installation, for its owner" },
    method: "PUT",
    path: "/sso-providers/{providerId}",
    tag: "Workspace",
    summary:
      "Change the domain (which asks for a new proof), the secret of an OIDC client or its scopes. A change of the issuer or the client id is not offered: register a new provider",
    access: "owner",
    body: ssoUpdateInput,
    response: out.ssoProviderOut,
    run: ({ principal, params, input, request }) =>
      updateSsoProvider(principal, request.headers, params.providerId ?? "", input),
  },
  {
    id: "sso.providers_domain_record",
    mcp: { not: "Identity providers are configuration of the installation, for its owner" },
    method: "POST",
    path: "/sso-providers/{providerId}/domain-record",
    tag: "Workspace",
    summary: "The text record that proves the domain of a provider, as it is now asked for",
    access: "owner",
    response: out.ssoRecordOut,
    run: ({ principal, params, request }) =>
      requestSsoDomainRecord(principal, request.headers, params.providerId ?? ""),
  },
  {
    id: "sso.providers_verify_domain",
    mcp: { not: "Identity providers are configuration of the installation, for its owner" },
    method: "POST",
    path: "/sso-providers/{providerId}/verify-domain",
    tag: "Workspace",
    summary:
      "Look for the text record in the DNS; when it is there the provider may sign operators in. It can be asked again. A provider that is switched off is switched on instead (409)",
    access: "owner",
    response: out.ssoVerifiedOut,
    run: ({ principal, params, request }) =>
      verifySsoDomain(principal, request.headers, params.providerId ?? ""),
  },
  {
    id: "sso.providers_test",
    mcp: { not: "Identity providers are configuration of the installation, for its owner" },
    method: "POST",
    path: "/sso-providers/{providerId}/test",
    tag: "Workspace",
    summary:
      "Check a provider without signing anybody in: its documents can be read and agree with the registration, and the certificate is not about to end",
    access: "owner",
    response: out.ssoTestOut,
    run: ({ principal, params }) => testSsoProvider(principal, params.providerId ?? ""),
  },
  {
    id: "sso.providers_disable",
    mcp: { not: "Identity providers are configuration of the installation, for its owner" },
    method: "POST",
    path: "/sso-providers/{providerId}/disable",
    tag: "Workspace",
    summary:
      "Switch a provider off: nobody signs in through it, and nothing else is changed. The operators stay linked",
    access: "owner",
    response: out.ssoProviderOut,
    run: ({ principal, params }) => disableSsoProvider(principal, params.providerId ?? ""),
  },
  {
    id: "sso.providers_enable",
    mcp: { not: "Identity providers are configuration of the installation, for its owner" },
    method: "POST",
    path: "/sso-providers/{providerId}/enable",
    tag: "Workspace",
    summary:
      "Switch a provider on again; its domain is verified again if it was verified before it was switched off",
    access: "owner",
    response: out.ssoProviderOut,
    run: ({ principal, params }) => enableSsoProvider(principal, params.providerId ?? ""),
  },
  {
    id: "sso.providers_provisioning",
    mcp: { not: "Identity providers are configuration of the installation, for its owner" },
    method: "POST",
    path: "/sso-providers/{providerId}/provisioning",
    tag: "Workspace",
    summary:
      "Let a provider create an operator for a person who signs in through it and has none (`enabled`), or stop that. Off for a new provider. The address has to be in the verified domain of the provider, and the new operator has no access to any project",
    access: "owner",
    body: ssoProvisioningInput,
    response: out.ssoProviderOut,
    run: ({ principal, params, input }) =>
      setSsoProvisioning(principal, params.providerId ?? "", input),
  },
  {
    id: "sso.providers_delete",
    mcp: { not: "Identity providers are configuration of the installation, for its owner" },
    method: "POST",
    path: "/sso-providers/{providerId}/delete",
    tag: "Workspace",
    summary:
      "Delete a provider; the operators who signed in through it lose that way in. Its identifier has to be given as `confirm`",
    access: "owner",
    body: ssoDeleteInput,
    response: out.ssoDeletedOut,
    run: ({ principal, params, input, request }) =>
      deleteSsoProvider(principal, request.headers, params.providerId ?? "", input),
  },
  {
    id: "workspace.limits_get",
    mcp: { not: "The limits of the whole workspace are for its owner" },
    method: "GET",
    path: "/workspace/limits",
    tag: "Workspace",
    summary:
      "The limits that an owner sets: files at intake and in the portal, the length of a session and of a portal link",
    access: "owner",
    response: out.workspaceLimits,
    run: ({ principal }) => readLimits(principal),
  },
  {
    id: "workspace.limits_set",
    mcp: { not: "The limits of the whole workspace are for its owner" },
    method: "PUT",
    path: "/workspace/limits",
    tag: "Workspace",
    summary:
      "Set one or more limits; the others stay as they are. A change applies to what comes after it (a session that is running keeps its end) and is audited",
    access: "owner",
    body: limitsInput,
    response: out.workspaceLimits,
    run: ({ principal, input }) => setLimits(principal, input),
  },
  {
    id: "updates.status",
    mcp: { not: "The updates of the installation are the owner's" },
    method: "GET",
    path: "/workspace/updates",
    tag: "Workspace",
    summary:
      "The version that runs, the latest release, the step of an update that is under way and the maintenance window, as the updater of a Compose installation reports them; only the owner. Without an updater, or when it does not answer, the answer says which. Where Coolify runs the installation, `managedBy` is `coolify`, no updater is asked, and nothing can be installed or scheduled: it is updated there by deploying again. Nothing is changed",
    access: "owner",
    response: updatesOut,
    run: ({ principal }) => updateStatus(principal),
  },
  {
    id: "updates.check",
    mcp: { not: "The updates of the installation are the owner's" },
    method: "POST",
    path: "/workspace/updates/check",
    tag: "Workspace",
    summary:
      "Ask the updater to look for a new release now. The result is in the status that follows; only the owner",
    access: "owner",
    response: updatesOut,
    run: ({ principal }) => checkUpdates(principal),
  },
  {
    id: "updates.apply",
    mcp: { not: "The updates of the installation are the owner's" },
    method: "POST",
    path: "/workspace/updates/apply",
    tag: "Workspace",
    summary:
      "Install the release that the updater found: the image is checked by its signature, the database is backed up, the web server and the worker are replaced, and the previous image comes back if the new one does not become ready. The desk is unavailable for a short time. Only the owner, only when a release is waiting and nothing else runs; audited",
    access: "owner",
    response: updatesOut,
    run: ({ principal }) => applyUpdate(principal),
  },
  {
    id: "updates.schedule",
    mcp: { not: "The updates of the installation are the owner's" },
    method: "PUT",
    path: "/workspace/updates/schedule",
    tag: "Workspace",
    summary:
      "Set whether a release that is waiting is installed by itself, and the time of day and the time zone of that maintenance window. Only the owner, not while an operation runs; audited",
    access: "owner",
    body: scheduleInput,
    response: updatesOut,
    run: ({ principal, input }) => setUpdateSchedule(principal, input),
  },
];
