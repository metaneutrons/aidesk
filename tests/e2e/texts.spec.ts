import AxeBuilder from "@axe-core/playwright";
import { z } from "zod";
import { expect, openSettings, test } from "./fixtures";
// Texts: a project's own wording replaces the built-in text, here on the
// customer page, and returns to it when the text is reset.
test.describe.configure({ mode: "serial" });
// This test failed twice in CI with `socket hang up (ECONNRESET)` on its first API
// request after a long step in the page. The likely cause is a connection that the
// server had closed while it was idle (the default of Node is 5 seconds) and that
// the client used again. Playwright repeats exactly that error, so the calls ask for it.
test("sets the label of the reply button and resets it", async ({
  page,
  desk,
  signIn,
  browser,
  baseURL,
}) => {
  const { alpha } = desk.projects;
  const label = `Submit answer ${desk.run}`;
  await signIn();
  await page.goto("/");
  await openSettings(page, "Texts", alpha.name);
  const section = page.getByRole("region", { name: `Texts` });
  const entry = section.getByRole("group", { name: "Label of the button that sends a reply" });
  await entry.getByText("Label of the button that sends a reply", { exact: true }).click();
  const field = entry.getByRole("textbox", { name: /\(English\)/ });
  await expect(field).toHaveValue("Send reply");
  try {
    await field.fill(label);
    await entry.getByRole("button", { name: "Save English text" }).click();
    await expect(section.getByText("Saved.")).toBeVisible();
    await expect(field).toHaveValue(label);
    // After the save the desk refreshes the page, and Next puts the title back a moment later; in Firefox a scan
    // could run in between and report a page without a title. The scan is repeated until the page has settled, so a
    // violation that stays still fails the test.
    const violations = async () =>
      (
        await new AxeBuilder({ page })
          .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
          .exclude("[data-base-ui-focus-guard]")
          .exclude(".design-frame")
          .analyze()
      ).violations.map((violation) => violation.id);
    await expect.poll(violations, { timeout: 10_000 }).toEqual([]);
    // The customer page shows the project's wording.
    const link = z.object({ url: z.string() }).parse(
      await (
        await page.request.post(`/api/v1/tickets/${alpha.tickets[0]}/portal-link`, {
          headers: { origin: baseURL ?? "" },
          data: {},
          maxRetries: 3,
        })
      ).json(),
    );
    const customer = await (await browser.newContext({ locale: "en" })).newPage();
    await customer.goto(link.url);
    await expect(customer.getByRole("button", { name: label })).toBeVisible();
    // Reset: the built-in wording returns.
    await entry.getByRole("button", { name: "Use the built-in wording (English)" }).click();
    await expect(field).toHaveValue("Send reply");
    await customer.reload();
    await expect(customer.getByRole("button", { name: "Send reply" })).toBeVisible();
  } finally {
    const versions = z.array(z.object({ version: z.number(), text: z.string().nullable() })).parse(
      await (
        await page.request.get(`/api/v1/projects/${alpha.id}/texts/portal.send/en/versions`, {
          maxRetries: 3,
        })
      ).json(),
    );
    if (versions[0]?.text !== null && versions[0] !== undefined)
      await page.request.put(`/api/v1/projects/${alpha.id}/texts/portal.send/en`, {
        headers: { origin: baseURL ?? "" },
        data: { text: null, expectedVersion: versions[0].version },
        maxRetries: 3,
      });
  }
});
