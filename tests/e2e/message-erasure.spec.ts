import { expect, test } from "./fixtures";

test("confirms and erases one message while keeping the ticket and its other messages", async ({
  page,
  desk,
  signIn,
}) => {
  await signIn();
  const { alpha } = desk.projects;
  const path = `/tickets/${alpha.tickets[0]}`;
  await page.goto(path);
  const ticket = page.getByRole("region", { name: "Ticket", exact: true });
  const messages = ticket.getByRole("region", { name: "Messages" });
  const original = messages.getByRole("article").filter({ hasText: "Customer message 1" });
  const noteText = "Erase this separate note";
  await ticket.getByRole("button", { name: "Internal note", exact: true }).click();
  await ticket.getByRole("textbox", { name: "Add a private note…" }).fill(noteText);
  await ticket.getByRole("button", { name: "Save note" }).click();
  const note = messages.getByRole("article").filter({ hasText: noteText });
  await expect(note).toBeVisible();

  const erase = note.getByRole("button", { name: "Erase message…" });
  const dialog = page.getByRole("alertdialog", { name: "Erase message", exact: true });
  await erase.click();
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Cancel", exact: true })).toBeFocused();
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(note).toBeVisible();

  await erase.click();
  await dialog.getByRole("button", { name: "Erase for good", exact: true }).click();
  await expect(note).toHaveCount(0);
  await expect(original).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`${path}$`));
  // The erasure refreshes the page data, and a reload during that refresh is aborted in Firefox: reload until one
  // gets through. Waiting for the network to be idle does not work, because the desk keeps asking in the background.
  await expect(async () => {
    await page.reload();
  }).toPass({ timeout: 15_000 });
  await expect(original).toBeVisible();
  await expect(note).toHaveCount(0);
});
