import { expect, fixture, openSettings, test } from "./fixtures";

test("shows failed work of a managed project and runs it again", async ({ page, desk, signIn }) => {
  const project = desk.projects.alpha;
  const { jobId } = JSON.parse(fixture("failed-job", project.id)) as { jobId: string };
  await signIn();
  await page.goto("/");
  await openSettings(page, "Work health");
  const panel = page.getByRole("region", { name: "Work health" });
  await expect(panel.getByRole("status").first()).toContainText("Some work needs a person.");
  const card = panel.getByRole("group", { name: project.name });
  await expect(card.getByText("Failed jobs")).toBeVisible();
  const incident = card.locator(".work-incident").filter({ hasText: jobId });
  await expect(incident).toContainText("webhook_http_500");
  await incident.getByRole("button", { name: "Run again" }).click();
  await expect(card.locator(".work-incident").filter({ hasText: jobId })).toHaveCount(0);
});
