import { designResponse, emailDesignConfig } from "../../../domain/email-design";
import {
  emailDesignGenerateInput,
  emailDesignGenerateResponse,
  generateEmailDesign,
} from "../../email-design-assist";
import {
  emailDesignLogoInput,
  emailDesignLogoResponse,
  saveEmailDesignLogo,
} from "../../email-design-logo";
import {
  createEmailDesign,
  getTestMail,
  listEmailDesigns,
  previewEmail,
  previewInput,
  selectEmailDesign,
  selectInput,
  sendTestMail,
  testMailInput,
} from "../../email-design";
import * as out from "../schemas";
import type { Route } from "../route-types";
import { list } from "../route-helpers";

export const EmailDesignsRoutes: Route[] = [
  {
    id: "designs.list",
    mcp: { not: "The mail design of a project is set by people" },
    method: "GET",
    path: "/projects/{projectId}/designs",
    tag: "Email designs",
    summary: "List the saved versions of the mail design and which one is active",
    access: "project.read",
    response: list(out.designOut),
    run: ({ principal, params }) =>
      listEmailDesigns(principal, params.projectId ?? "").then((rows) => rows.map(designResponse)),
  },
  {
    id: "designs.test_status",
    mcp: { not: "Belongs to the test mail of a person" },
    method: "GET",
    path: "/test-mails/{jobId}",
    tag: "Email designs",
    summary: "How a test mail went; visible to the person who asked for it",
    access: "project.manage",
    response: out.testMailStatus,
    run: ({ principal, params }) => getTestMail(principal, params.jobId ?? ""),
  },
  {
    id: "designs.create",
    mcp: { not: "The mail design of a project is set by people" },
    method: "POST",
    path: "/projects/{projectId}/designs",
    tag: "Email designs",
    summary: "Save a new version of the mail design",
    access: "project.manage",
    body: emailDesignConfig,
    response: out.versionOnly,
    status: 201,
    run: ({ principal, params, input }) =>
      createEmailDesign(principal, params.projectId ?? "", input),
  },
  {
    id: "designs.generate",
    mcp: { not: "An operator reviews the generated mail design before saving it" },
    method: "POST",
    path: "/projects/{projectId}/designs/generate",
    tag: "Email designs",
    summary:
      "Generate an editable mail design draft in all supported languages using the project's AI profile",
    access: "project.manage",
    rateLimited: true,
    body: emailDesignGenerateInput,
    response: emailDesignGenerateResponse,
    run: ({ principal, params, input }) =>
      generateEmailDesign(principal, params.projectId ?? "", input).then(designResponse),
  },
  {
    id: "designs.logo",
    mcp: { not: "The mail design of a project is set by people" },
    method: "POST",
    path: "/projects/{projectId}/designs/logo",
    tag: "Email designs",
    summary: "Import a static SVG logo as a project-scoped PNG asset",
    access: "project.manage",
    body: emailDesignLogoInput,
    response: emailDesignLogoResponse,
    run: ({ principal, params, input }) =>
      saveEmailDesignLogo(principal, params.projectId ?? "", input),
  },
  {
    id: "designs.select",
    mcp: { not: "The mail design of a project is set by people" },
    method: "POST",
    path: "/projects/{projectId}/designs/select",
    tag: "Email designs",
    summary: "Select the design for mail sent from now on (0 is the built-in design)",
    access: "project.manage",
    body: selectInput,
    response: out.versionOnly,
    run: ({ principal, params, input }) =>
      selectEmailDesign(
        principal,
        params.projectId ?? "",
        (input as { version?: unknown }).version,
      ),
  },
  {
    id: "designs.preview",
    mcp: { not: "The mail design of a project is set by people" },
    method: "POST",
    path: "/projects/{projectId}/designs/preview",
    tag: "Email designs",
    summary: "Render a sample mail with a saved version or a draft configuration",
    access: "project.read",
    body: previewInput,
    response: out.emailPreview,
    run: ({ principal, params, input }) => previewEmail(principal, params.projectId ?? "", input),
  },
  {
    id: "designs.test",
    mcp: { not: "A test mail goes to the person who asks" },
    method: "POST",
    path: "/projects/{projectId}/designs/test",
    tag: "Email designs",
    summary: "Send a test mail of a saved version or draft design to the caller",
    access: "project.manage",
    rateLimited: true,
    body: testMailInput,
    response: out.idOnly,
    status: 202,
    run: ({ principal, params, input }) => sendTestMail(principal, params.projectId ?? "", input),
  },
];
