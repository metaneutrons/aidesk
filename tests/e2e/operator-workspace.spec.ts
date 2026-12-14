import AxeBuilder from "@axe-core/playwright";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { expect, test } from "./fixtures";
import { operatorSettingsOutput } from "../../src/domain/operator-project-settings";
import { operatorDraftResponse } from "../../src/domain/operator-drafts";

test("pairs an Apple device, cancels an unused code, and revokes a redeemed device", async ({
  page,
  request,
  signIn,
  desk,
  baseURL,
}) => {
  await signIn();
  await page.goto("/account/devices");
  const pair = page.getByRole("button", { name: "Pair another device" });
  await pair.click();
  const link = page.getByRole("link", { name: "Open in PostAIngang for Mac" });
  await expect(link).toHaveAttribute("href", /^postaingang:\/\/pair\?server=/);
  const old = new URL((await link.getAttribute("href")) ?? "");
  await expect(page.getByRole("img", { name: "Device pairing QR code" })).toBeVisible();
  expect(old.searchParams.get("server")).toBe(baseURL);
  await page.getByRole("button", { name: "Cancel pairing" }).click();
  await expect(link).toHaveCount(0);
  const rejected = await request.post("/api/v1/pairings/redeem", {
    data: { code: old.searchParams.get("code"), deviceName: "Cancelled example" },
  });
  expect(rejected.status()).toBe(401);

  await pair.click();
  const next = new URL((await link.getAttribute("href")) ?? "");
  const redeemed = await request.post("/api/v1/pairings/redeem", {
    data: { code: next.searchParams.get("code"), deviceName: "Browser test Mac" },
  });
  expect(redeemed.status()).toBe(201);
  const { token } = z.object({ token: z.string() }).parse(await redeemed.json());
  const headers = { authorization: `Bearer ${token}` };
  const features = await request.get("/api/v1/client-capabilities");
  expect(await features.json()).toMatchObject({ features: { messageTranslations: true } });
  // Translation is part of reading an authorized conversation, including in a read-only project.
  const ticket = await request.get(`/api/v1/tickets/${desk.projects.beta.tickets[0]}`, { headers });
  const { messages } = z
    .object({ messages: z.array(z.object({ id: z.uuid(), language: z.string() })).nonempty() })
    .parse(await ticket.json());
  const first = messages[0];
  if (!first) throw new Error("Missing fixture message");
  const path = `/api/v1/messages/${first.id}/translations`;
  const language = first.language === "en" ? "de" : "en";
  expect((await request.post(path, { headers, data: { language } })).status()).toBe(202);
  expect(await (await request.get(path, { headers })).json()).toEqual(
    expect.arrayContaining([expect.objectContaining({ language, current: true })]),
  );
  expect((await request.post(path + "/delete", { headers, data: {} })).status()).toBe(403);
  await page.getByRole("button", { name: "Refresh device list" }).click();
  const device = page.getByText("Browser test Mac", { exact: true });
  await expect(device).toBeVisible();
  page.once("dialog", async (dialog) => {
    await dialog.accept();
  });
  await page.getByRole("button", { name: "Revoke access: Browser test Mac" }).click();
  await expect
    .poll(async () =>
      (
        await request.get("/api/v1/projects", {
          headers: { Authorization: "Bearer " + token },
        })
      ).status(),
    )
    .toBe(401);
});

test("opens the next work item, distinguishes reminders and drafts, and honors project filters", async ({
  page,
  desk,
  signIn,
  baseURL,
}) => {
  await signIn();
  const ticketId = desk.projects.alpha.tickets[1];
  const projectId = desk.projects.alpha.id;
  const origin = { origin: baseURL ?? "" };
  const draft = await page.request.put(`/api/v1/me/drafts/${randomUUID()}`, {
    headers: origin,
    data: {
      projectId,
      ticketId,
      kind: "reply",
      baseTicketRevision: 1,
      expectedVersion: null,
      contentMarkdown: "Deferred text",
      snoozedUntil: new Date(Date.now() - 3_600_000).toISOString(),
    },
  });
  expect(draft.ok()).toBeTruthy();
  await page.goto("/");
  const ticket = page.getByRole("region", { name: "Ticket" });
  await expect(ticket.getByRole("heading", { level: 2 })).toHaveText(
    `${desk.projects.alpha.name} request 2`,
  );
  await expect(ticket.getByText("Reminder due", { exact: true })).toBeVisible();
  await expect(ticket.getByText("Draft needs attention", { exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "All projects" }).click();
  await page.getByRole("checkbox", { name: desk.projects.beta.name }).check();
  await page.getByRole("button", { name: "Next ticket" }).click();
  const betaTickets = desk.projects.beta.tickets;
  await expect(ticket.getByRole("heading", { level: 2 })).toHaveText(
    new RegExp(desk.projects.beta.name),
  );
  expect(betaTickets).toContain(new URL(page.url()).pathname.split("/").at(-1));
});

test("resumes a paired-device draft, preserves offline edits and compares both versions on reconnection", async ({
  page,
  request,
  context,
  desk,
  signIn,
  baseURL,
}) => {
  await signIn();
  const origin = { origin: baseURL ?? "" };
  const challenge = await page.request.post("/api/v1/pairings", { headers: origin, data: {} });
  expect(challenge.ok()).toBeTruthy();
  const { code } = z.object({ code: z.string() }).parse(await challenge.json());
  const paired = await request.post("/api/v1/pairings/redeem", {
    data: { code, deviceName: "Offline fixture" },
  });
  expect(paired.ok()).toBeTruthy();
  const { token } = z.object({ token: z.string() }).parse(await paired.json());
  const auth = { Authorization: "Bearer " + token };
  const ticketId = desk.projects.alpha.tickets[0];
  const draftId = randomUUID();
  const draftPath = `/api/v1/me/drafts/${draftId}`;
  const baseline = {
    projectId: desk.projects.alpha.id,
    ticketId,
    kind: "reply",
    baseTicketRevision: 1,
    contentMarkdown: "Written on the paired device.",
    expectedVersion: null,
    snoozedUntil: null,
  };
  const draft = await request.put(draftPath, { headers: auth, data: baseline });
  expect(draft.ok()).toBeTruthy();
  await page.goto(`/?ticket=${ticketId}`);
  const edit = page.getByRole("textbox", { name: "Write your reply" });
  await expect(edit).toHaveValue(baseline.contentMarkdown);
  let attemptedSends = 0;
  page.on("request", (outgoing) => {
    if (outgoing.method() === "POST" && outgoing.url().endsWith("/reply")) attemptedSends += 1;
  });
  await context.setOffline(true);
  await edit.fill("Offline web edit.");
  const competing = await request.put(draftPath, {
    headers: auth,
    data: {
      ...baseline,
      contentMarkdown: "Newer native edit.",
      expectedVersion: 1,
    },
  });
  expect(competing.ok()).toBeTruthy();
  await page.route("**/api/v1/me/drafts/changes?*", (route) => route.abort());
  await context.setOffline(false);
  await page.reload();
  await expect(edit).toHaveValue("Offline web edit.");
  await page.unroute("**/api/v1/me/drafts/changes?*");
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(page.getByText("Newer native edit.", { exact: true })).toBeVisible();
  await expect(edit).toHaveValue("Offline web edit.");
  await edit.fill("Merged on the web.");
  await page.getByRole("button", { name: "Keep my edited copy" }).click();
  await expect
    .poll(async () => {
      const response = await request.get("/api/v1/me/drafts", { headers: auth });
      const copies = z.array(operatorDraftResponse).parse(await response.json());
      return copies.find((item) => item.id === draftId)?.contentMarkdown;
    })
    .toBe("Merged on the web.");
  expect(attemptedSends).toBe(0);
  await page.reload();
  await expect(edit).toHaveValue("Merged on the web.");
});

test("updates project settings and previews a selected-text rewrite before sending and advancing", async ({
  page,
  desk,
  signIn,
}) => {
  await signIn();
  const project = desk.projects.gamma;
  const projectId = project.id;
  const [ticketId, secondId] = project.tickets;
  const badge = `Desk ${randomUUID().slice(0, 5)}`;
  await page.goto(`/settings/projects/${projectId}/general`);
  const settings = page.getByRole("region", { name: "Operator workspace" });
  await settings.getByRole("textbox", { name: "Project badge" }).fill(badge);
  await settings.getByRole("spinbutton", { name: /Flag drafts/ }).fill("18");
  await settings.getByRole("textbox", { name: "Badge color" }).fill("#2740a2");
  await settings
    .getByRole("textbox", { name: "Reply prompt", exact: true })
    .fill("Answer directly");
  await settings
    .getByRole("textbox", { name: "First-email prompt" })
    .fill("Compose the introduction");
  await settings
    .getByRole("textbox", { name: "Rewrite prompt" })
    .fill("Keep intent and improve clarity");
  await settings.getByRole("button", { name: /Save/ }).click();
  await expect
    .poll(async () => {
      const response = await page.request.get(`/api/v1/projects/${projectId}/operator-settings`);
      return operatorSettingsOutput.parse(await response.json());
    })
    .toMatchObject({
      shortLabel: badge,
      color: "#2740a2",
      draftThresholdHours: 18,
      prompts: {
        firstEmail: "Compose the introduction",
        reply: "Answer directly",
        rewrite: "Keep intent and improve clarity",
      },
    });

  await page.getByRole("navigation").getByRole("button", { name: "Inbox" }).click();
  await page
    .getByRole("region", { name: "Inbox" })
    .locator("button.ticket-row")
    .filter({ hasText: `${project.name} request 1` })
    .click();
  await page.getByRole("button", { name: "All projects" }).click();
  await page.getByRole("checkbox", { name: project.name }).check();
  await page.getByRole("button", { name: project.name, exact: true }).click();
  const composer = page.locator(".composer");
  const editor = composer.getByRole("textbox", { name: "Write your reply" });
  const focus = composer.getByRole("button", { name: "Expand editor" });
  const messages = page.getByRole("region", { name: "Messages", exact: true });
  await expect(messages).toBeVisible();
  await focus.press("Enter");
  await expect(focus).toHaveAttribute("aria-pressed", "true");
  await expect(messages).toBeHidden();
  await focus.press("Enter");
  await expect(messages).toBeVisible();
  await expect(
    page.getByRole("region", { name: "Ticket" }).getByText(new RegExp(`${badge} #`)),
  ).toBeVisible();
  await editor.fill("Keep replace keep.");
  await editor.evaluate((input: HTMLTextAreaElement) => {
    input.setSelectionRange(5, 12);
  });
  await page.route(`**/api/v1/tickets/${ticketId}/draft-assist`, async (route) => {
    expect(route.request().postDataJSON()).toMatchObject({
      rewrite: { selection: { start: 5, end: 12 } },
    });
    await route.fulfill({ json: { text: "replacement", truncated: false, knowledgePassages: 0 } });
  });
  const rewrite = composer.getByRole("button", { name: "Rewrite draft or selection" });
  await rewrite.press("Enter");
  await expect(editor).toHaveValue("Keep replace keep.");
  const suggestion = composer.getByRole("group", { name: "Review AI suggestion" });
  await expect(suggestion).toContainText("Keep replacement keep.");
  await suggestion.getByRole("button", { name: "Apply suggestion" }).press("Enter");
  await expect(editor).toHaveValue("Keep replacement keep.");
  await composer.getByRole("button", { name: /Undo/ }).press("Enter");
  await expect(editor).toHaveValue("Keep replace keep.");

  const scan = await new AxeBuilder({ page })
    .include(".composition-tools")
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    .analyze();
  expect(scan.violations.map((violation) => violation.id)).toEqual([]);
  let sent = 0;
  await page.route(`**/api/v1/tickets/${ticketId}/reply`, async (route) => {
    sent += 1;
    expect(route.request().postDataJSON()).toMatchObject({ markdown: "Keep replace keep." });
    await route.fulfill({ status: 202, json: { id: randomUUID(), duplicate: false } });
  });
  expect(sent).toBe(0);
  await composer.getByRole("button", { name: "Send & next", exact: true }).press("Enter");
  await expect(page).toHaveURL(new RegExp(`/tickets/${secondId}$`));
  expect(sent).toBe(1);
});

test("recovers a first-email draft created during an interruption and previews AI text", async ({
  page,
  desk,
  signIn,
}) => {
  await signIn();
  const project = desk.projects.alpha;
  await page.route("**/api/v1/me/drafts/changes?*", (route) => route.abort());
  await page.goto("/");
  await page.getByRole("button", { name: "New email", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "New outgoing email" });
  await dialog.getByRole("combobox", { name: "Project" }).selectOption(project.id);
  const subject = "First contact draft";
  await dialog.getByRole("textbox", { name: "Recipient email" }).fill("prospect@example.test");
  await dialog.getByRole("textbox", { name: "Subject" }).fill(subject);
  const field = dialog.getByRole("textbox", { name: "Message (Markdown)" });
  await field.fill("Our introduction.");
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await page.getByRole("button", { name: "New email", exact: true }).click();
  await expect(field).toBeDisabled();
  await dialog.getByRole("combobox", { name: "Project" }).selectOption(project.id);
  await expect(field).toHaveValue("");
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await page.reload();
  await page.getByRole("button", { name: /First contact draft.*Draft awaiting sync/ }).click();
  await expect(field).toHaveValue("Our introduction.");
  await expect(dialog.getByRole("textbox", { name: "Recipient email" })).toHaveValue(
    "prospect@example.test",
  );
  await expect(dialog.getByText(/^From:/)).toContainText(
    `${project.name} <${desk.prefix}-alpha@support.local>`,
  );
  let assistRequests = 0;
  await page.route(`**/api/v1/projects/${project.id}/outbound/draft-assist`, async (route) => {
    assistRequests += 1;
    expect(route.request().postDataJSON()).toMatchObject({
      subject,
      current: "Our introduction.",
      instruction: "Use a concise, formal introduction.",
    });
    await route.fulfill({ json: { text: "Suggested introduction." } });
  });
  await dialog.getByText("Instruction for this draft (optional)", { exact: true }).click();
  await dialog
    .getByLabel("Instruction for this draft (optional)")
    .fill("Use a concise, formal introduction.");
  await dialog.getByRole("button", { name: "Draft with AI" }).click();
  await expect(field).toHaveValue("Our introduction.");
  await dialog.getByRole("button", { name: "Apply suggestion" }).click();
  await expect(field).toHaveValue("Suggested introduction.");
  await dialog.getByRole("button", { name: "Undo AI draft" }).click();
  await expect(field).toHaveValue("Our introduction.");
  const tooLong = "x".repeat(8001);
  await field.fill(tooLong);
  await dialog.getByRole("button", { name: "Draft with AI" }).click();
  await expect(dialog.getByRole("alert")).toContainText("Shorten it to 8,000 characters first.");
  expect(assistRequests).toBe(1);
  await expect(field).toHaveValue(tooLong);
});

test("asks for browser push permission only on opt-in and revokes only this registration", async ({
  browserName,
  page,
  signIn,
}) => {
  test.skip(browserName !== "chromium", "This push test simulates Chromium's PushManager.");
  await signIn();
  await page.addInitScript(() => {
    let permission: NotificationPermission = "default";
    let subscription: {
      options: { applicationServerKey: BufferSource };
      toJSON: () => PushSubscriptionJSON;
      unsubscribe: () => Promise<boolean>;
    } | null = null;
    Object.defineProperty(Notification, "permission", { get: () => permission });
    Object.defineProperty(Notification, "requestPermission", {
      value: () => {
        permission = "granted";
        return Promise.resolve(permission);
      },
    });
    Object.defineProperty(PushManager.prototype, "getSubscription", {
      value: () => Promise.resolve(subscription),
    });
    Object.defineProperty(PushManager.prototype, "subscribe", {
      value: (options: { applicationServerKey: BufferSource }) => {
        subscription = {
          options,
          toJSON: () => ({
            endpoint: "https://push.example.test/aidesk",
            keys: { p256dh: "public-browser-key", auth: "authentication-key" },
          }),
          unsubscribe: () => {
            subscription = null;
            return Promise.resolve(true);
          },
        };
        return Promise.resolve(subscription);
      },
    });
  });
  const publicKey = Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 7)]).toString("base64url");
  await page.route("**/api/v1/client-capabilities", (route) =>
    route.fulfill({ json: { features: { webPush: true }, webPushPublicKey: publicKey } }),
  );
  const id = randomUUID();
  let registered = 0;
  let revoked = 0;
  await page.route("**/api/v1/me/push-devices", async (route) => {
    if (route.request().method() === "GET") return route.fulfill({ json: [] });
    expect(route.request().method()).toBe("POST");
    expect(route.request().postDataJSON()).toMatchObject({
      platform: "webpush",
      subscription: { endpoint: "https://push.example.test/aidesk" },
    });
    registered += 1;
    await route.fulfill({ status: 201, json: { id } });
  });
  await page.route(`**/api/v1/me/push-devices/${id}`, async (route) => {
    expect(route.request().method()).toBe("DELETE");
    revoked += 1;
    await route.fulfill({ status: 204 });
  });
  await page.goto("/account/notifications");
  const section = page.getByRole("region", { name: "Browser notifications" });
  await expect(section.getByRole("status")).toHaveText("Disabled for this browser.");
  expect(await page.evaluate(() => Notification.permission)).toBe("default");
  expect(registered).toBe(0);
  await section.getByRole("button", { name: "Enable browser notifications" }).press("Enter");
  await expect(section.getByRole("status")).toHaveText("Enabled for this browser.");
  expect(registered).toBe(1);
  await section.getByRole("button", { name: "Disable browser notifications" }).press("Enter");
  await expect(section.getByRole("status")).toHaveText("Disabled for this browser.");
  expect(revoked).toBe(1);
  // The endpoint is still subscribed in this browser when another device revokes its row.
  await section.getByRole("button", { name: "Enable browser notifications" }).click();
  await expect(section.getByRole("status")).toHaveText("Enabled for this browser.");
  await page.getByRole("link", { name: "Profile", exact: true }).click();
  await page.getByRole("link", { name: "Notifications", exact: true }).click();
  await expect(section.getByRole("status")).toHaveText("Disabled for this browser.");
  expect(registered).toBe(2);
  expect(revoked).toBe(1);
});

test("can open each draft when two clients start different copies of the same reply", async ({
  page,
  desk,
  signIn,
  baseURL,
}) => {
  await signIn();
  const projectId = desk.projects.alpha.id;
  const ticketId = desk.projects.alpha.tickets[1];
  const contents = ["Started on one device.", "Started on another device."];
  for (const contentMarkdown of contents) {
    const response = await page.request.put(`/api/v1/me/drafts/${randomUUID()}`, {
      headers: { origin: baseURL ?? "" },
      data: {
        projectId,
        ticketId,
        kind: "reply",
        baseTicketRevision: 1,
        expectedVersion: null,
        snoozedUntil: null,
        contentMarkdown,
      },
    });
    expect(response.ok()).toBe(true);
  }
  await page.goto(`/?ticket=${ticketId}`);
  const picker = page.getByRole("combobox", { name: "Draft copy" });
  for (const text of contents) {
    const option = picker.getByRole("option", { name: new RegExp(text) });
    await picker.selectOption({ label: (await option.textContent()) ?? "" });
    await expect(page.getByRole("textbox", { name: "Write your reply" })).toHaveValue(text);
  }
});

test("keeps independently edited project prompts and requires a decision for a shared prompt", async ({
  page,
  desk,
  signIn,
  baseURL,
}) => {
  await signIn();
  const id = desk.projects.gamma.id;
  const endpoint = `/api/v1/projects/${id}/operator-settings`;
  await page.goto(`/settings/projects/${id}/general`);
  const section = page.getByRole("region", { name: "Operator workspace" });
  const prompt = section.getByRole("textbox", { name: "Reply prompt", exact: true });
  await prompt.fill("My reply instructions");
  const server = operatorSettingsOutput.parse(await (await page.request.get(endpoint)).json());
  const { version, ...initial } = server;
  const updated = await page.request.put(endpoint, {
    headers: { origin: baseURL ?? "" },
    data: {
      ...initial,
      expectedVersion: version,
      prompts: {
        ...initial.prompts,
        reply: "Other reply instructions",
        rewrite: "Keep factual details",
      },
    },
  });
  expect(updated.ok()).toBe(true);
  const save = section.getByRole("button", { name: /Save/ });
  await save.click();
  await expect(save).toBeDisabled();
  await expect(section.getByRole("textbox", { name: "Rewrite prompt" })).toHaveValue(
    "Keep factual details",
  );
  await section.getByRole("button", { name: /My reply instructions/ }).click();
  await save.click();
  await expect
    .poll(async () => operatorSettingsOutput.parse(await (await page.request.get(endpoint)).json()))
    .toMatchObject({
      prompts: { reply: "My reply instructions", rewrite: "Keep factual details" },
    });
});

test("filters draft kinds and opens an exact copy in the conversation editor", async ({
  page,
  desk,
  signIn,
  baseURL,
}) => {
  await signIn();
  const projectId = desk.projects.alpha.id;
  const ticketId = desk.projects.alpha.tickets[0];
  const detail = await page.request.get(`/api/v1/tickets/${ticketId}`);
  const {
    ticket: { revision },
  } = (await detail.json()) as { ticket: { revision: number } };
  const options = { headers: { origin: baseURL ?? "" } };
  const savedCopies: { path: string; version: number }[] = [];
  try {
    for (const [kind, contentMarkdown] of [
      ["reply", "Exact reply in the draft folder"],
      ["note", "Exact note in the draft folder"],
      ["firstEmail", "Exact first email in the draft folder"],
    ] as const) {
      const path = `/api/v1/me/drafts/${randomUUID()}`;
      const saved = await page.request.put(path, {
        ...options,
        data: {
          projectId,
          kind,
          ...(kind === "firstEmail"
            ? { subject: contentMarkdown, recipientName: "", recipientEmail: "" }
            : { ticketId, baseTicketRevision: revision }),
          contentMarkdown,
          expectedVersion: null,
          snoozedUntil: null,
        },
      });
      expect(saved.ok()).toBe(true);
      const write = operatorDraftResponse.parse(await saved.json());
      savedCopies.push({ path, version: write.version });
    }
    await page.goto("/");
    const inboxViews = page.getByRole("group", { name: "Inbox views" });
    const actionable = inboxViews.getByRole("button", { name: "To do", exact: true });
    const overdue = inboxViews.getByRole("button", { name: /^Overdue/ });
    const waiting = inboxViews.getByRole("button", { name: "Waiting", exact: true });
    await expect(actionable).toHaveAttribute("aria-pressed", "true");
    await expect(actionable.locator(".selectable-badge-check svg")).toBeVisible();
    const labelPosition = () =>
      actionable.locator(".selectable-badge-label").evaluate((label) => {
        const { x, width } = label.getBoundingClientRect();
        const badge = label.closest("button")!.getBoundingClientRect();
        return { x, width, offset: x + width / 2 - (badge.x + badge.width / 2) };
      });
    const selectedPosition = await labelPosition();
    expect(selectedPosition.offset).toBeCloseTo(0, 0);
    await overdue.click();
    await expect(overdue).toHaveAttribute("aria-pressed", "true");
    await expect(actionable).toHaveAttribute("aria-pressed", "false");
    expect(await labelPosition()).toEqual(selectedPosition);
    await waiting.click();
    await expect(waiting).toHaveAttribute("aria-pressed", "true");
    await actionable.click();

    const folders = page.getByRole("navigation", { name: "Folders" });
    await folders.getByRole("button", { name: "Drafts", exact: true }).click();
    const list = page.getByRole("region", { name: "Drafts" });
    const kind = list.getByRole("group", { name: "Draft type" });
    const all = kind.getByRole("button", { name: "All", exact: true });
    const noteKind = kind.getByRole("button", { name: "Internal note", exact: true });
    const replyKind = kind.getByRole("button", { name: "Reply", exact: true });
    const firstEmailKind = kind.getByRole("button", { name: "First email", exact: true });
    const note = list.getByRole("button", { name: /Exact note in the draft folder/ });
    const reply = list.getByRole("button", { name: /Exact reply in the draft folder/ });
    const firstEmail = list.getByRole("button", { name: /Exact first email in the draft folder/ });
    await expect(firstEmail.locator('.draft-kind-badge[data-kind="firstEmail"]')).toHaveText(
      "First email",
    );
    await expect(all).toHaveAttribute("aria-pressed", "true");
    await firstEmailKind.click();
    await expect(firstEmailKind).toHaveAttribute("aria-pressed", "true");
    await expect(firstEmail).toBeVisible();
    await expect(note).toHaveCount(0);
    await all.click();
    await expect(note.locator('.draft-kind-badge[data-kind="note"]')).toHaveText("Internal note");
    await expect(reply.locator('.draft-kind-badge[data-kind="reply"]')).toHaveText("Reply");
    await noteKind.press("Enter");
    await expect(reply).toHaveCount(0);
    const projects = page.locator(".project-filter .filter-trigger");
    await projects.click();
    await page.getByRole("checkbox", { name: desk.projects.beta.name }).check();
    await projects.click();
    await expect(note).toHaveCount(0);
    await projects.click();
    await page.getByRole("button", { name: "All projects", exact: true }).click();
    await projects.click();
    await expect(noteKind).toHaveAttribute("aria-pressed", "true");
    await note.click();
    await expect(page.getByRole("textbox", { name: /Add a private note/i })).toHaveValue(
      "Exact note in the draft folder",
    );
    await replyKind.click();
    await expect(note).toHaveCount(0);
    await reply.click();
    await expect(page.getByRole("textbox", { name: /Write your reply/i })).toHaveValue(
      "Exact reply in the draft folder",
    );
    await expect(folders.getByRole("button", { name: "Drafts", exact: true })).toHaveAttribute(
      "aria-current",
      "page",
    );
    await page.setViewportSize({ width: 320, height: 640 });
    await page.getByRole("button", { name: "Back", exact: true }).click();
    await expect(reply).toBeVisible();
    await expect(kind).toBeVisible();
    await expect(kind.getByRole("button")).toHaveCount(4);
    await expect
      .poll(async () => kind.evaluate((group) => group.scrollWidth <= group.clientWidth + 1))
      .toBe(true);
    for (const badge of await kind.getByRole("button").all()) {
      expect(await badge.evaluate((button) => button.scrollWidth <= button.clientWidth + 1)).toBe(
        true,
      );
    }
    expect(await reply.evaluate((row) => row.scrollWidth <= row.clientWidth + 1)).toBe(true);
    expect(await kind.evaluate((group) => group.scrollWidth <= group.clientWidth + 1)).toBe(true);
  } finally {
    for (const { path, version } of savedCopies) {
      expect(
        (await page.request.delete(path, { ...options, data: { expectedVersion: version } })).ok(),
      ).toBe(true);
    }
  }
});
