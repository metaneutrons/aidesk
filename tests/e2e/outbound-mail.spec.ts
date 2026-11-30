import { expect, test } from "./fixtures";

test("starts new email conversations with a known contact and a new address", async ({
  page,
  desk,
  signIn,
}) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await signIn();
  await page.goto("/");
  const compose = page.getByRole("button", { name: "New email", exact: true });
  const dialog = page.getByRole("dialog", { name: "New outgoing email" });
  const ticket = page.getByRole("region", { name: "Ticket", exact: true });
  const ticketHeader = ticket.locator(".conversation-header");
  const email = dialog.getByRole("textbox", { name: "Recipient email", exact: true });
  const name = dialog.getByRole("textbox", { name: "Recipient name (optional)" });
  async function open() {
    await compose.click();
    await expect(dialog).toBeVisible();
    await dialog
      .getByRole("combobox", { name: "Project", exact: true })
      .selectOption({ label: desk.projects.alpha.name });
    await expect(
      dialog.getByText(`From: ${desk.projects.alpha.name} <${desk.prefix}-alpha@support.local>`, {
        exact: true,
      }),
    ).toBeVisible();
  }
  async function queue(subject: string, body: string) {
    await dialog.getByRole("textbox", { name: "Subject", exact: true }).fill(subject);
    await dialog.getByRole("textbox", { name: "Message (Markdown)" }).fill(body);
    await dialog.getByRole("button", { name: "Send email", exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(ticket.getByRole("heading", { name: subject, exact: true })).toBeVisible();
    await expect(ticket.getByText(body, { exact: true })).toBeVisible();
  }
  const known = `${desk.prefix}-alpha-1@example.test`;
  await open();
  await email.fill("Customer 1");
  await dialog.getByRole("button", { name: `Customer 1 · ${known}`, exact: true }).click();
  await expect(email).toHaveValue(known);
  await expect(name).toHaveValue("Customer 1");
  await expect(dialog.getByRole("textbox", { name: "Subject", exact: true })).toBeFocused();
  await queue("An update for a known contact", "Here is an update for you.");
  await expect(ticketHeader.getByText(`Customer 1 <${known}>`, { exact: true })).toBeVisible();

  await open();
  const unknown = `${desk.prefix}-new@example.test`;
  await email.fill(unknown);
  await expect(dialog.getByText(/No matching recipients/)).toBeVisible();
  await queue("An email to a new contact", "We are reaching out for the first time.");
  await expect(ticketHeader.getByText(unknown, { exact: true })).toBeVisible();
});
