import { randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import { expect, openSettings, remote, test } from "./fixtures";
import { createIdpUser, deleteIdpUser } from "./keycloak";
// Operator and token administration through the settings view.
test.describe.configure({ mode: "serial" });
test("keeps the person form after the server rejects an operator", async ({ page, signIn }) => {
  await signIn();
  await page.route("**/api/v1/operators", async (route) => {
    if (route.request().method() === "POST") {
      await route.fulfill({
        status: 422,
        contentType: "application/json",
        body: '{"error":"invalid_input"}',
      });
      return;
    }
    await route.continue();
  });
  await page.goto("/settings/people");
  const form = page
    .locator("form")
    .filter({ has: page.getByRole("heading", { name: "Add operator" }) });
  await form.getByLabel("Name").fill("Unchanged name");
  await form.getByLabel("Email address").fill("unchanged@example.test");
  await form.getByRole("button", { name: "Add operator" }).click();
  await expect(form.getByRole("alert")).toHaveText(
    "The operator could not be created. Check the name and email address, then try again.",
  );
  await expect(form.getByLabel("Name")).toHaveValue("Unchanged name");
  await expect(form.getByLabel("Email address")).toHaveValue("unchanged@example.test");
});

test("shows a retry when the operator directory cannot be loaded", async ({ page, signIn }) => {
  await signIn();
  let attempts = 0;
  await page.route("**/api/v1/operators", async (route) => {
    if (route.request().method() === "GET" && attempts++ === 0) {
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: '{"error":"error"}',
      });
      return;
    }
    await route.continue();
  });
  await page.goto("/settings/people");
  await expect(page.locator(".settings-detail-body").getByRole("alert")).toContainText(
    "This section could not be loaded.",
  );
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByRole("region", { name: "Operators" })).toBeVisible();
  expect(attempts).toBe(2);
});

test("requires a deliberate project choice for an invalid settings link", async ({
  page,
  desk,
  signIn,
}) => {
  await signIn();
  await page.goto(`/settings/projects/${randomUUID()}/general`);
  await expect(page.getByRole("heading", { level: 2, name: "General" })).toBeVisible();
  const projectRequired = page.locator(".settings-project-required");
  await expect(projectRequired.getByRole("alert")).toHaveText(
    "This link names a project that is unavailable to your account. Choose an available project to continue.",
  );
  await expect(projectRequired).toBeVisible();
  await projectRequired.getByLabel("Project").selectOption(desk.projects.alpha.id);
  await expect(page).toHaveURL(new RegExp(`/settings/projects/${desk.projects.alpha.id}/general$`));
  await expect(page.locator(".settings-project-required")).toHaveCount(0);
  await expect(
    page.locator(".settings-detail-head").getByText(desk.projects.alpha.name, { exact: true }),
  ).toBeVisible();
});

test("does not fall back when a readable project lacks the requested settings topic", async ({
  page,
  desk,
  signIn,
}) => {
  await signIn();
  await page.goto(`/settings/projects/${desk.projects.beta.id}/general`);
  await expect(page.getByRole("heading", { level: 2, name: "General" })).toBeVisible();
  const projectRequired = page.locator(".settings-project-required");
  await expect(projectRequired.getByRole("alert")).toHaveText(
    "This link names a project that is unavailable to your account. Choose an available project to continue.",
  );
  await expect(page.getByLabel("Project badge")).toHaveCount(0);
  await projectRequired.getByLabel("Project").selectOption(desk.projects.alpha.id);
  await expect(page).toHaveURL(new RegExp(`/settings/projects/${desk.projects.alpha.id}/general$`));
  await expect(page.getByLabel("Project badge")).toBeVisible();
});

test("keeps mail design drafts and previews scoped to the selected project and version", async ({
  page,
  desk,
  signIn,
}) => {
  await signIn();
  await page.goto("/");
  await openSettings(page, "Mail design", desk.projects.alpha.name);
  const section = page.getByRole("region", { name: "Mail design" });
  const project = page
    .getByRole("complementary", { name: "Topics" })
    .getByRole("combobox", { name: "Project" });
  const form = section.locator("form");
  const frame = section.frameLocator("iframe");
  const alphaHeader = `Unique Alpha header ${desk.run}`;
  const gammaHeader = `Unique Gamma header ${desk.run}`;

  await project.selectOption(desk.projects.alpha.id);
  await form.getByLabel("Header text (English)", { exact: true }).fill(alphaHeader);
  await form.getByRole("button", { name: "Preview draft" }).click();
  await expect(frame.getByText(alphaHeader)).toBeVisible();

  await project.selectOption(desk.projects.gamma.id);
  const gammaField = form.getByLabel("Header text (English)", { exact: true });
  await expect(gammaField).not.toHaveValue(alphaHeader);
  await gammaField.fill(gammaHeader);
  await form.getByRole("button", { name: "Preview draft" }).click();
  await expect(frame.getByText(gammaHeader)).toBeVisible();

  await section.getByRole("button", { name: "Show: Built-in design" }).click();
  await expect(section.getByRole("heading", { name: /Preview: Built-in design/ })).toBeVisible();
  await expect(frame.getByText(gammaHeader)).toHaveCount(0);

  await project.selectOption(desk.projects.alpha.id);
  await expect(form.getByLabel("Header text (English)", { exact: true })).toHaveValue(alphaHeader);
  await form.getByRole("button", { name: "Preview draft" }).click();
  await expect(frame.getByText(alphaHeader)).toBeVisible();
  await expect(frame.getByText(gammaHeader)).toHaveCount(0);

  const promptTypes: string[] = [];
  page.on("dialog", async (dialog) => {
    promptTypes.push(dialog.type());
    await dialog.dismiss();
  });
  await page
    .getByRole("complementary", { name: "Topics" })
    .getByRole("link", { name: "General", exact: true })
    .click();
  expect(promptTypes).toEqual(["confirm"]);
  await expect(page).toHaveURL(new RegExp(`/settings/projects/${desk.projects.alpha.id}/design$`));
  await expect(section).toBeVisible();
  await expect(form.getByLabel("Header text (English)", { exact: true })).toHaveValue(alphaHeader);
});

test("saving one project text keeps another prepared text draft", async ({
  page,
  desk,
  signIn,
}) => {
  await signIn();
  await page.goto("/");
  await openSettings(page, "Texts", desk.projects.alpha.name);
  const section = page.getByRole("region", { name: "Texts" });
  const acknowledgement = section.getByRole("group", {
    name: "The mail that acknowledges a new ticket to the customer",
  });
  const portalLine = section.getByRole("group", {
    name: "The line in a mail that leads to the ticket page; the link follows it",
  });
  const acknowledgementText = `Acknowledgement ${desk.run} #{number}`;
  const portalText = `Portal line ${desk.run}`;
  await acknowledgement.locator("summary").click();
  await portalLine.locator("summary").click();
  await acknowledgement
    .getByLabel("The mail that acknowledges a new ticket to the customer (English)")
    .fill(acknowledgementText);
  await portalLine
    .getByLabel("The line in a mail that leads to the ticket page; the link follows it (English)")
    .fill(portalText);
  await acknowledgement.getByRole("button", { name: "Save English text" }).click();
  await expect(section.getByText("Saved.")).toBeVisible();
  await expect(
    portalLine.getByLabel(
      "The line in a mail that leads to the ticket page; the link follows it (English)",
    ),
  ).toHaveValue(portalText);
  await expect(portalLine.getByRole("button", { name: "Save English text" })).toBeEnabled();
  let confirmations = 0;
  const promptTypes: string[] = [];
  const addressBeforeLeave = page.url();
  page.on("dialog", async (dialog) => {
    confirmations += 1;
    promptTypes.push(dialog.type());
    await dialog.dismiss();
  });
  await page
    .getByRole("complementary", { name: "Topics" })
    .getByRole("link", { name: "General", exact: true })
    .click();
  expect(promptTypes).toEqual(["confirm"]);
  await expect(page).toHaveURL(addressBeforeLeave);
  await expect(page.getByRole("heading", { level: 2, name: "Texts", exact: true })).toBeVisible();
  expect(confirmations).toBe(1);
  await expect(
    portalLine.getByLabel(
      "The line in a mail that leads to the ticket page; the link follows it (English)",
    ),
  ).toHaveValue(portalText);
});

test.describe("people on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 } });
  test("moves focus between the topic and list and keeps the table inside the detail", async ({
    page,
    signIn,
  }) => {
    await signIn();
    await page.goto("/settings");
    const list = page.getByRole("complementary", { name: "Topics" });
    const people = list.getByRole("link", { name: "People" });
    await people.click();
    const heading = page.getByRole("heading", { level: 2, name: "People" });
    await expect(heading).toBeFocused();
    await expect(page.getByRole("region", { name: "Operators" })).toBeVisible();
    const dimensions = await page
      .locator(".settings-detail-body[data-topic='people']")
      .evaluate((detail) => ({
        width: detail.clientWidth,
        scrollWidth: detail.scrollWidth,
        viewport: window.innerWidth,
        documentWidth: document.documentElement.scrollWidth,
      }));
    expect(dimensions.width).toBeLessThanOrEqual(dimensions.viewport);
    expect(dimensions.scrollWidth).toBeLessThanOrEqual(dimensions.width);
    expect(dimensions.documentWidth).toBeLessThanOrEqual(dimensions.viewport);
    await page.locator(".settings-back").click();
    await expect(people).toBeFocused();
  });
});

test("an operator added in settings signs in through SSO with the granted access", async ({
  page,
  desk,
  signIn,
  browser,
}) => {
  test.skip(remote, "Signing in through SSO needs the identity provider of the development stack.");
  const email = `${desk.prefix}-invited@oidc.aidesk.test`;
  const password = randomBytes(16).toString("hex");
  await signIn();
  await page.goto("/");
  await openSettings(page, "People");
  const form = page
    .locator("form")
    .filter({ has: page.getByRole("heading", { name: "Add operator" }) });
  await form.getByLabel("Name").fill(`Invited ${desk.run}`);
  await form.getByLabel("Email address").fill(email);
  await form.getByRole("button", { name: "Add operator" }).click();
  const role = page.getByLabel(`Role: Invited ${desk.run}, ${desk.projects.alpha.name}`);
  await expect(role).toHaveValue("none");
  await expect(
    page.getByLabel(`Role: Invited ${desk.run}, ${desk.projects.beta.name}`),
  ).toHaveCount(0);
  await role.selectOption("read");
  await expect(role).toHaveValue("read");
  await createIdpUser(email, password);
  try {
    const context = await browser.newContext();
    const operator = await context.newPage();
    await operator.goto("/login");
    await operator.getByLabel("Email address").fill(email);
    await operator.getByRole("button", { name: "Continue with SSO" }).click();
    await operator.waitForURL(/^http:\/\/localhost:8080\//);
    await operator.locator("#username").fill(email);
    await operator.locator("#password").fill(password);
    await operator.locator("#kc-login").click();
    await expect(operator).toHaveURL("http://localhost:3000/");
    const projects = z
      .array(z.object({ id: z.string() }))
      .parse(await (await operator.request.get("/api/v1/projects")).json());
    expect(projects.map((project) => project.id)).toEqual([desk.projects.alpha.id]);
    // A person who manages nothing has no settings of the workspace, but their account: it is behind their name, and an
    // address of the settings of the workspace shows it as well.
    const menu = operator.getByRole("navigation");
    await expect(menu.getByRole("button", { name: "Inbox" })).toBeVisible();
    await expect(menu.getByRole("button", { name: "Settings", exact: true })).toHaveCount(0);
    await operator.getByRole("button", { name: `Account of Invited ${desk.run}` }).click();
    await expect(operator.getByRole("heading", { level: 2, name: "Profile" })).toBeVisible();
    await operator.goto("/settings/people");
    await expect(operator.getByRole("heading", { level: 2, name: "Profile" })).toBeVisible();
    await expect(operator).toHaveURL(/\/account$/);
    await context.close();
  } finally {
    await deleteIdpUser(email);
  }
});
test("disables an operator and shows the state", async ({ page, desk, signIn }) => {
  test.skip(
    remote,
    "The operator of this test is made by the SSO test, which a deployment does not run.",
  );
  await signIn();
  await page.goto("/");
  await openSettings(page, "People");
  const row = page.getByRole("row").filter({ hasText: `Invited ${desk.run}` });
  await row.getByRole("button", { name: `Disable: Invited ${desk.run}` }).click();
  await expect(row.getByText("Disabled")).toBeVisible();
  await row.getByRole("button", { name: `Enable: Invited ${desk.run}` }).click();
  await expect(row.getByText("Active")).toBeVisible();
});
test("issues a token that may read files only when that access is chosen", async ({
  page,
  desk,
  signIn,
}) => {
  await signIn();
  await page.goto("/");
  await openSettings(page, "Agents and tokens", desk.projects.alpha.name);
  await page.getByLabel("Token name").fill("Files token");
  await page.getByLabel("Access").selectOption("readFiles");
  await page.getByRole("button", { name: "Issue token" }).click();
  await expect(page.getByRole("status").filter({ hasText: "It is not shown again" })).toBeVisible();
  const item = page.getByRole("listitem").filter({ hasText: "Files token" });
  await expect(item.getByText("Read, with attachments and mail sources")).toBeVisible();
  const listed = z
    .array(z.object({ name: z.string(), actions: z.array(z.string()) }))
    .parse(
      await (await page.request.get(`/api/v1/projects/${desk.projects.alpha.id}/agents`)).json(),
    );
  expect(listed.find((entry) => entry.name === "Files token")?.actions.sort()).toEqual([
    "project.read",
    "ticket.read",
    "ticket.read_files",
  ]);
  // The other accesses never include it.
  const options = await page.getByLabel("Access").locator("option").allTextContents();
  expect(options).toEqual([
    "Read",
    "Read, with attachments and mail sources",
    "Read and notes",
    "Respond",
    "Start email conversations and reply",
  ]);
  await item.getByRole("button", { name: "Revoke: Files token" }).click();
  await expect(item.getByText("Revoked")).toBeVisible();
});
test("issues a token once and revokes it", async ({ page, desk, signIn }) => {
  await signIn();
  await page.goto("/");
  await openSettings(page, "Agents and tokens", desk.projects.alpha.name);
  await page.getByLabel("Token name").fill("Settings token");
  await page.getByLabel("Access").selectOption("notes");
  await page.getByRole("button", { name: "Issue token" }).click();
  const shown = page.getByRole("status").filter({ hasText: "It is not shown again" });
  await expect(shown).toBeVisible();
  const token = (await shown.locator("code").textContent()) ?? "";
  expect(token).toMatch(/^aidesk_/);
  const bearer = { authorization: `Bearer ${token}` };
  expect((await page.request.get("/api/v1/projects", { headers: bearer })).status()).toBe(200);
  const item = page.getByRole("listitem").filter({ hasText: "Settings token" });
  await expect(item.getByText("Read and notes")).toBeVisible();
  await item.getByRole("button", { name: "Revoke: Settings token" }).click();
  await expect(item.getByText("Revoked")).toBeVisible();
  expect((await page.request.get("/api/v1/projects", { headers: bearer })).status()).toBe(401);
});
test("creates a managed agent without a token and revokes it", async ({ page, desk, signIn }) => {
  await signIn();
  await page.goto("/");
  await openSettings(page, "Agents and tokens", desk.projects.alpha.name);
  await page.getByLabel("Token name").fill("Settings managed agent");
  await page.getByLabel("Access").selectOption("respond");
  await page.getByLabel("Run by PostAIngang (managed agent, no token)").check();
  // A managed agent has no end date.
  await expect(page.getByLabel("Valid for")).toHaveCount(0);
  await page.getByRole("button", { name: "Create managed agent" }).click();
  await expect(page.getByText("The managed agent was created.")).toBeVisible();
  await expect(page.getByText("It is not shown again")).toHaveCount(0);
  const item = page.getByRole("listitem").filter({ hasText: "Settings managed agent" });
  await expect(item.getByText("Managed agent", { exact: true })).toBeVisible();
  // The API lists it as managed, with the access that was chosen.
  const list = z
    .array(z.object({ name: z.string(), managed: z.boolean(), actions: z.array(z.string()) }))
    .parse(
      await (await page.request.get(`/api/v1/projects/${desk.projects.alpha.id}/agents`)).json(),
    );
  const created = list.find((agent) => agent.name === "Settings managed agent");
  expect(created?.managed).toBe(true);
  expect(created?.actions).toContain("ticket.reply");
  await item.getByRole("button", { name: "Revoke: Settings managed agent" }).click();
  await expect(item.getByText("Revoked")).toBeVisible();
});
