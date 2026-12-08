import { randomUUID } from "node:crypto";
import { expect, test } from "./fixtures";

test("moves tickets to Trash, filters projects, restores, and confirms permanent deletion", async ({
  page,
  desk,
  signIn,
}) => {
  const ticketId = desk.projects.alpha.tickets[0];
  if (!ticketId) throw new Error("The test fixture has no alpha ticket.");
  const betaId = randomUUID();
  const readOnlyId = randomUUID();
  const trashedAt = new Date().toISOString();
  const alphaEntry = {
    id: ticketId,
    projectId: desk.projects.alpha.id,
    number: 41,
    subject: `${desk.projects.alpha.name} request 1`,
    trashedAt,
    canErase: true,
  };
  const entries: {
    id: string;
    projectId: string;
    number: number;
    subject: string;
    trashedAt: string;
    canErase: boolean;
  }[] = [
    {
      id: betaId,
      projectId: desk.projects.beta.id,
      number: 42,
      subject: "Beta ticket in Trash",
      trashedAt,
      canErase: true,
    },
    {
      id: readOnlyId,
      projectId: desk.projects.alpha.id,
      number: 43,
      subject: "Read-only ticket in Trash",
      trashedAt,
      canErase: false,
    },
  ];
  let moveCalls = 0;
  let restoreCalls = 0;
  let eraseCalls = 0;
  let eraseBody: unknown;
  const projectQueries: string[][] = [];

  await signIn();
  await page.route(/\/api\/v1\/trash(?:\?.*)?$/, async (route) => {
    const url = new URL(route.request().url());
    const projects = url.searchParams.getAll("project");
    projectQueries.push(projects);
    await route.fulfill({
      json: entries.filter((entry) => projects.length === 0 || projects.includes(entry.projectId)),
    });
  });
  await page.route(`**/api/v1/tickets/${ticketId}/trash`, async (route) => {
    moveCalls += 1;
    entries.push(alphaEntry);
    await route.fulfill({ json: { trashed: true } });
  });
  await page.route(`**/api/v1/trash/${betaId}/restore`, async (route) => {
    restoreCalls += 1;
    entries.splice(
      entries.findIndex((entry) => entry.id === betaId),
      1,
    );
    await route.fulfill({ json: { restored: true } });
  });
  await page.route(`**/api/v1/trash/${ticketId}/erase`, async (route) => {
    eraseCalls += 1;
    eraseBody = route.request().postDataJSON();
    entries.splice(
      entries.findIndex((entry) => entry.id === ticketId),
      1,
    );
    await route.fulfill({ json: { erased: true } });
  });

  await page.goto(`/tickets/${ticketId}`);
  const ticket = page.getByRole("region", { name: "Ticket" });
  await expect(ticket.getByRole("heading", { level: 2 })).toHaveText(
    `${desk.projects.alpha.name} request 1`,
  );
  await expect(ticket.getByRole("button", { name: "Privacy erase this ticket…" })).toBeVisible();

  const move = ticket.getByRole("button", { name: "Move to Trash…", exact: true });
  await move.click();
  const moveDialog = page.getByRole("alertdialog", { name: "Move ticket to Trash" });
  await expect(moveDialog.getByRole("button", { name: "Cancel" })).toBeVisible();
  await moveDialog.getByRole("button", { name: "Cancel" }).click();
  expect(moveCalls).toBe(0);
  await move.click();
  await page
    .getByRole("alertdialog", { name: "Move ticket to Trash" })
    .getByRole("button", { name: "Move to Trash", exact: true })
    .click();
  await expect.poll(() => moveCalls).toBe(1);

  await page
    .getByRole("navigation", { name: "Folders" })
    .getByRole("button", { name: "Trash" })
    .click();
  const trash = page.getByRole("region", { name: "Trash" });
  await expect(trash.getByText("Beta ticket in Trash")).toBeVisible();
  await expect(trash.getByText("Read-only ticket in Trash")).toBeVisible();

  await page.locator(".project-filter .filter-trigger").click();
  await page.getByRole("checkbox", { name: desk.projects.beta.name }).check();
  await page.locator(".project-filter .filter-trigger").click();
  await expect(trash.getByText("Beta ticket in Trash")).toBeVisible();
  await expect(trash.getByText(`${desk.projects.alpha.name} request 1`)).toHaveCount(0);
  await expect.poll(() => projectQueries.at(-1)).toEqual([desk.projects.beta.id]);
  await trash.getByRole("button", { name: "Restore", exact: true }).click();
  await expect.poll(() => restoreCalls).toBe(1);
  await expect(trash.getByText("Beta ticket in Trash")).toHaveCount(0);

  await page.locator(".project-filter .filter-trigger").click();
  await page.getByRole("button", { name: "All projects", exact: true }).click();
  await expect(trash.getByText(`${desk.projects.alpha.name} request 1`)).toBeVisible();
  await expect(trash.getByText("Read-only ticket in Trash")).toBeVisible();
  const readOnlyRow = trash.locator(".trash-row").filter({ hasText: "Read-only ticket in Trash" });
  await expect(
    readOnlyRow.getByText("You can view this ticket but cannot restore or permanently delete it."),
  ).toBeVisible();
  await expect(readOnlyRow.getByRole("button")).toHaveCount(0);

  const deleteRow = trash
    .locator(".trash-row")
    .filter({ hasText: `${desk.projects.alpha.name} request 1` });
  await deleteRow.getByRole("button", { name: "Delete permanently…" }).click();
  const deleteDialog = page.getByRole("alertdialog", { name: "Permanently delete this ticket" });
  await expect(deleteDialog.getByRole("button", { name: "Cancel" })).toBeVisible();
  await deleteDialog.getByRole("button", { name: "Cancel" }).click();
  expect(eraseCalls).toBe(0);
  await deleteRow.getByRole("button", { name: "Delete permanently…" }).click();
  await page
    .getByRole("alertdialog", { name: "Permanently delete this ticket" })
    .getByRole("button", { name: "Delete permanently", exact: true })
    .click();
  await expect.poll(() => eraseCalls).toBe(1);
  expect(eraseBody).toEqual({ expectedTrashedAt: trashedAt });
  await expect(trash.getByText(`${desk.projects.alpha.name} request 1`)).toHaveCount(0);
});

test("asks before shortening retention and keeps a visible cancel action", async ({
  page,
  signIn,
  desk,
}) => {
  let putCalls = 0;
  let saved: { days: number; expectedDays: number; confirmShorten: boolean } | undefined;
  let serverDays = 30;
  await signIn();
  const projectId = desk.projects.alpha.id;
  await page.route(`**/api/v1/projects/${projectId}/trash/policy`, async (route) => {
    if (route.request().method() === "GET") {
      await route.fulfill({ json: { days: serverDays } });
      return;
    }
    putCalls += 1;
    const change = route.request().postDataJSON() as NonNullable<typeof saved>;
    saved = change;
    if (change.expectedDays !== serverDays) {
      await route.fulfill({ status: 409, json: { error: "stale_version" } });
      return;
    }
    serverDays = change.days;
    await route.fulfill({ json: { days: serverDays } });
  });
  await page.goto(`/settings/projects/${projectId}/data`);
  const policy = page.getByRole("region", { name: "Trash retention" });
  const days = policy.getByLabel("Days in Trash");
  await expect(days).toHaveValue("30");
  await days.fill("10");
  await policy.getByRole("button", { name: "Save retention" }).click();
  const dialog = page.getByRole("alertdialog", { name: "Shorten Trash retention?" });
  await expect(dialog.getByText(/may permanently delete tickets.*next cleanup run/)).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Cancel" })).toBeVisible();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  expect(putCalls).toBe(0);

  await policy.getByRole("button", { name: "Save retention" }).click();
  await page
    .getByRole("alertdialog", { name: "Shorten Trash retention?" })
    .getByRole("button", { name: "Shorten and save" })
    .click();
  await expect.poll(() => putCalls).toBe(1);
  expect(saved).toEqual({ days: 10, expectedDays: 30, confirmShorten: true });
  await expect(policy.getByRole("status")).toHaveText("Trash retention saved.");

  serverDays = 40;
  await days.fill("5");
  await policy.getByRole("button", { name: "Save retention" }).click();
  await dialog.getByRole("button", { name: "Shorten and save" }).click();
  await expect(policy.getByRole("alert")).toContainText("Review the current value");
  await expect(days).toHaveValue("40");
});

test.describe("Trash navigation on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("opens Trash from the folder drawer", async ({ page, signIn }) => {
    await signIn();
    await page.route(/\/api\/v1\/trash(?:\?.*)?$/, (route) => route.fulfill({ json: [] }));
    await page.goto("/");
    await page.getByRole("button", { name: "Show folders" }).click();
    await page.getByRole("button", { name: "Trash", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Trash", level: 1 })).toBeVisible();
    await expect(page.getByRole("region", { name: "Trash" })).toContainText("Trash is empty.");
  });
});
