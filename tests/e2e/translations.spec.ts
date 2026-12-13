import AxeBuilder from "@axe-core/playwright";
import { z } from "zod";
import { expect, remote, test } from "./fixtures";
// Translations in the desk: asking for one on a message, what is shown when none can be made, and
// the translation of a draft. No model is set up in the stack, so the worker and the routes answer
// that none can be made; the cases with a model are in the translation tests.
test.describe.configure({ mode: "serial" });
test("asks for a translation, shows why there is none, and translates a draft", async ({
  page,
  desk,
  signIn,
}) => {
  test.skip(
    remote,
    "The translation is made by a job, and a deployment takes jobs only when its schedule calls the worker.",
  );
  const { alpha } = desk.projects;
  await signIn();
  await page.goto(`/?ticket=${alpha.tickets[0]}`);
  const panel = page.getByRole("region", { name: "Ticket" });
  await panel.getByText("Translate", { exact: true }).first().click();
  const into = panel.getByRole("combobox", { name: "Translate", exact: true }).first();
  await expect(into).toBeVisible();
  await into.selectOption("fr");
  // The worker finds no model and says so on the record; the source is untouched.
  // The worker takes the job within a few seconds, more when other tests keep it busy.
  await expect(panel.getByText(/No translation \(ai_not_configured\)/)).toBeVisible({
    timeout: 20_000,
  });
  await expect(panel.getByText(/Machine translation into/)).toBeVisible();
  const scan = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
    .exclude("[data-base-ui-focus-guard]")
    .analyze();
  expect(scan.violations.map((violation) => violation.id)).toEqual([]);
  await panel.getByRole("button", { name: "Remove translations" }).click();
  await expect(panel.getByText(/No translation \(/)).toHaveCount(0);
  // A draft: the button needs text, and without a model the field is left as it was.
  const field = panel.getByRole("textbox", { name: "Write your reply in Markdown…" });
  const button = panel.getByRole("button", { name: /^Translate to/ });
  await field.fill("");
  await expect(button).toBeDisabled();
  await field.fill(
    "Hallo, wir haben den Fehler gefunden und behoben. Bitte versuche es noch einmal.",
  );
  await expect(button).toBeEnabled();
  await button.click();
  await expect(panel.getByRole("alert")).toBeVisible();
  await expect(field).toHaveValue(
    "Hallo, wir haben den Fehler gefunden und behoben. Bitte versuche es noch einmal.",
  );
});

test("uses the latest incoming language for an outgoing translation and its send metadata", async ({
  page,
  desk,
  signIn,
}) => {
  const ticket = desk.projects.gamma.tickets[1];
  let messageTarget = "";
  let draftTarget = "";
  let sentLanguage = "";
  await signIn();
  const response = await page.request.get(`/api/v1/tickets/${ticket}`);
  expect(response.ok()).toBe(true);
  const body = z
    .object({
      messages: z.array(z.object({ authorType: z.string(), language: z.string() }).loose()),
    })
    .loose()
    .parse(await response.json());
  const incoming = [...body.messages]
    .reverse()
    .find((message) => message.authorType === "customer");
  if (!incoming) throw new Error("The fixture ticket has no incoming message");
  incoming.language = "de";
  await page.route(`**/api/v1/tickets/${ticket}`, async (route) => {
    if (route.request().method() === "GET") await route.fulfill({ json: body });
    else await route.continue();
  });
  await page.route("**/api/v1/messages/*/translations", async (route) => {
    if (route.request().method() === "GET") {
      await route.fulfill({ json: [] });
      return;
    }
    messageTarget = z
      .object({ language: z.string() })
      .parse(route.request().postDataJSON()).language;
    await route.fulfill({
      status: 202,
      json: {
        id: "00000000-0000-4000-8000-000000000001",
        language: messageTarget,
        status: "queued",
      },
    });
  });
  await page.route(`**/api/v1/tickets/${ticket}/translate-draft`, async (route) => {
    draftTarget = z.object({ language: z.string() }).parse(route.request().postDataJSON()).language;
    await route.fulfill({ json: { text: "Der Fehler wurde gefunden und behoben." } });
  });
  await page.route(`**/api/v1/tickets/${ticket}/reply`, async (route) => {
    sentLanguage = z
      .object({ language: z.string() })
      .parse(route.request().postDataJSON()).language;
    await route.fulfill({ json: { id: "00000000-0000-4000-8000-000000000002", duplicate: false } });
  });
  await page.goto(`/?ticket=${ticket}`);
  const panel = page.getByRole("region", { name: "Ticket" });
  const incomingMessage = panel.getByRole("article").filter({ hasText: "Customer message 2" });
  await incomingMessage.getByRole("button", { name: "Translate", exact: true }).click();
  const incomingDefault = incomingMessage.getByRole("button", {
    name: "Translate into English (default)",
  });
  await expect(incomingDefault).toBeVisible();
  await incomingDefault.click();
  await expect.poll(() => messageTarget).toBe("en");

  const field = panel.getByRole("textbox", { name: "Write your reply in Markdown…" });
  await field.fill("We found the issue and fixed it.");
  await panel.getByRole("button", { name: "Translate to German" }).click();
  await expect(field).toHaveValue("Der Fehler wurde gefunden und behoben.");
  expect(draftTarget).toBe("de");
  await panel.getByRole("button", { name: "Send reply", exact: true }).click();
  await expect.poll(() => sentLanguage).toBe("de");

  const tooLong = "x".repeat(20_001);
  await expect(field).toBeEditable();
  await field.fill(tooLong);
  await panel.getByRole("button", { name: "Translate to German" }).click();
  await expect(panel.getByRole("alert")).toContainText(
    "This text is longer than 20,000 characters.",
  );
  expect(draftTarget).toBe("de");
  await expect(field).toHaveValue(tooLong);
  await page.unrouteAll({ behavior: "wait" });
});
