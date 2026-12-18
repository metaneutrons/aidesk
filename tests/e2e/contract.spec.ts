import { randomUUID } from "node:crypto";
import type { APIRequestContext } from "@playwright/test";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { z } from "zod";
import { expect, remote, test } from "./fixtures";
import { certificates } from "../support/certificates";
// Contract tests for the published API definition. The definition is read from
// the running application, exactly as a client reads it, and every answer is
// checked against it with a JSON Schema validator that has nothing to do with the
// zod schemas the server builds the definition from. A route that answers a shape
// its definition does not describe fails here, in CI, with real data behind it.
type Json = Record<string, unknown>;
const documentSchema = z.object({
  paths: z.record(z.string(), z.record(z.string(), z.looseObject({ operationId: z.string() }))),
  components: z.looseObject({}),
});
type Document = z.infer<typeof documentSchema>;
const methods = ["get", "post", "put", "delete"];
// The validator takes the document as it is: references into `components` resolve
// against the schema's own root, so every schema is compiled with them attached.
function validator(document: Document) {
  const Ajv = (Ajv2020 as unknown as { default?: typeof Ajv2020 }).default ?? Ajv2020;
  const ajv = new Ajv({ strict: false, allErrors: true });
  const formats = (addFormats as unknown as { default?: typeof addFormats }).default ?? addFormats;
  formats(ajv);
  const components = document.components as Record<string, Record<string, Json>>;
  const operations = Object.entries(document.paths).flatMap(([path, item]) =>
    Object.entries(item)
      .filter(([method]) => methods.includes(method))
      .map(([method, operation]) => ({ path, method: method.toUpperCase(), operation })),
  );
  // The schema a status code of an operation promises, or null for a file.
  const schemaOf = (operation: Json, status: number): Json | null => {
    const responses = operation.responses as Record<string, Json>;
    let response = responses[String(status)];
    if (!response)
      throw new Error(`${String(operation.operationId)} does not document ${String(status)}`);
    const ref = response.$ref;
    if (typeof ref === "string")
      response = components.responses?.[ref.split("/").pop() ?? ""] ?? {};
    const content = response.content as Record<string, { schema: Json }> | undefined;
    const schema = content?.["application/json"]?.schema;
    return schema ? { ...schema, components } : null;
  };
  const check = (operation: Json, status: number, body: unknown, mutate?: (s: Json) => Json) => {
    const schema = schemaOf(operation, status);
    if (!schema) return [];
    const valid = ajv.compile(mutate ? mutate(schema) : schema);
    return valid(body)
      ? []
      : (valid.errors ?? []).map((e) => `${e.instancePath} ${e.message ?? ""}`);
  };
  return { operations, check };
}
const publishedDefinition = async (request: APIRequestContext) =>
  documentSchema.parse(await (await request.get("/api/v1/openapi.json")).json());
// What is not exercised with a success answer, and why. A route that is not here
// and not called below fails the test that counts them.
const notCalled: Record<string, string> = {
  "trash.policy_set":
    "changes the installation-wide retention period; covered by the trash policy tests",
  "operator.push_config_set":
    "changes the installation-wide relay and may contact an external service; covered by the push setup tests",
  "signin.session_end":
    "ends a session of the person and needs a second one; covered by the sign-in tests and the sign-in spec",
  "projects.create": "creates a project of the instance; the shape is checked by the invalid call",
  "operators.create":
    "creates an operator of the instance; the shape is checked by the invalid call",
  "operators.grant": "changes the rights of an operator; the shape is checked by the invalid call",
  "operators.active": "disables an operator; the shape is checked by the invalid call",
  "config.decide": "needs a pending proposal, which the sign-in of the fixture cannot make",
  "ai_profiles.set": "needs a connection to a model provider; covered by the profile tests",
  "tickets.assist_draft":
    "needs an AI task that is set up and a model provider; covered by the draft tests",
  "connections.test": "makes a request to the host of the connection",
  "designs.test": "sends a mail; covered by the designs test",
  "designs.generate": "needs an enabled AI profile; covered with a mocked provider",
  "designs.test_status": "needs a queued test mail",
  "messages.original": "needs a stored original of a message",
  "messages.original_preview": "needs a stored original of a message",
  "messages.original_text": "needs a stored original of a message; covered by the attachments test",
  "attachments.get": "needs a stored attachment",
  "attachments.read": "needs a stored attachment; covered by the attachments test",
  "junk.get": "needs a mail in the junk folder",
  "junk.restore": "needs a mail in the junk folder",
  "tickets.outbound_assist":
    "uses a configured model provider; covered in the composition integration tests",
  "tickets.outbound": "queues outbound mail; covered by the outbound mail integration test",
  "tickets.junk": "moves a ticket of the fixture; covered by the desk test",
  "operations.job_resume": "needs a failed job of the fixture; covered by the work health tests",
  "tickets.restore": "needs a ticket in the junk folder",
  "audit.export":
    "answers a CSV file and not JSON, and the export is an entry of the audit; covered by the audit spec",
  "keys.rotate":
    "needs a previous key in the environment of the installation; covered by the key rotation tests",
  "updates.check": "asks the updater of the installation; covered by the updates tests and spec",
  "updates.apply":
    "replaces the containers of the installation; covered by the updates tests and spec",
  "updates.schedule":
    "sets the maintenance window of the installation; covered by the updates tests and spec",
  "requester.export":
    "answers a zip file and not JSON, and the export is an entry of the audit; covered by the export tests and the requester export spec",
  "erasure.ticket": "erases a ticket for good; covered by the erasure tests and the erase spec",
  "erasure.message_preview":
    "needs a message of the fixture; covered by the message erasure test and desk spec",
  "erasure.message":
    "erases one message for good; covered by the message erasure test and desk spec",
  "erasure.requester":
    "erases a requester for good; covered by the erasure tests and the erase spec",
  "processing.export":
    "answers a CSV file and not JSON, and the export is an entry of the audit; covered by the processing spec",
  "audit.workspace_export":
    "answers a CSV file and not JSON, and the export is an entry of the audit; covered by the audit spec",
  "workspace.limits_set":
    "sets a limit of the whole installation, which would change what the tests that run beside check; covered by the limits tests",
  "branding.logo_get": "answers an image and not JSON; covered by the tests of the branding",
  "projects.export_download": "answers a zip file and not JSON; covered by the tests of the export",
  "projects.delete":
    "cannot be undone and needs a project that is archived and exported; covered by the tests of the deletion",
  "workspace.controls_set":
    "sets a switch of the whole installation, which would stop the agents or the mail of the tests that run beside; covered by the controls tests",
  "tickets.translate_draft":
    "needs an AI task that is set up and a model provider; covered by the translation tests",
  "texts.translate":
    "needs an AI task that is set up and a model provider; covered by the translation tests",
  "issues.link": "needs a repository of the project that answers; covered by the issue tests",
  "issues.unlink": "needs a linked issue; covered by the issue tests",
  "issues.draft_create": "needs a repository of the project; covered by the issue tests",
  "issues.draft_update": "needs a draft of an issue; covered by the issue tests",
  "issues.draft_discard": "needs a draft of an issue; covered by the issue tests",
  "issues.publish": "writes to a repository; covered by the issue tests",
  "issues.reconcile": "reads a repository for a publication; covered by the issue tests",
  "messages.send_draft": "needs a draft by an agent; covered by the drafts test",
  "messages.discard_draft": "needs a draft by an agent; covered by the drafts test",
};
test.describe.configure({ mode: "serial" });
test.skip(({ browserName }) => browserName !== "chromium", "Protocol test; runs once.");
test("answers every documented route in the published shape, with real data", async ({
  page,
  desk,
  signIn,
  baseURL,
  request,
}) => {
  const headers = { origin: baseURL ?? "" };
  const { operations, check } = validator(await publishedDefinition(page.request));
  await signIn();
  const project = desk.projects.alpha.id;
  const ticket = desk.projects.alpha.tickets[0];
  const covered = new Set<string>();
  // Calls a route by its operation id, checks status and body against the
  // definition and returns the body.
  async function call(
    id: string,
    options: {
      params?: Record<string, string>;
      query?: Record<string, string>;
      data?: unknown;
      status?: number[];
      client?: APIRequestContext;
      bearer?: string;
    } = {},
  ): Promise<Json> {
    const found = operations.filter((entry) => entry.operation.operationId === id);
    expect(found, `${id} is in the definition once`).toHaveLength(1);
    const { path, method, operation } = found[0] ?? { path: "", method: "", operation: {} };
    const url = path.replace(/\{(\w+)\}/g, (_, name: string) => options.params?.[name] ?? "");
    const response = await (options.client ?? page.request).fetch(`/api/v1${url}`, {
      method,
      headers: options.bearer ? { ...headers, Authorization: "Bearer " + options.bearer } : headers,
      params: options.query ?? {},
      ...(options.data === undefined ? {} : { data: options.data }),
    });
    const text = await response.text();
    const diagnostic = id.startsWith("device_pairing.") ? id : `${id}: ${text}`;
    expect(options.status ?? [200, 201, 202], diagnostic).toContain(response.status());
    const body = (text ? JSON.parse(text) : {}) as Json;
    expect(check(operation, response.status(), body), diagnostic).toEqual([]);
    covered.add(id);
    return body;
  }
  // Native negotiation and pairing use a request context without browser cookies.
  await call("operator.client_capabilities", { client: request });
  const disposable = await call("device_pairing.create");
  await call("device_pairing.cancel", { params: { pairingId: String(disposable.pairingId) } });
  const challenge = await call("device_pairing.create");
  const device = await call("device_pairing.redeem", {
    client: request,
    data: { code: challenge.code, deviceName: "Contract device" },
  });
  const native = { client: request, bearer: String(device.token) };
  const deviceId = String((device.device as Json).id);
  const operatorId = String((device.operator as Json).id);
  await call("device_pairing.list", native);
  await call("tickets.queue", { ...native, query: { project, limit: "1" } });
  await call("tickets.inbox_views", { ...native, query: { view: "overdue", project } });
  await call("tickets.composer_context", { ...native, params: { projectId: project } });
  await call("operator.inbound_suggestion", { ...native, params: { ticketId: ticket } });

  await call("trash.policy_get");
  const projectPolicy = await call("trash.project_policy_get", { params: { projectId: project } });
  await call("trash.project_policy_set", {
    params: { projectId: project },
    data: { days: projectPolicy.days, expectedDays: projectPolicy.days },
  });
  await call("trash.list", { ...native, query: { project } });
  const folders = await call("folders.counts", { ...native, query: { project } });
  expect(folders.projects).toEqual([expect.objectContaining({ projectId: project })]);
  // Round-trip a live fixture and verify an outdated purge cannot erase the restored ticket.
  const trashTicket = { ...native, params: { ticketId: ticket } };
  await call("tickets.trash", trashTicket);
  const protectedTicket = await call("trash.get", trashTicket);
  expect(protectedTicket.sender).toBeNull();
  expect(protectedTicket.recipients).toEqual([]);
  await call("trash.restore", trashTicket);
  await call("trash.get", { ...trashTicket, status: [404] });
  await call("trash.erase", {
    ...trashTicket,
    data: { expectedTrashedAt: new Date().toISOString() },
    status: [404, 409],
  });
  // Emptying with the same outdated entry keeps the restored ticket and counts it as skipped.
  const emptied = await call("trash.empty", {
    ...native,
    data: { entries: [{ ticketId: ticket, expectedTrashedAt: new Date().toISOString() }] },
  });
  expect(emptied).toEqual({ erased: 0, skipped: 1 });

  const savedDraftId = randomUUID();
  const draftParams = { draftId: savedDraftId };
  const draft = await call("operator.drafts_put", {
    ...native,
    params: draftParams,
    data: {
      kind: "firstEmail",
      projectId: project,
      subject: "First email contract",
      recipientEmail: "",
      recipientName: "",
      contentMarkdown: "Saved on a paired device",
      snoozedUntil: null,
      expectedVersion: null,
    },
  });
  await call("operator.drafts_list");
  await call("operator.drafts_sync");
  await call("operator.drafts_discard", {
    params: draftParams,
    data: { expectedVersion: draft.version },
  });
  const projectParams = { projectId: project };
  const { version: expectedVersion, ...projectWorkspace } = await call(
    "operator.project_settings_get",
    { params: projectParams },
  );
  await call("operator.project_settings_put", {
    params: projectParams,
    data: { ...projectWorkspace, expectedVersion },
  });

  await call("operator.push_config_get");
  const registration = await call("operator.push_devices_register", {
    ...native,
    data: {
      platform: "apns",
      label: "Contract device",
      deviceToken: randomUUID().replaceAll("-", "").repeat(2),
    },
  });
  const pushId = String(registration.id);
  await call("operator.push_devices_list", native);
  await call("operator.push_devices_revoke", { ...native, params: { deviceId: pushId } });
  await call("operator.push_devices_owner_list", { params: { operatorId } });
  await call("operator.push_devices_owner_revoke", { params: { operatorId, deviceId: pushId } });
  const beforeNativeNote = await call("tickets.get", { params: { ticketId: ticket } });
  const nativeNoteDraftId = randomUUID();
  const nativeNoteDraft = await call("operator.drafts_put", {
    ...native,
    params: { draftId: nativeNoteDraftId },
    data: {
      kind: "note",
      projectId: project,
      ticketId: ticket,
      baseTicketRevision: (beforeNativeNote.ticket as { revision: number }).revision,
      contentMarkdown: `Native draft contract note ${randomUUID()}`,
      snoozedUntil: null,
      expectedVersion: null,
    },
  });
  const nativeNoteResult = await call("operator.drafts_send", {
    ...native,
    params: { draftId: nativeNoteDraftId },
    data: {
      expectedVersion: Number(nativeNoteDraft.version),
      expectedTicketRevision: (beforeNativeNote.ticket as { revision: number }).revision,
      idempotencyKey: randomUUID(),
    },
  });
  expect(nativeNoteResult).toMatchObject({ ticketId: ticket, duplicate: false });

  // Personal API tokens: made in the browser session, then used without cookies.
  const apiToken = await call("api_tokens.create", {
    data: { name: "Contract token", expiresInDays: 1 },
  });
  const tokenAuth = { client: request, bearer: String(apiToken.token) };
  await call("projects.list", tokenAuth);
  await call("api_tokens.list", tokenAuth);
  await call("api_tokens.list_all");
  const spare = await call("api_tokens.create", {
    data: { name: "Spare token", expiresInDays: 1 },
  });
  await call("api_tokens.revoke_any", { params: { tokenId: String(spare.id) } });
  await call("api_tokens.revoke", { ...tokenAuth, params: { tokenId: String(apiToken.id) } });
  await call("projects.list", { ...tokenAuth, status: [401] });

  // Reads.
  await call("projects.list");
  await call("projects.list", { query: { archived: "include" } });
  await call("operators.list");
  await call("tags.list");
  await call("tickets.list", { query: { limit: "5" } });
  await call("tickets.search", { query: { q: "request" } });
  await call("tickets.recipients", {
    params: { projectId: project },
    query: { query: "Customer" },
  });
  await call("overview.get");
  await call("junk.list");
  await call("junk.erase", { params: { ingressId: randomUUID() }, status: [404] });
  await call("requester.export_review", { params: projectParams, data: { email: desk.email } });
  await call("agents.list", { params: { projectId: project } });
  await call("designs.list", { params: { projectId: project } });
  // A connection to a model provider needs no host to be defined, so the routes of
  // connections are called with one; the list is read after it exists.
  const provider = await call("connections.create", {
    params: { projectId: project },
    data: {
      kind: "anthropic",
      direction: "ai",
      name: `Contract ${desk.run}`,
      config: {},
      secret: { apiKey: "contract-key-never-shown" },
    },
  });
  await call("connections.list", { params: { projectId: project } });
  const connectionParams = { projectId: project, connectionId: String(provider.connectionId) };
  const renamedConnection = await call("connections.update", {
    params: connectionParams,
    data: { expectedVersion: provider.version, name: `Contract changed ${desk.run}` },
  });
  await call("connections.disable", {
    params: connectionParams,
    data: { expectedVersion: renamedConnection.version },
  });
  await call("texts.list", { params: { projectId: project } });
  const knownProfiles = await call("ai_profiles.list", { params: { projectId: project } });
  const catalogProfiles = await call("ai_profiles.catalog", { params: { projectId: project } });
  const profileTasks = z.array(z.object({ task: z.string() }));
  expect(profileTasks.parse(knownProfiles).map(({ task }) => task)).not.toContain("email.design");
  expect(profileTasks.parse(catalogProfiles).map(({ task }) => task)).toContain("email.design");
  await call("ai_profiles.test", { params: { projectId: project, task: "reply.draft" }, data: {} });
  await call("texts.versions", {
    params: { projectId: project, key: "acknowledgement", language: "en" },
  });
  await call("config.changes", { params: { projectId: project } });
  const config = await call("config.get", { params: { projectId: project } });
  const detail = await call("tickets.get", { params: { ticketId: ticket } });
  // Ticket work.
  await call("tickets.tags", { params: { ticketId: ticket }, data: { tags: ["contract"] } });
  await call("tickets.tags", { params: { ticketId: ticket }, data: { tags: [] } });
  await call("tickets.triage", { params: { ticketId: ticket }, data: { priority: "high" } });
  await call("tickets.triage", { params: { ticketId: ticket }, data: { priority: "normal" } });
  await call("tickets.reminder", { params: { ticketId: ticket }, data: { remindAt: null } });
  await call("tickets.assign", {
    params: { ticketId: ticket },
    data: { userId: null, agentId: null },
  });
  const noteSendId = randomUUID();
  await call("tickets.reply", {
    params: { ticketId: ticket },
    data: {
      markdown: `Contract note ${randomUUID()}`,
      internal: true,
      expectedRevision: (detail.ticket as { revision: number }).revision,
      idempotencyKey: noteSendId,
      language: "en",
    },
  });
  const receipt = await call("operator.send_receipt", {
    params: { projectId: project, sendId: noteSendId },
    query: { ticket },
  });
  expect(receipt).toEqual({ receipt: { ticketId: ticket, draft: false } });
  const current = await call("tickets.get", { params: { ticketId: ticket } });
  const revision = (current.ticket as { revision: number }).revision;
  await call("tickets.status", {
    params: { ticketId: ticket },
    data: { status: "resolved", expectedRevision: revision },
  });
  await call("tickets.status", {
    params: { ticketId: ticket },
    data: { status: "open", expectedRevision: revision + 1 },
  });
  const link = await call("tickets.portal_link", { params: { ticketId: ticket }, data: {} });
  expect(link).toBeDefined();
  await call("tickets.portal_revoke", { params: { ticketId: ticket }, data: {} });
  // Configuration, with the dry run that writes nothing.
  await call("config.put", {
    params: { projectId: project },
    query: { validate: "true" },
    data: { config: config.config, expectedVersion: config.version },
  });
  await call("texts.set", {
    params: { projectId: project, key: "acknowledgement", language: "en" },
    query: { validate: "true" },
    data: { text: "We received #{number}.", expectedVersion: 0 },
  });
  await call("projects.settings", {
    params: { projectId: project },
    data: { acknowledgements: true },
  });
  // The project is shared with the specs of the run, which expect to find acknowledgements off.
  await call("projects.settings", {
    params: { projectId: project },
    data: { acknowledgements: false },
  });
  await call("operator.locale", { data: { locale: null } });
  await call("operator.profile_get");
  await call("operator.profile_set", { data: { displayName: null, signature: null } });
  // Notifications: the list, the choice of channels (put back as found) and the marking as read.
  const noticePage = await call("notifications.list", { ...native, query: { limit: "5" } });
  const notice = (noticePage.notifications as Json[])[0];
  const noticeId = typeof notice?.id === "string" ? notice.id : null;
  await call("notifications.get", {
    ...native,
    params: { notificationId: noticeId ?? randomUUID() },
    status: noticeId ? [200] : [404],
  });
  const chosen = await call("notifications.preferences_get");
  await call("notifications.preferences_set", { data: { preferences: chosen.preferences } });
  await call("notifications.read", { data: {} });
  await call("device_pairing.revoke", { params: { deviceId } });
  // Views: save the current filters, list, change, make it the start, take that away and delete it.
  const saved = await call("views.create", {
    data: {
      name: `Contract view ${desk.run}`,
      list: "inbox",
      projects: [],
      tag: null,
      priority: null,
      category: null,
    },
  });
  const viewId =
    (saved.views as { id: string; name: string }[]).find(
      (view) => view.name === `Contract view ${desk.run}`,
    )?.id ?? "";
  await call("views.list");
  await call("views.update", { params: { viewId }, data: { priority: "high" } });
  await call("views.start", { params: { viewId }, data: { start: true } });
  await call("views.start", { params: { viewId }, data: { start: false } });
  await call("views.delete", { params: { viewId } });
  await call("signin.get");
  await call("signin.sessions");
  await call("signin.sessions_end_others", { data: {} });
  // Designs, on a project that no other spec uses for designs: the designs spec counts the versions of
  // alpha and finds the one that this selects.
  const designProject = desk.projects.gamma.id;
  const logo = await call("designs.logo", {
    params: { projectId: designProject },
    data: {
      svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16" fill="#3344aa"/></svg>',
    },
  });
  const designConfig = { logoAssetId: logo.id, headerTexts: { de: "Projekt", en: "Project" } };
  await call("designs.preview", {
    params: { projectId: designProject },
    data: { config: designConfig },
  });
  const design = await call("designs.create", {
    params: { projectId: designProject },
    data: designConfig,
  });
  await call("designs.select", {
    params: { projectId: designProject },
    data: { version: design.version },
  });
  // Agents.
  const issued = await call("agents.issue", {
    params: { projectId: project },
    data: { name: `Contract ${desk.run}`, actions: ["project.read"] },
  });
  await call("agents.revoke", { params: { agentId: String(issued.id) } });
  // Webhooks.
  const hook = await call("webhooks.create", {
    params: { projectId: project },
    data: {
      name: `Contract ${desk.run}`,
      // A deployment refuses an address of the development stack; any public HTTPS address does.
      url: remote ? "https://example.com/aidesk-contract" : "http://localhost:3000/api/health/live",
      events: ["ticket.created"],
      secret: "contract-signing-secret",
      ...(remote ? {} : { developmentOnly: true }),
    },
  });
  // A proposal or a change names its object as `target` and gives the new version.
  const hookParams = { projectId: project, webhookId: String(hook.target) };
  await call("webhooks.list", { params: { projectId: project } });
  const renamed = await call("webhooks.update", {
    params: hookParams,
    data: { expectedVersion: hook.version, name: `Contract changed ${desk.run}` },
  });
  await call("webhooks.ping", { params: hookParams, data: {} });
  await call("webhooks.deliveries", { params: hookParams });
  await call("webhooks.disable", {
    params: hookParams,
    data: { expectedVersion: renamed.version },
  });
  // The sources of knowledge: the project has none in the fixture, which the answer says.
  await call("knowledge.search", { params: { ticketId: ticket }, query: { q: "printer" } });
  // Issues: the project has no repository in the fixture, which the answers say.
  await call("issues.list", { params: { ticketId: ticket } });
  await call("issues.search", { params: { ticketId: ticket }, query: { q: "printer" } });
  await call("issues.refresh", { params: { ticketId: ticket }, data: {} });
  // Translations of a message: asked for, listed (the worker answers that none can be made, as no
  // model is set up), removed; and a correction of the text, which gives it a new revision.
  const first = (detail.messages as { id: string; language: string; markdown: string }[])[0];
  const messageId = first?.id ?? "";
  await call("translations.request", {
    params: { messageId },
    data: { language: first?.language === "de" ? "en" : "de" },
  });
  await call("translations.list", { params: { messageId } });
  await call("translations.delete", { params: { messageId }, data: {} });
  await call("messages.correct", { params: { messageId }, data: { markdown: first?.markdown } });
  // Managed agents: assigned, listed with their runs, stopped and let go on a ticket and in the
  // project. The ticket is given back at the end.
  const managedAgent = await call("agents.create_managed", {
    params: { projectId: project },
    data: { name: `Contract managed ${desk.run}`, actions: ["ticket.read"] },
  });
  await call("tickets.assignees", { params: { ticketId: ticket } });
  await call("tickets.mentionable", { params: { ticketId: ticket } });
  await call("tickets.assign", {
    params: { ticketId: ticket },
    data: { userId: null, agentId: String(managedAgent.id) },
  });
  await call("tickets.agent_runs", { params: { ticketId: ticket } });
  // Stopped on the ticket and let go on again, which names the revision that was read; then
  // stopped and released for the project, and the switches of the workspace read.
  await call("tickets.stop_agent", { params: { ticketId: ticket }, data: {} });
  const stopped = await call("tickets.get", { params: { ticketId: ticket } });
  await call("tickets.resume_agent", {
    params: { ticketId: ticket },
    data: { expectedRevision: (stopped.ticket as { revision: number }).revision },
  });
  await call("projects.agent_controls", { params: { projectId: project } });
  await call("projects.agent_stop", { params: { projectId: project }, data: { stopped: true } });
  await call("projects.agent_stop", { params: { projectId: project }, data: { stopped: false } });
  await call("projects.resume_agents", { params: { projectId: project }, data: {} });
  await call("workspace.controls_get");
  await call("workspace.limits_get");
  await call("usage.get", { params: { projectId: project }, query: { days: "7" } });
  // A provider of the SAML kind (it needs no network at registration), through its whole life: registered, listed,
  // its record asked for, looked for, tested, switched off and on, changed and deleted.
  const sso = `contract-${desk.run}`.toLowerCase();
  await call("sso.providers_register", {
    data: {
      providerId: sso,
      issuer: "https://idp.example.test/saml",
      domain: `${sso}.example.test`,
      saml: { entryPoint: "https://idp.example.test/saml/sso", cert: certificates.long },
    },
  });
  await call("sso.providers_list");
  await call("sso.providers_domain_record", { params: { providerId: sso } });
  await call("sso.providers_verify_domain", { params: { providerId: sso } });
  await call("sso.providers_test", { params: { providerId: sso } });
  await call("sso.providers_disable", { params: { providerId: sso } });
  await call("sso.providers_enable", { params: { providerId: sso } });
  await call("sso.providers_provisioning", {
    params: { providerId: sso },
    data: { enabled: true },
  });
  await call("sso.providers_update", {
    params: { providerId: sso },
    data: { domain: `${sso}-moved.example.test` },
  });
  await call("sso.providers_delete", { params: { providerId: sso }, data: { confirm: sso } });
  // The branding of the customer page of the project: set, read, given a logo and cleared.
  await call("branding.get", { params: { projectId: project } });
  await call("branding.set", {
    params: { projectId: project },
    data: { displayName: "Contract", accentColor: "#336699", language: "en" },
  });
  const tiny =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
  await call("branding.logo_set", { params: { projectId: project }, data: { data: tiny } });
  await call("branding.logo_remove", { params: { projectId: project } });
  await call("branding.set", {
    params: { projectId: project },
    data: { displayName: null, accentColor: null, language: null },
  });
  // An operator is invited without a mail; the shape of the answer is the one that the definition promises.
  await call("operators.invite", {
    params: { projectId: project },
    data: {
      email: `${desk.prefix}-contract@aidesk.local`,
      name: "Contract Invited",
      actions: ["project.read"],
      sendMail: false,
    },
  });
  // A group of the project: made, changed, given a member and deleted.
  const people = (await call("operators.list")) as unknown as { id: string; email: string }[];
  const self = people.find((person) => person.email === desk.email);
  const invited = people.find((person) => person.email === `${desk.prefix}-contract@aidesk.local`);
  await call("operators.color", {
    params: { operatorId: invited?.id ?? "" },
    data: { color: "#123abc" },
  });
  const group = await call("groups.create", {
    params: { projectId: project },
    data: { name: `Contract ${desk.run}`, actions: ["project.read", "ticket.read"] },
  });
  const groupId = String(group.id);
  await call("groups.list", { params: { projectId: project } });
  await call("groups.update", {
    params: { projectId: project, groupId },
    data: { name: `Contract ${desk.run} renamed` },
  });
  await call("groups.member", {
    params: { projectId: project, groupId },
    data: { userId: self?.id ?? "", member: true },
  });
  await call("groups.delete", { params: { projectId: project, groupId } });
  // The lists of senders: a domain is blocked, listed and taken off again.
  const rule = await call("senders.add", {
    params: { projectId: project },
    data: { kind: "block", value: `contract-${desk.run}.example.test` },
  });
  await call("senders.list", { params: { projectId: project } });
  await call("senders.remove", { params: { projectId: project, ruleId: String(rule.id) } });
  // The routing rules: made, listed, changed, ordered and removed.
  await call("routing.targets", { params: { projectId: project } });
  const routing = await call("routing.create", {
    params: { projectId: project },
    data: {
      name: `Contract ${desk.run}`,
      conditions: { subjectWords: ["contract"] },
      priority: "high",
    },
  });
  const ruleId = String(routing.id);
  await call("routing.list", { params: { projectId: project } });
  await call("routing.update", {
    params: { projectId: project, ruleId },
    data: { name: `Contract ${desk.run} renamed`, priority: "low" },
  });
  await call("routing.reorder", { params: { projectId: project }, data: { ids: [ruleId] } });
  await call("routing.delete", { params: { projectId: project, ruleId } });
  // What still depends on a previous key; nothing is changed.
  await call("keys.status");
  await call("updates.status");
  // What the periods of a retention would remove now; nothing is changed.
  await call("retention.preview", {
    params: { projectId: project },
    data: { tickets: 730, attachments: null, originals: null, translations: null, aiRuns: 90 },
  });
  // What an erasure would remove, for a ticket and for a requester; nothing is erased.
  await call("erasure.ticket_preview", { params: { ticketId: ticket } });
  await call("erasure.requester_preview", {
    params: { projectId: project },
    query: { email: "kim@example.test" },
  });
  // Where the content of the tickets goes: for all projects and for this one.
  await call("operations.work_health");
  await call("processing.list");
  await call("processing.get", { params: { projectId: project } });
  // The tags of the project: renamed, merged, coloured and removed again.
  await call("tickets.tags", {
    params: { ticketId: ticket },
    data: { tags: ["contract-a", "contract-b"] },
  });
  await call("tagadmin.list", { params: { projectId: project } });
  await call("tagadmin.rename", {
    params: { projectId: project },
    data: { from: "contract-a", to: "contract-c" },
  });
  await call("tagadmin.merge", {
    params: { projectId: project },
    data: { from: ["contract-b"], into: "contract-c" },
  });
  await call("tagadmin.color", {
    params: { projectId: project },
    data: { tag: "contract-c", color: "#336699" },
  });
  await call("tagadmin.remove", {
    params: { projectId: project },
    data: { tag: "contract-c", expectedTickets: 1 },
  });
  // The canned replies: made, listed, changed, rendered for a ticket and removed.
  const canned = await call("canned.create", {
    params: { projectId: project },
    data: { name: `Contract ${desk.run}`, language: "en", body: "Hello {{customer_name}}" },
  });
  const cannedId = String(canned.target);
  const cannedList = (await call("canned.list", { params: { projectId: project } })) as unknown as {
    id: string;
    version: number;
  }[];
  const version = cannedList.find((entry) => entry.id === cannedId)?.version ?? 1;
  await call("canned.update", {
    params: { projectId: project, replyId: cannedId },
    data: {
      name: `Contract ${desk.run}`,
      language: "en",
      body: "Hello {{customer_name}}, ticket {{ticket_number}}",
      expectedVersion: version,
    },
  });
  await call("canned.for_ticket", { params: { ticketId: ticket } });
  await call("canned.delete", {
    params: { projectId: project, replyId: cannedId },
    data: { expectedVersion: version + 1 },
  });
  // Archived and restored at once, so that nothing after it meets a read-only project.
  // An export is made and listed; the file itself and the deletion are covered by their own tests.
  await call("projects.export_create", { params: { projectId: project } });
  await call("projects.exports_list", { params: { projectId: project } });
  await call("projects.archive", { params: { projectId: project } });
  await call("projects.list", { query: { archived: "only" } });
  await call("projects.restore", { params: { projectId: project } });
  // A claim for a name that nobody proves: added, looked for (the record is not there), and removed.
  const claim = await call("portal_domains.add", {
    params: { projectId: project },
    data: { host: `contract-${desk.run}.example.test` },
  });
  await call("portal_domains.list", { params: { projectId: project } });
  await call("portal_domains.verify", {
    params: { projectId: project, domainId: String(claim.id) },
  });
  await call("portal_domains.remove", {
    params: { projectId: project, domainId: String(claim.id) },
  });
  // The same for the installation, which the owner of the fixture may do.
  const wide = await call("workspace.portal_domains_add", {
    data: { host: `contract-wide-${desk.run}.example.test` },
  });
  await call("workspace.portal_domains_list");
  await call("workspace.portal_domains_verify", { params: { domainId: String(wide.id) } });
  await call("workspace.portal_domains_remove", { params: { domainId: String(wide.id) } });
  await call("audit.list", { params: { projectId: project }, query: { limit: "5" } });
  await call("audit.workspace", { query: { limit: "5" } });
  await call("tickets.assign", {
    params: { ticketId: ticket },
    data: { userId: null, agentId: null },
  });
  await call("agents.revoke", { params: { agentId: String(managedAgent.id) } });
  // Every route is called above or has a reason here, and no reason is stale.
  const all = operations.map((entry) => entry.operation.operationId);
  const missing = all.filter((id) => !covered.has(id) && !(id in notCalled));
  expect(missing, "routes without a call and without a reason").toEqual([]);
  expect(Object.keys(notCalled).filter((id) => !all.includes(id))).toEqual([]);
  expect(Object.keys(notCalled).filter((id) => covered.has(id))).toEqual([]);
});
test("answers a call that is not valid, or not allowed, in the documented error shape", async ({
  page,
  request,
  desk,
  signIn,
  baseURL,
}) => {
  const headers = { origin: baseURL ?? "" };
  const { operations, check } = validator(await publishedDefinition(page.request));
  // Without a login every route is refused in the same shape.
  for (const { path, method, operation } of operations) {
    if (Array.isArray(operation.security) && operation.security.length === 0) continue;
    if (path === "/openapi.json") continue;
    const response = await request.fetch(`/api/v1${path.replace(/\{\w+\}/g, randomUUID())}`, {
      method,
      headers,
      data: method === "GET" ? undefined : {},
    });
    expect(response.status(), operation.operationId).toBe(401);
    expect(check(operation, 401, await response.json())).toEqual([]);
  }
  await signIn();
  // With a login, a call that names nothing that exists, and carries nothing, is
  // refused or answered empty, and the answer is one the route documents.
  for (const { path, method, operation } of operations) {
    const params: Record<string, string> = { key: "acknowledgement", language: "en" };
    const url = path.replace(/\{(\w+)\}/g, (_, name: string) => params[name] ?? randomUUID());
    const response = await page.request.fetch(`/api/v1${url}`, {
      method,
      headers,
      ...(method === "GET" ? {} : { data: {} }),
    });
    const id = operation.operationId;
    // The export of the workspace answers its owner with a file, not with a refusal.
    if ((response.headers()["content-type"] ?? "").startsWith("text/csv")) {
      expect(response.status(), id).toBe(200);
      continue;
    }
    const body = (await response.json()) as unknown;
    expect(check(operation, response.status(), body), `${id}: ${JSON.stringify(body)}`).toEqual([]);
  }
  expect(desk.run).toBeTruthy();
});
test("fails when an answer no longer has the shape the definition promises", async ({
  page,
  signIn,
  request,
}) => {
  const { operations, check } = validator(await publishedDefinition(request));
  await signIn();
  const operation = operations.find(
    (entry) => entry.operation.operationId === "overview.get",
  )?.operation;
  if (!operation) throw new Error("overview.get is not in the definition");
  const body = (await (await page.request.get("/api/v1/overview")).json()) as Json;
  // The real answer passes.
  expect(check(operation, 200, body)).toEqual([]);
  // A property the route stopped sending.
  expect(
    check(operation, 200, body, (schema) => ({
      ...schema,
      required: [...((schema.required as string[] | undefined) ?? []), "dropped"],
    })),
  ).not.toEqual([]);
  // A property that changed its type.
  expect(
    check(operation, 200, { ...body, projects: "none" }),
    "a changed type is found",
  ).not.toEqual([]);
  // A property the definition does not know.
  expect(check(operation, 200, { ...body, extra: true }), "an extra property is found").not.toEqual(
    [],
  );
  // A status the route does not document.
  expect(() => check(operation, 418, {})).toThrow("does not document 418");
});
