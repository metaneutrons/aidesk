import { randomUUID } from "node:crypto";
import { expect, test } from "./fixtures";
// Quick actions stay in the header. Extended tools open on request.
test("keeps the composer in view on a low screen and opens the tools on request", async ({
  page,
  desk,
  signIn,
  baseURL,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await signIn();
  const project = desk.projects.gamma;
  const ticketId = project.tickets[0];
  const headers = { origin: baseURL ?? "" };
  for (const contentMarkdown of ["First reply draft", "Second reply draft"]) {
    const saved = await page.request.put(`/api/v1/me/drafts/${randomUUID()}`, {
      headers,
      data: {
        projectId: project.id,
        ticketId,
        kind: "reply",
        baseTicketRevision: 1,
        expectedVersion: null,
        contentMarkdown,
        snoozedUntil: null,
      },
    });
    expect(saved.ok()).toBe(true);
  }
  await page.goto(`/tickets/${ticketId}`);
  await expect(page.getByRole("combobox", { name: "Draft copy" })).toBeVisible();
  const send = page.getByRole("button", { name: "Send reply" });
  await expect(send).toBeVisible();
  const box = await send.boundingBox();
  expect((box?.y ?? 0) + (box?.height ?? 0)).toBeLessThanOrEqual(720);
  const portal = page.getByRole("button", { name: "Create portal link" });
  await expect(portal).toBeHidden();
  await expect(page.getByRole("button", { name: "Close ticket…", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Move to Trash…", exact: true })).toBeVisible();
  const privacyErase = page.getByRole("button", {
    name: "Privacy erase this ticket…",
    exact: true,
  });
  await expect(privacyErase).toBeHidden();
  const details = page.getByRole("button", { name: "Details", exact: true });
  await details.click();
  await expect(details).toHaveAttribute("aria-expanded", "true");
  await expect(portal).toBeVisible();
  await expect(privacyErase).toBeVisible();
  // Moving to junk stays in Details.
  const junk = page.getByRole("button", { name: "Move to junk" });
  await expect(junk).toBeVisible();
  const portalBox = await portal.boundingBox();
  const junkBox = await junk.boundingBox();
  expect(junkBox?.y ?? 0).toBeGreaterThan((portalBox?.y ?? 0) + 20);
});
test("separates the message list from the composer and keeps the send actions together", async ({
  page,
  desk,
  signIn,
}) => {
  const id = desk.projects.alpha.tickets[0];
  await signIn();
  await page.route(`**/api/v1/tickets/${id}`, async (route) => {
    const response = await route.fetch();
    const ticket = (await response.json()) as Record<string, unknown>;
    await route.fulfill({
      response,
      json: {
        ...ticket,
        sender: { name: "Support", address: "from@example.test" },
        recipients: [{ name: "Fabian", address: `${"a".repeat(60)}@example.test` }],
      },
    });
  });
  const messages = page.getByRole("region", { name: "Messages" });
  const composer = page.locator(".conversation .composer");
  const actions = composer.locator(".compose-send-actions");
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 720 });
    await page.goto(`/tickets/${id}`);
    await expect(composer.locator(".compose-identity")).toContainText("@example.test");
    await expect(actions.getByRole("button", { name: "Send reply" })).toBeVisible();
    await expect(actions.getByRole("button", { name: "Send & Next" })).toBeVisible();
    const messageBox = await messages.boundingBox();
    const editorBox = await composer.boundingBox();
    expect(
      (editorBox?.y ?? 0) - ((messageBox?.y ?? 0) + (messageBox?.height ?? 0)),
    ).toBeGreaterThanOrEqual(10);
    expect(
      await composer.evaluate((element) => element.scrollWidth <= element.clientWidth + 1),
    ).toBe(true);
    for (const button of await actions.getByRole("button").all()) {
      const box = await button.boundingBox();
      expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(width);
    }
  }
});

test("allows collapsing the details on a tall screen", async ({ page, desk, signIn }) => {
  await page.setViewportSize({ width: 1440, height: 1200 });
  await signIn();
  await page.goto(`/tickets/${desk.projects.alpha.tickets[0]}`);
  const details = page.getByRole("button", { name: "Details", exact: true });
  const portal = page.getByRole("button", { name: "Create portal link" });
  await expect(portal).toBeVisible();
  await expect(details).toHaveAttribute("aria-expanded", "true");
  await details.click();
  await expect(portal).toBeHidden();
});

test("collapses the ticket header and composer independently", async ({ page, desk, signIn }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn();
  await page.goto(`/tickets/${desk.projects.alpha.tickets[0]}`);
  const heading = page.locator(".conversation-header");
  const subject = heading.getByRole("heading", { level: 2 });
  const messages = page.getByRole("region", { name: "Messages" });
  const headerToggle = page.getByRole("button", { name: "Ticket header", exact: true });
  const editorToggle = page.getByRole("button", { name: "Reply editor", exact: true });
  const editor = page.locator(".conversation .composer textarea");
  await editor.fill("Draft retained while reading and writing");
  const original = await heading.boundingBox();
  await headerToggle.click();
  await expect(headerToggle).toHaveAttribute("aria-expanded", "false");
  await expect(subject).toBeVisible();
  await expect(messages).toBeVisible();
  expect((await heading.boundingBox())?.height).toBeLessThan(original?.height ?? 0);
  await editorToggle.click();
  await expect(editorToggle).toHaveAttribute("aria-expanded", "false");
  await expect(editor).toBeHidden();
  await expect(messages).toBeVisible();
  await headerToggle.click();
  await expect(headerToggle).toHaveAttribute("aria-expanded", "true");
  await expect(editor).toBeHidden();
  await editorToggle.click();
  await expect(editor).toBeVisible();
  await expect(editor).toHaveValue("Draft retained while reading and writing");
});

test("reads long messages from the beginning in the split and compact layouts", async ({
  page,
  desk,
  signIn,
}) => {
  await signIn();
  const id = desk.projects.alpha.tickets[0];
  const paragraphs = Array.from({ length: 85 }, (_, i) => `Email paragraph ${String(i + 1)}.`);
  const html = paragraphs.map((paragraph) => `<p>${paragraph}</p>`).join("");
  await page.route(`**/api/v1/tickets/${id}`, async (route) => {
    const response = await route.fetch();
    const ticket = (await response.json()) as {
      messages: { html: string; hasOriginal: boolean }[];
    };
    const first = ticket.messages[0];
    if (first) {
      first.html = html;
      first.hasOriginal = true;
    }
    await route.fulfill({ response, json: ticket });
  });
  await page.route("**/api/v1/messages/*/original/preview", (route) =>
    route.fulfill({
      json: {
        subject: "Long original",
        from: "fixture@example.test",
        date: null,
        html,
        text: paragraphs.join("\n"),
        remoteImagesBlocked: 0,
      },
    }),
  );
  await page.setViewportSize({ width: 1280, height: 640 });
  await page.goto(`/tickets/${id}`);
  const messages = page.getByRole("region", { name: "Messages" });
  await expect(messages.getByText("Email paragraph 1.", { exact: true })).toBeInViewport();
  const preview = messages.getByRole("button", { name: "Preview original" });
  await expect(preview).not.toBeInViewport();
  await messages.focus();
  await page.keyboard.press("PageDown");
  await expect.poll(() => messages.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  await preview.click();
  const dialog = page.getByRole("dialog", { name: "Preview original" });
  await expect(dialog).toBeVisible();
  const formatted = dialog.frameLocator("iframe");
  await expect(formatted.getByText("Email paragraph 1.", { exact: true })).toBeInViewport();
  await formatted.getByText(paragraphs.at(-1) ?? "", { exact: true }).scrollIntoViewIfNeeded();
  await expect(formatted.getByText(paragraphs.at(-1) ?? "", { exact: true })).toBeInViewport();
  await dialog.getByRole("button", { name: "Plain text" }).click();
  const text = dialog.getByRole("region", { name: "Plain text" });
  await text.focus();
  await page.keyboard.press("PageDown");
  await expect.poll(() => text.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  await dialog.getByRole("button", { name: "Close", exact: true }).click();

  await page.setViewportSize({ width: 390, height: 700 });
  await page.reload();
  await expect(messages.getByText("Email paragraph 1.", { exact: true })).toBeInViewport();
  const conversation = page.getByRole("region", { name: "Ticket", exact: true });
  await expect(page.getByRole("region", { name: "Inbox", exact: true })).toBeHidden();
  await preview.scrollIntoViewIfNeeded();
  await expect(preview).toBeInViewport();
  expect(await conversation.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  await conversation.getByRole("button", { name: "Back", exact: true }).click();
  await expect(page.getByRole("region", { name: "Inbox", exact: true })).toBeVisible();
});

test("keeps the message ahead of inspector tools on a portrait tablet", async ({
  page,
  desk,
  signIn,
}) => {
  await page.setViewportSize({ width: 820, height: 1180 });
  await signIn();
  await page.goto(`/tickets/${desk.projects.alpha.tickets[0]}`);
  const details = page.getByRole("button", { name: "Details", exact: true });
  await expect(details).toHaveAttribute("aria-expanded", "false");
  await expect(page.getByRole("button", { name: "Create portal link" })).toBeHidden();
  const first = page.locator(".message").first();
  await expect(first).toBeInViewport();
  expect((await first.boundingBox())?.y).toBeLessThan(1180 / 3);
  await page.getByRole("button", { name: "Back", exact: true }).click();
  await expect(page.getByRole("button", { name: "All projects" })).toBeVisible();
});
