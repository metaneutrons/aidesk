import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "./fixtures";

interface MockConfig {
  mode: string;
  source: string;
  relayUrl: string | null;
  relayApp: string | null;
  secretConfigured: boolean;
  updatedAt: string | null;
  ready: boolean;
}
const config: MockConfig = {
  mode: "off",
  source: "default",
  relayUrl: null,
  relayApp: null,
  secretConfigured: false,
  updatedAt: null,
  ready: false,
};

test.describe("workspace push setup on mobile", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("saves an own relay without echoing its secret and keeps the choices touch-accessible", async ({
    page,
    signIn,
  }) => {
    await signIn();
    let current: MockConfig = { ...config };
    const savedRequests: Record<string, unknown>[] = [];
    await page.route("**/api/v1/operator-push/config", async (route) => {
      if (route.request().method() === "GET") {
        await route.fulfill({ status: 200, json: current });
        return;
      }
      const body = route.request().postDataJSON() as Record<string, unknown>;
      savedRequests.push(body);
      const now = new Date().toISOString();
      if (body.mode === "custom") {
        current = {
          mode: "custom",
          source: "stored",
          relayUrl: String(body.relayUrl),
          relayApp: String(body.relayApp),
          secretConfigured: true,
          updatedAt: now,
          ready: true,
        };
      } else if (body.mode === "hosted") {
        current = {
          mode: "hosted",
          source: "stored",
          relayUrl: "https://push.metaneutrons.cc",
          relayApp: "aidesk",
          secretConfigured: true,
          updatedAt: now,
          ready: true,
        };
      } else {
        current = {
          mode: String(body.mode),
          source: body.mode === "environment" ? "environment" : "stored",
          relayUrl: null,
          relayApp: null,
          secretConfigured: false,
          updatedAt: now,
          ready: body.mode === "hosted" || body.mode === "environment",
        };
      }
      await route.fulfill({ status: 200, json: current });
    });

    await page.goto("/?settings=workspace");
    const section = page.getByRole("region", { name: "Apple push delivery" });
    await expect(section).toBeVisible();
    await expect(section.getByRole("radio", { name: "Off" })).toBeChecked();
    await expect(section.getByText(/no support or service-level agreement/)).toBeVisible();
    await expect(section.getByText(/no ticket or message content/)).toBeVisible();

    await section.getByRole("radio", { name: /Free hosted service/ }).check();
    const hostedSave = section.getByRole("button", { name: "Save push settings" });
    await expect(hostedSave).toBeEnabled();
    await hostedSave.click();
    await expect(section.getByText("Push settings saved.")).toBeVisible();

    const custom = section.getByRole("radio", { name: "Use my own push relay" });
    await custom.check();
    await expect(section.getByLabel("HTTPS relay URL", { exact: true })).toHaveValue("");
    await section.getByLabel("HTTPS relay URL", { exact: true }).fill("https://relay.example.test");
    await section.getByLabel("App identifier", { exact: true }).fill("com.aidesk.private");
    const secret = section.getByRole("textbox", { name: /^Relay secret/ });
    await secret.fill("relay-secret-do-not-echo");

    const choiceTarget = section.locator(".workspace-push-choices label").nth(2);
    const field = section.getByLabel("HTTPS relay URL", { exact: true });
    const save = section.getByRole("button", { name: "Save push settings" });
    expect(
      await choiceTarget.evaluate((node) => node.getBoundingClientRect().height),
    ).toBeGreaterThanOrEqual(44);
    expect(
      await field.evaluate((node) => node.getBoundingClientRect().height),
    ).toBeGreaterThanOrEqual(44);
    expect(
      await save.evaluate((node) => node.getBoundingClientRect().height),
    ).toBeGreaterThanOrEqual(44);

    const axe = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
      .analyze();
    expect(axe.violations.map((violation) => violation.id)).toEqual([]);

    await save.click();
    await expect(section.getByText("Push settings saved.")).toBeVisible();
    expect(savedRequests).toHaveLength(2);
    expect(savedRequests[0]).toMatchObject({ mode: "hosted", expectedUpdatedAt: null });
    expect(savedRequests[1]).toMatchObject({
      mode: "custom",
      relayUrl: "https://relay.example.test",
      relayApp: "com.aidesk.private",
      relayKey: "relay-secret-do-not-echo",
      expectedUpdatedAt: expect.any(String),
    });
    await expect(secret).toHaveValue("");
    await expect(section.getByText("relay-secret-do-not-echo", { exact: true })).toHaveCount(0);
  });
});

test("registers the hosted relay again only after an owner clicks", async ({ page, signIn }) => {
  await signIn();
  const initial: MockConfig = {
    mode: "hosted",
    source: "stored",
    relayUrl: "https://push.metaneutrons.cc",
    relayApp: "aidesk",
    secretConfigured: true,
    updatedAt: "2026-12-03T11:00:00.000Z",
    ready: true,
  };
  let state = { ...initial };
  let registrations = 0;
  let submitted: Record<string, unknown> | null = null;
  await page.route("**/api/v1/operator-push/config", async (route) => {
    if (route.request().method() === "GET") {
      await route.fulfill({ status: 200, json: state });
      return;
    }
    registrations++;
    submitted = route.request().postDataJSON() as Record<string, unknown>;
    state = { ...state, updatedAt: new Date().toISOString() };
    await route.fulfill({ status: 200, json: state });
  });

  await page.goto("/?settings=workspace");
  const section = page.getByRole("region", { name: "Apple push delivery" });
  await expect(section.getByRole("radio", { name: /Free hosted service/ })).toBeChecked();
  const reregister = section.getByRole("button", { name: "Register hosted relay again" });
  await expect(reregister).toBeVisible();
  await expect(section.getByText(/expires after 90 days without activity/)).toBeVisible();
  expect(registrations).toBe(0);

  await reregister.click();
  await expect(section.getByText("Push settings saved.")).toBeVisible();
  expect(registrations).toBe(1);
  expect(submitted).toMatchObject({
    mode: "hosted",
    expectedUpdatedAt: initial.updatedAt,
  });
});

test("detects a concurrent change and reloads the current push settings", async ({
  page,
  signIn,
}) => {
  await signIn();
  const firstVersion = "2026-12-03T11:00:00.000Z";
  const secondVersion = "2026-12-03T11:01:00.000Z";
  let conflicted = false;
  let submitted: Record<string, unknown> | null = null;
  await page.route("**/api/v1/operator-push/config", async (route) => {
    if (route.request().method() === "GET") {
      await route.fulfill({
        status: 200,
        json: !conflicted
          ? { ...config, updatedAt: firstVersion }
          : {
              ...config,
              mode: "hosted",
              source: "stored",
              updatedAt: secondVersion,
              ready: true,
            },
      });
      return;
    }
    submitted = route.request().postDataJSON() as Record<string, unknown>;
    conflicted = true;
    await route.fulfill({ status: 409, json: { error: "conflict" } });
  });

  await page.goto("/?settings=workspace");
  const section = page.getByRole("region", { name: "Apple push delivery" });
  await expect(section.getByRole("radio", { name: "Off" })).toBeChecked();
  await section.getByRole("radio", { name: /Free hosted service/ }).check();
  const submit = section.getByRole("button", { name: "Save push settings" });
  await expect(submit).toBeEnabled();
  await submit.click();
  await expect(section.getByRole("alert")).toContainText("Another owner changed");
  expect(submitted).toMatchObject({ mode: "hosted", expectedUpdatedAt: firstVersion });
  await section.getByRole("button", { name: "Reload push settings" }).click();
  await expect(section.getByRole("radio", { name: /Free hosted service/ })).toBeChecked();
});

test("retries a failed configuration load and a failed save", async ({ page, signIn }) => {
  await signIn();
  let state: MockConfig = { ...config };
  let allowGet = false;
  let getAttempts = 0;
  let putAttempts = 0;
  await page.route("**/api/v1/operator-push/config", async (route) => {
    if (route.request().method() === "GET") {
      getAttempts++;
      if (!allowGet) {
        await route.fulfill({ status: 503, json: { error: "unavailable" } });
        return;
      }
      await route.fulfill({ status: 200, json: state });
      return;
    }
    putAttempts++;
    if (putAttempts === 1) {
      await route.fulfill({ status: 502, json: { error: "unavailable" } });
      return;
    }
    state = {
      ...state,
      mode: "hosted",
      source: "stored",
      updatedAt: new Date().toISOString(),
      ready: true,
    };
    await route.fulfill({ status: 200, json: state });
  });

  await page.goto("/?settings=workspace");
  const loadFailure = page.getByRole("region", { name: "Apple push delivery" });
  await expect(loadFailure.getByRole("alert")).toBeVisible();
  const failedGetAttempts = getAttempts;
  allowGet = true;
  await loadFailure.getByRole("button", { name: "Try again" }).click();
  const section = page.getByRole("region", { name: "Apple push delivery" });
  await expect(section.getByRole("radio", { name: /Free hosted service/ })).toBeVisible();
  expect(getAttempts).toBe(failedGetAttempts + 1);

  await section.getByRole("radio", { name: /Free hosted service/ }).check();
  const submit = section.getByRole("button", { name: "Save push settings" });
  await expect(submit).toBeEnabled();
  await submit.click();
  await expect(section.getByRole("alert")).toContainText("could not be saved");
  await section.getByRole("button", { name: "Try again" }).click();
  await expect(section.getByText("Push settings saved.")).toBeVisible();
  expect(putAttempts).toBe(2);
});
