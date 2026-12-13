import { expect, freshDesk, test } from "./fixtures";
import { z } from "zod";

test.use({ desk: freshDesk });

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
  async function choose(value: string) {
    await filter.click();
    await page.locator('[data-assignment="' + value + '"]').click();
  }
  await expect(filter).toBeVisible();
  await filter.click();
  await expect(page.locator('[data-assignment=""]')).toHaveAttribute("aria-pressed", "true");
  const people = page.locator('[data-assignment^="user:"]');
  await expect(people).toHaveCount(2);
  const names = await people.allTextContents();
  expect(new Set(names).size).toBe(2);
  const other = z.string().parse(await people.first().getAttribute("data-assignment"));
  await page.keyboard.press("Escape");
  await expect(filter).toBeFocused();
  await page.locator(".filter-trigger").click();
  const solo = page.getByRole("checkbox", { name: desk.projects.beta.name });
  await solo.check();
  await expect(filter).toHaveCount(0);
  await solo.uncheck();
  await page.keyboard.press("Escape");
  const response = await page.request.post("/api/v1/projects/" + alpha.id + "/agents/managed", {
    data: { name: "Kundenservice und Rechnungsprüfung International", actions: ["ticket.read"] },
    headers,
  });
  expect(response.status()).toBe(201);
  const { id } = z.object({ id: z.uuid() }).parse(await response.json());
  const assigned = await page.request.post("/api/v1/tickets/" + alpha.tickets[0] + "/assign", {
    data: { userId: null, agentId: id },
    headers,
  });
  expect(assigned.ok()).toBe(true);
  const operators = z
    .array(z.object({ id: z.uuid(), email: z.string() }))
    .parse(await (await page.request.get("/api/v1/operators")).json());
  const me = z.uuid().parse(operators.find((entry) => entry.email === desk.email)?.id);
  for (const [ticket, userId] of [
    [alpha.tickets[1], other.slice(5)],
    [desk.projects.gamma.tickets[0], me],
  ] as const) {
    const result = await page.request.post("/api/v1/tickets/" + ticket + "/assign", {
      data: { userId, agentId: null },
      headers,
    });
    expect(result.ok()).toBe(true);
  }
  await page.goto("/");
  await expect(page.locator(".ticket-row.selected")).toBeVisible();
  const rows = page.locator(".ticket-row");
  await choose("mine");
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText(desk.projects.gamma.name);
  await choose("others");
  await expect(rows.first()).toContainText(alpha.name + " request 2");
  await choose(other);
  const search = page.locator(".search-field input");
  await search.fill("request");
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText(alpha.name + " request 2");
  await search.fill("");
  await choose("agents");
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText(alpha.name);
  await expect(page.locator(".ticket-row.selected")).toHaveCount(0);
  await page.locator(".next-ticket").click();
  await expect(page).toHaveURL(new RegExp(alpha.tickets[0]));
  await choose("unassigned");
  await expect(rows.filter({ hasText: alpha.name + " request 1" })).toHaveCount(0);
  await choose("agent:" + id);
  await expect(rows).toHaveCount(1);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(filter).toBeVisible();
  await expect(filter).toContainText("Kundenservice und Rechnungsprüfung International");
  await filter.click();
  const active = page.locator('[data-assignment="agent:' + id + '"]');
  await expect(active).toHaveAttribute("aria-pressed", "true");
  await expect(active).toBeInViewport();
  await page.locator('[data-assignment=""]').click();
  await expect(filter).toHaveAttribute("data-active", "false");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});
