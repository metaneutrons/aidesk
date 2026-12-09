import { expect, test } from "./fixtures";
// A resolved ticket can be opened again from its header, without a message.
test("reopens a resolved ticket from its header", async ({ page, desk, signIn }) => {
  await signIn();
  const ticketId = desk.projects.gamma.tickets[0];
  await page.goto(`/tickets/${ticketId}`);
  const status = page.locator(".status-badge");
  await expect(status).toHaveText("Open");
  await page.getByRole("button", { name: "Close ticket…", exact: true }).click();
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "Close ticket", exact: true })
    .click();
  await expect(status).toHaveText("Resolved");
  const reopen = page.getByRole("button", { name: "Reopen ticket", exact: true });
  await expect(reopen).toBeVisible();
  await expect(page.getByRole("button", { name: "Close ticket…", exact: true })).toBeHidden();
  await reopen.click();
  await expect(status).toHaveText("Open");
  await expect(reopen).toBeHidden();
  await expect(page.getByRole("button", { name: "Close ticket…", exact: true })).toBeVisible();
  const saved = await page.request.get(`/api/v1/tickets/${ticketId}`);
  expect((await saved.json()).ticket.status).toBe("open");
});
