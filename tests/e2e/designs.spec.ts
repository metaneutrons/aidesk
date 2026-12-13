import AxeBuilder from "@axe-core/playwright";
import { z } from "zod";
import { expect, mailpit, openSettings, test } from "./fixtures";
// Mail design settings: draft preview, versions, selection and the test mail
// that goes to the signed-in person.
test.describe.configure({ mode: "serial" });
const found = z.object({
  messages: z.array(z.object({ ID: z.string(), Subject: z.string() })),
});
test("keeps a generated suggestion in its project until it is previewed and explicitly used", async ({
  page,
  desk,
  signIn,
}) => {
  const { alpha, gamma } = desk.projects;
  await signIn();
  await page.goto("/");
  await openSettings(page, "Mail design", alpha.name);
  const section = page.getByRole("region", { name: "Mail design" });
  const topicList = page.getByRole("complementary", { name: "Topics" });
  const projectChoice = topicList.getByRole("combobox", { name: "Project" });
  const logoAssetId = "c0839c34-6650-4c35-8586-7dc5bcf2fa20";
  let releaseGeneration!: () => void;
  let generationPayload: { prompt: string; current?: Record<string, unknown> } | undefined;
  let observeGeneration!: () => void;
  const generationObserved = new Promise<void>((resolve) => {
    observeGeneration = resolve;
  });
  const generationHeld = new Promise<void>((resolve) => {
    releaseGeneration = resolve;
  });
  let releaseTestMail!: () => void;
  let testMailPayload:
    { config?: Record<string, unknown>; language: string; version?: number } | undefined;
  let observeTestMail!: () => void;
  let observeTestStatus!: () => void;
  const testMailObserved = new Promise<void>((resolve) => {
    observeTestMail = resolve;
  });
  const testMailHeld = new Promise<void>((resolve) => {
    releaseTestMail = resolve;
  });
  const testStatusObserved = new Promise<void>((resolve) => {
    observeTestStatus = resolve;
  });
  await page.route(`**/api/v1/projects/${alpha.id}/designs/generate`, async (route) => {
    generationPayload = route.request().postDataJSON();
    observeGeneration();
    await generationHeld;
    await route.fulfill({
      json: {
        runId: "cdd6f36c-8a11-4ba7-855c-af9f1952fe2d",
        config: {
          accent: "#224466",
          fontFamily: "sans",
          headerTexts: { en: "Generated English header", de: "Generierte deutsche Kopfzeile" },
          logoAssetId,
          footer: { en: "Generated footer" },
        },
      },
    });
  });
  await page.route(`**/api/v1/projects/${alpha.id}/designs/preview`, async (route) => {
    const body = route.request().postDataJSON() as {
      config?: { headerTexts?: { en?: string }; logoAssetId?: string };
      version?: number;
    };
    const header = body.config?.headerTexts?.en ?? (body.version ? "Saved design" : "Built-in");
    const logo = body.config?.logoAssetId
      ? `<img alt="Logo" src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lfoAAAAASUVORK5CYII=" />`
      : "";
    await route.fulfill({
      json: {
        version: body.version ?? 0,
        html: `<!doctype html><html><body>${logo}<h1>${header}</h1></body></html>`,
        text: header,
      },
    });
  });
  await page.route(`**/api/v1/projects/${alpha.id}/designs/test`, async (route) => {
    testMailPayload = route.request().postDataJSON();
    observeTestMail();
    await testMailHeld;
    await route.fulfill({ json: { id: `job-${desk.run}` } });
  });
  await page.route(`**/api/v1/test-mails/job-${desk.run}`, async (route) => {
    observeTestStatus();
    await route.fulfill({ json: { status: "succeeded", code: null } });
  });
  let writes = 0;
  await page.route(`**/api/v1/projects/${alpha.id}/designs`, async (route) => {
    if (route.request().method() === "POST") writes += 1;
    await route.continue();
  });
  await page.route(`**/api/v1/projects/${alpha.id}/designs/select`, async (route) => {
    writes += 1;
    await route.continue();
  });

  const form = section.locator("form");
  await form.getByLabel("Accent color").fill("#aa3355");
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><circle cx=".5" cy=".5" r=".5"/></svg>';
  const prompt = `Make this a calm mail design. Use this logo: ${svg}`;
  await section.getByLabel("Instructions for the mail design").fill(prompt);
  await section.getByRole("button", { name: "Generate suggestion" }).click();
  await generationObserved;
  await expect.poll(() => generationPayload?.prompt).toContain(svg);

  await projectChoice.selectOption({ label: gamma.name });
  await expect(section.locator("form").getByLabel("Accent color")).toBeVisible();
  await section.locator("form").getByLabel("Accent color").fill("#44aa66");
  releaseGeneration();
  await expect(section.locator("form").getByLabel("Accent color")).toHaveValue("#44aa66");
  await expect(
    section.getByText("Suggestion ready. Open the preview to review and use it."),
  ).toHaveCount(0);

  await projectChoice.selectOption({ label: alpha.name });
  await expect(form.getByLabel("Accent color")).toHaveValue("#aa3355");
  await expect(
    section.getByText("Suggestion ready. Open the preview to review and use it."),
  ).toBeVisible();
  await expect(section.getByRole("button", { name: "Use suggestion" })).toHaveCount(0);
  await section.getByRole("button", { name: "Preview suggestion" }).click();
  const frame = section.frameLocator("iframe");
  await expect(frame.getByRole("img", { name: "Logo" })).toBeVisible();
  await expect(frame.getByRole("heading", { name: "Generated English header" })).toBeVisible();
  await expect(section.getByRole("button", { name: "Use suggestion" })).toBeVisible();
  await expect(form.getByLabel("Accent color")).toHaveValue("#aa3355");

  await section.getByRole("button", { name: "Use suggestion" }).click();
  await expect(form.getByLabel("Accent color")).toHaveValue("#224466");
  await expect(section.getByText("Logo selected for this draft")).toBeVisible();
  await expect(section.getByRole("button", { name: "Remove logo" })).toBeVisible();
  await expect.poll(() => writes).toBe(0);
  await expect(section.getByRole("button", { name: "Use: Version 1" })).toHaveCount(0);

  const language = section.getByLabel("Language for editing and preview");
  await language.selectOption("pt-PT");
  await form.getByLabel("Header text (Português (Portugal))").fill("Apoio");
  await language.selectOption("en");
  await expect(form.getByLabel("Header text (English)")).toHaveValue("Generated English header");
  await language.selectOption("de");
  await expect(form.getByLabel("Accent color")).toHaveValue("#224466");
  await form.getByRole("button", { name: "Send test mail of draft" }).click();
  await testMailObserved;
  await expect.poll(() => testMailPayload?.language).toBe("de");
  expect(testMailPayload?.config).toMatchObject({
    accent: "#224466",
    logoAssetId,
    headerTexts: {
      en: "Generated English header",
      de: "Generierte deutsche Kopfzeile",
      "pt-PT": "Apoio",
    },
  });
  expect(testMailPayload?.version).toBeUndefined();
  await projectChoice.selectOption({ label: gamma.name });
  releaseTestMail();
  await testStatusObserved;
  await expect(section.getByText("Test mail sent to your address")).toHaveCount(0);
  await projectChoice.selectOption({ label: alpha.name });
  await expect(section.getByText("Test mail sent to your address")).toBeVisible();
});

test("previews a draft, saves a version, uses it and sends a test mail", async ({
  page,
  desk,
  signIn,
}) => {
  // The test mail waits for the worker and for the mailbox of the stack, up to 45 seconds each; the test has to be allowed
  // to wait that long, so that a slow worker is reported as the assertion that did not come true and not as a test that
  // ran out of time somewhere.
  test.setTimeout(150_000);
  const header = `Design ${desk.run}`;
  await signIn();
  await page.goto("/");
  await openSettings(page, "Mail design", desk.projects.alpha.name);
  const section = page.getByRole("region", { name: "Mail design" });
  await expect(section.getByText("Built-in design", { exact: true })).toBeVisible();
  await expect(section.getByText("In use", { exact: true })).toBeVisible();
  // A draft is previewed before it is saved.
  const form = section.locator("form");
  await form.getByLabel("Accent color").fill("#aa3355");
  await form.getByLabel("Header text (English)").fill(header);
  await form.getByLabel("Footer (English)").fill("E2E footer text");
  await form.getByRole("button", { name: "Preview draft" }).click();
  const frame = section.frameLocator("iframe");
  await expect(frame.getByText(header)).toBeVisible();
  await expect(frame.getByText("E2E footer text")).toBeVisible();
  await expect(section.getByRole("heading", { name: /Preview: Draft/ })).toBeVisible();
  // Saved as a version, then selected.
  await form.getByRole("button", { name: "Save as new version" }).click();
  await expect(section.getByText("Version 1", { exact: true })).toBeVisible();
  await section.getByRole("button", { name: "Use: Version 1" }).click();
  await expect(section.getByText("In use", { exact: true })).toBeVisible();
  await expect(section.getByRole("button", { name: "Use: Version 1" })).toHaveCount(0);
  await section.getByRole("button", { name: "Show: Version 1" }).click();
  await expect(frame.getByText(header)).toBeVisible();
  try {
    await section.getByRole("button", { name: "Send test mail: Version 1" }).click();
    await expect(section.getByText("Test mail sent to your address")).toBeVisible({
      timeout: 45_000,
    });
    const subject = `[Test] ${desk.projects.alpha.name}, design version 1`;
    let id = "";
    await expect
      .poll(
        async () => {
          id =
            found
              .parse(
                await (
                  await page.request.get(
                    `${mailpit}/api/v1/search?query=${encodeURIComponent(`to:${desk.email}`)}`,
                  )
                ).json(),
              )
              .messages.find((message) => message.Subject === subject)?.ID ?? "";
          return id;
        },
        { timeout: 45_000, intervals: [1000] },
      )
      .not.toBe("");
    const message = z
      .object({ HTML: z.string(), Text: z.string() })
      .parse(await (await page.request.get(`${mailpit}/api/v1/message/${id}`)).json());
    expect(message.HTML).toContain("#aa3355");
    expect(message.HTML).toContain(header);
    expect(message.Text).toContain("E2E footer text");
  } finally {
    // The built-in design again, so other tests see the default.
    await section.getByRole("button", { name: "Use: Built-in design" }).click();
  }
});
// The mail itself, outside the preview frame, in both appearances: the header
// text once stayed dark on the dark card.
for (const colorScheme of ["light", "dark"] as const) {
  test(`renders the mail template without detectable violations in ${colorScheme} appearance`, async ({
    page,
    desk,
    signIn,
    baseURL,
  }) => {
    await signIn();
    const preview = await page.request.post(
      `/api/v1/projects/${desk.projects.alpha.id}/designs/preview`,
      {
        data: {
          config: { accent: "#aa3355", headerText: `Design ${desk.run}`, footer: { en: "Footer" } },
        },
        headers: { origin: baseURL ?? "" },
      },
    );
    const { html } = z.object({ html: z.string() }).parse(await preview.json());
    await page.emulateMedia({ colorScheme });
    await page.setContent(html);
    const scan = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
      .analyze();
    expect(
      scan.violations.map((violation) => ({
        rule: violation.id,
        targets: violation.nodes.map((node) => node.target.join(" ")),
      })),
    ).toEqual([]);
  });
}
