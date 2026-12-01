import type { Page } from "@playwright/test";
import { expect, openPasswordSignIn, test } from "./fixtures";
import { totp } from "./totp";

const conversation = (page: Page) => page.getByRole("region", { name: "Ticket" });

test("canonical and legacy ticket links preserve deep links through sign-in and reload", async ({
  page,
  desk,
}) => {
  const ticket = desk.projects.alpha.tickets[0];
  const query = "filter=status%3Aopen&protocol=v1";
  const canonical = `/tickets/${ticket}?${query}`;

  await page.goto(canonical);
  await expect(page).toHaveURL(/\/login\?next=/);
  await openPasswordSignIn(page);
  await page.getByLabel("Email address").fill(desk.email);
  await page.getByLabel("Password").fill(desk.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.getByLabel("Authentication code").fill(totp(desk.totpSecret));
  await page.getByRole("button", { name: "Verify" }).click();

  await expect(page).toHaveURL(new RegExp(`/tickets/${ticket}\\?${query}$`));
  await expect(conversation(page).getByRole("heading", { level: 2 })).toHaveText(
    `${desk.projects.alpha.name} request 1`,
  );
  await page.reload();
  await expect(page).toHaveURL(new RegExp(`/tickets/${ticket}\\?${query}$`));
  await expect(conversation(page).getByRole("heading", { level: 2 })).toHaveText(
    `${desk.projects.alpha.name} request 1`,
  );

  await page.goto(`/?ticket=${ticket}&${query}`);
  await expect(page).toHaveURL(new RegExp(`/tickets/${ticket}\\?${query}$`));
  await expect(conversation(page).getByRole("heading", { level: 2 })).toHaveText(
    `${desk.projects.alpha.name} request 1`,
  );
});

test("browser back and forward follow ticket selections", async ({ page, desk, signIn }) => {
  const { alpha } = desk.projects;
  await signIn();
  await page.goto("/");
  await page.getByRole("navigation").getByRole("button", { name: "Inbox" }).click();

  const inbox = page.getByRole("region", { name: "Inbox" });
  const conversationPanel = conversation(page);
  const first = alpha.tickets[0];
  const second = alpha.tickets[1];
  await inbox
    .locator("button.ticket-row")
    .filter({ hasText: `${alpha.name} request 1` })
    .click();
  await expect(page).toHaveURL(new RegExp(`/tickets/${first}$`));
  await expect(conversationPanel.getByRole("heading", { level: 2 })).toHaveText(
    `${alpha.name} request 1`,
  );

  await inbox
    .locator("button.ticket-row")
    .filter({ hasText: `${alpha.name} request 2` })
    .click();
  await expect(page).toHaveURL(new RegExp(`/tickets/${second}$`));
  await expect(conversationPanel.getByRole("heading", { level: 2 })).toHaveText(
    `${alpha.name} request 2`,
  );

  await page.goBack();
  await expect(page).toHaveURL(new RegExp(`/tickets/${first}$`));
  await expect(conversationPanel.getByRole("heading", { level: 2 })).toHaveText(
    `${alpha.name} request 1`,
  );

  await page.goForward();
  await expect(page).toHaveURL(new RegExp(`/tickets/${second}$`));
  await expect(conversationPanel.getByRole("heading", { level: 2 })).toHaveText(
    `${alpha.name} request 2`,
  );
});
