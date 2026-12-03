import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "./fixtures";
// The search in the sources of knowledge of a ticket. The fixture project has none; what a source
// gives and how one that fails is shown is in the knowledge tests.
test("searches the knowledge of the project and says that it has no sources", async ({
  page,
  desk,
  signIn,
}) => {
  const { alpha } = desk.projects;
  await signIn();
  await page.goto(`/?ticket=${alpha.tickets[0]}`);
  const panel = page.getByRole("region", { name: "Ticket" });
  await panel.getByText("Knowledge", { exact: true }).click();
  const field = panel.getByRole("searchbox", { name: "Words to search for" });
  const search = panel.getByRole("button", { name: "Search", exact: true });
  await expect(search).toBeDisabled();
  await field.fill("printer");
  await search.click();
  await expect(panel.getByText("This project has no sources of knowledge.")).toBeVisible();
  const scan = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
    .exclude("[data-base-ui-focus-guard]")
    .analyze();
  expect(scan.violations.map((violation) => violation.id)).toEqual([]);
});

test("clears an earlier answer when a new knowledge query fails", async ({
  page,
  desk,
  signIn,
}) => {
  await signIn();
  await page.route("**/knowledge?q=*", (route) => {
    if (!route.request().url().endsWith("=printer")) return route.fulfill({ status: 503 });
    return route.fulfill({
      json: {
        passages: [
          {
            connectionId: "connection",
            kind: "wiki",
            source: "Office",
            reference: "manual",
            title: "Printer manual",
            text: "Service guide",
            fetchedAt: new Date().toISOString(),
          },
        ],
        sources: [],
      },
    });
  });
  await page.goto(`/?ticket=${desk.projects.alpha.tickets[0]}`);
  const panel = page.getByRole("region", { name: "Ticket" });
  await panel.getByText("Knowledge", { exact: true }).click();
  const field = panel.getByRole("searchbox", { name: "Words to search for" });
  await field.fill("printer");
  await field.press("Enter");
  await expect(panel.getByText("Printer manual")).toBeVisible();
  await field.fill("invoice");
  await expect(panel.getByText("Printer manual")).toHaveCount(0);
  await field.press("Enter");
  await expect(panel.locator(".knowledge [role=alert]")).toBeVisible();
  await expect(panel.getByText("Printer manual")).toHaveCount(0);
});
