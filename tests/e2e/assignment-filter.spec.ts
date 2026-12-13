import { expect, test } from "./fixtures";
import { z } from "zod";

test("the assignment menu follows the visible team and next stays in the filtered list", async ({
  page,
  desk,
  signIn,
  baseURL,
}) => {
  test.setTimeout(120000);
  const headers = { origin: baseURL ?? "" };
  const { alpha } = desk.projects;
  await signIn();
  await page.goto("/");
  const filter = page.locator(".assignment-filter");
  await expect(page.locator(".ticket-row").first()).toBeVisible({ timeout: 30000 });
  await expect(filter).toBeVisible();
  await page.locator(".filter-trigger").click();
  const solo = page.getByRole("checkbox", { name: desk.projects.beta.name });
  await solo.check();
  await expect(filter).toHaveCount(0);
  await solo.uncheck();
  await page.keyboard.press("Escape");
  const response = await page.request.post("/api/v1/projects/" + alpha.id + "/agents/managed", {
    data: { name: "Assistant", actions: ["ticket.read"] },
    headers,
  });
  expect(response.status()).toBe(201);
  const { id } = z.object({ id: z.uuid() }).parse(await response.json());
  const assigned = await page.request.post("/api/v1/tickets/" + alpha.tickets[0] + "/assign", {
    data: { userId: null, agentId: id },
    headers,
  });
  expect(assigned.ok()).toBe(true);
  await page.goto("/");
  await expect(page.locator(".ticket-row.selected")).toBeVisible();
  await filter.selectOption("agents");
  const rows = page.locator(".ticket-row");
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText(alpha.name);
  await expect(page.locator(".ticket-row.selected")).toHaveCount(0);
  await page.locator(".next-ticket").click();
  await expect(page).toHaveURL(new RegExp(alpha.tickets[0]));
  await filter.selectOption("unassigned");
  await expect(rows.filter({ hasText: alpha.name + " request 1" })).toHaveCount(0);
  await filter.selectOption("agent:" + id);
  await expect(rows).toHaveCount(1);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(filter).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});
