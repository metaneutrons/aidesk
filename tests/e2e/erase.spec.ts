import { randomUUID } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import nodemailer from "nodemailer";
import { z } from "zod";
import { expect, openSettings, test } from "./fixtures";
// Erasing data: a mail that arrives over the real protocol becomes a ticket, the ticket is erased from its header
// after the numbers were shown, and everything about a requester is erased from the settings. The mails are the
// test's own, so nothing of the fixture is touched.
test.describe.configure({ mode: "serial" });
test.skip(({ browserName }) => browserName !== "chromium", "Protocol round trip; runs once.");
const smtp = nodemailer.createTransport({
  host: process.env.E2E_MAILBOX_HOST ?? "127.0.0.1",
  port: 3025,
  secure: false,
  ignoreTLS: true,
});
const ticketList = z.array(z.object({ id: z.string(), subject: z.string() }));
test("erases a ticket and a requester after showing what goes", async ({ page, desk, signIn }) => {
  const { alpha } = desk.projects;
  const customer = `${desk.prefix}-erase@example.test`;
  const mailbox = `${desk.prefix}-alpha@support.local`;
  const subjects = [
    `Erase one ${randomUUID()}`,
    `Erase two ${randomUUID()}`,
    `Erase three ${randomUUID()}`,
  ];
  const subjectToErase = subjects[0] ?? "";
  const ids = new Map<string, string>();
  await signIn();
  const tickets = async () =>
    ticketList.parse(await (await page.request.get(`/api/v1/tickets?project=${alpha.id}`)).json());
  const arrived = async (subject: string) => {
    await expect
      .poll(async () => (await tickets()).find((ticket) => ticket.subject === subject)?.id ?? "", {
        timeout: 45_000,
        intervals: [1000],
      })
      .not.toBe("");
    ids.set(subject, (await tickets()).find((ticket) => ticket.subject === subject)?.id ?? "");
  };
  for (const subject of subjects)
    await smtp.sendMail({
      from: `Kim Eraser <${customer}>`,
      to: mailbox,
      subject,
      text: "Please erase me.",
      attachments: [{ filename: "note.txt", content: `note ${subject}` }],
    });
  for (const subject of subjects) await arrived(subject);
  // Both entry points show the impact before an erase can be confirmed.
  await page.goto("/");
  await page.getByRole("navigation").getByRole("button", { name: "Inbox", exact: true }).click();
  await page.getByRole("textbox", { name: "Search tickets", exact: true }).fill(subjectToErase);
  const inbox = page.getByRole("region", { name: "Inbox" });
  const rowAction = inbox.getByRole("button", { name: `Erase ticket: ${subjectToErase}` });
  const dialog = page.getByRole("alertdialog", { name: "Erase this ticket" });
  await rowAction.click();
  await expect(dialog.getByText("1 ticket", { exact: true })).toBeVisible();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(rowAction).toBeFocused();
  expect((await tickets()).some((ticket) => ticket.subject === subjects[0])).toBe(true);
  await page.goto(`/?ticket=${ids.get(subjects[0] ?? "") ?? ""}`);
  const panel = page.getByRole("region", { name: "Ticket" });
  await panel.getByRole("button", { name: "Erase this ticket…" }).click();
  const group = dialog;
  await expect(group.getByText("1 ticket", { exact: true })).toBeVisible();
  await expect(group.getByText("1 message", { exact: true })).toBeVisible();
  await expect(group.getByText("1 attached file")).toBeVisible();
  await expect(group.getByText(/Backups of the installation keep the data/)).toBeVisible();
  const scan = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
    .exclude("[data-base-ui-focus-guard]")
    .exclude(".design-frame")
    .analyze();
  expect(scan.violations.map((violation) => violation.id)).toEqual([]);
  await group.getByRole("button", { name: "Cancel" }).click();
  expect((await tickets()).some((ticket) => ticket.subject === subjects[0])).toBe(true);
  await panel.getByRole("button", { name: "Erase this ticket…" }).click();
  await dialog.getByRole("button", { name: "Erase for good" }).click();
  await expect
    .poll(async () => (await tickets()).some((ticket) => ticket.subject === subjects[0]))
    .toBe(false);
  expect(
    (await page.request.get(`/api/v1/tickets/${ids.get(subjects[0] ?? "") ?? ""}`)).status(),
  ).toBe(404);
  // Everything about the requester, from the settings: the address is shown with the counts.
  await page.goto("/");
  await openSettings(page, "Data and privacy", alpha.name);
  const section = page.locator("section.erase-requester").filter({
    has: page.getByRole("heading", { name: `Erase a requester` }),
  });
  const requesterInput = section.getByLabel("Address of the requester");
  const showRequester = section.getByRole("button", { name: "Show what would be erased" });
  const other = `${desk.prefix}-erase-other@example.test`;
  let releaseA!: () => void;
  let reachedA!: () => void;
  const delayedA = new Promise<void>((resolve) => {
    releaseA = resolve;
  });
  const reachedRequestA = new Promise<void>((resolve) => {
    reachedA = resolve;
  });
  const requesterPreviewUrl = `/api/v1/projects/${alpha.id}/erasure/requester`;
  await page.route(
    (url) => url.pathname === requesterPreviewUrl && url.searchParams.get("email") === customer,
    async (route) => {
      reachedA();
      await delayedA;
      await route.continue();
    },
  );
  await requesterInput.fill(customer);
  await showRequester.click();
  await reachedRequestA;
  const responseA = page.waitForResponse(
    (response) =>
      response.url().includes(requesterPreviewUrl) &&
      response.url().includes(encodeURIComponent(customer)),
  );
  await requesterInput.fill(other);
  releaseA();
  await responseA;
  await expect(section.getByRole("group", { name: `Erasing ${customer}` })).toHaveCount(0);
  await page.unrouteAll();

  await showRequester.click();
  const shownOther = section.getByRole("group", { name: `Erasing ${other}` });
  await expect(shownOther.getByText(`Erase all matching data for ${other}?`)).toBeVisible();

  const draftOnly = `${desk.prefix}-draft-only@example.test`;
  await page.route(
    (url) => url.pathname === requesterPreviewUrl && url.searchParams.get("email") === draftOnly,
    (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          counts: {
            tickets: 0,
            messages: 0,
            attachments: 0,
            originals: 0,
            translations: 0,
            issueLinks: 0,
            portalRecords: 0,
            runs: 0,
            jobs: 0,
            ingress: 0,
            compositionDrafts: 1,
          },
          outOfReach: { webhookEvents: 0, issuesCreated: 0, exports: 0 },
          tickets: [],
        }),
      }),
  );
  await requesterInput.fill(draftOnly);
  await showRequester.click();
  const shownDraft = section.getByRole("group", { name: `Erasing ${draftOnly}` });
  await expect(shownDraft.getByText("1 composition draft", { exact: true })).toBeVisible();
  await expect(shownDraft.getByRole("button", { name: "Erase for good" })).toBeEnabled();
  await page.unrouteAll();

  await requesterInput.fill(customer.toUpperCase());
  await showRequester.click();
  const shown = section.getByRole("group", { name: `Erasing ${customer}` });
  await expect(shown.getByText(`Erase all matching data for ${customer}?`)).toBeVisible();
  await expect(shown.getByText("2 tickets", { exact: true })).toBeVisible();
  await shown.getByRole("button", { name: "Erase for good" }).click();
  await expect(section.getByRole("status")).toContainText("Erased: 2 tickets");
  await expect
    .poll(
      async () => (await tickets()).filter((ticket) => subjects.includes(ticket.subject)).length,
    )
    .toBe(0);
});
