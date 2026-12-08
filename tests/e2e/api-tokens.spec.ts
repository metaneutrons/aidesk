import { expect, test } from "./fixtures";
// Personal API tokens have a topic of their own in the account: make one, see it once, use it, revoke it.
test("makes a personal API token in its own account topic, shows it once and revokes it", async ({
  page,
  desk,
  signIn,
}) => {
  await signIn();
  await page.goto("/account/api-tokens");
  await expect(page.getByRole("heading", { level: 2, name: "API tokens" })).toBeVisible();
  const name = `E2E token ${desk.run}`;
  await page.getByLabel("Name").fill(name);
  await page.getByLabel("Valid for").selectOption("30");
  await page.getByRole("button", { name: "Make token" }).click();
  const shown = page.getByRole("status").filter({ hasText: "Copy the token now" });
  await expect(shown.locator("code")).toHaveText(/^aidesk_pat_[A-Za-z0-9_-]{43}$/);
  const token = (await shown.locator("code").textContent()) ?? "";
  // The token works without the browser session.
  const anonymous = await page.context().browser()?.newContext();
  const answer = await anonymous?.request.get("/api/v1/projects", {
    headers: { Authorization: `Bearer ${token}` },
  });
  expect(answer?.status()).toBe(200);
  await page.getByRole("button", { name: "Done" }).click();
  await expect(shown).toHaveCount(0);
  const row = page.locator(".token-list li").filter({ hasText: name });
  await expect(row).toContainText("Active");
  await row.getByRole("button", { name: `Revoke: ${name}` }).click();
  await expect(row).toContainText("Revoked");
  const after = await anonymous?.request.get("/api/v1/projects", {
    headers: { Authorization: `Bearer ${token}` },
  });
  expect(after?.status()).toBe(401);
  await anonymous?.close();
});
