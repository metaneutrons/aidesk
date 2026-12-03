import { randomUUID } from "node:crypto";
import { expect, test } from "./fixtures";

test("distinguishes an unavailable passkey list from an empty one and a rejected removal", async ({
  page,
  signIn,
}) => {
  await signIn();
  let available = false;
  await page.route("**/api/auth/passkey/list-user-passkeys", (route) =>
    available
      ? route.fulfill({ json: [{ id: "sample-key", name: "Office key" }] })
      : route.fulfill({ status: 503 }),
  );
  await page.route("**/api/auth/passkey/delete-passkey", (route) => route.fulfill({ status: 503 }));
  await page.goto("/?settings=security");
  const section = page.getByRole("region", { name: "Passkeys", exact: true });
  await expect(section.getByRole("alert")).toBeVisible();
  await expect(section.getByText("No passkey yet.")).toHaveCount(0);
  available = true;
  await section.getByRole("button", { name: "Try again" }).click();
  await section.getByRole("button", { name: "Remove: Office key" }).click();
  await expect(section.getByText(/removal could not be confirmed/i)).toBeVisible();
  await expect(section.getByRole("button", { name: "Remove: Office key" })).toBeVisible();
});

test("reviews and revokes push on another installation from the account", async ({
  page,
  signIn,
}) => {
  await signIn();
  const id = randomUUID(),
    now = new Date().toISOString();
  let revokedAt: string | null = null;
  await page.route("**/api/v1/me/push-devices", (route) =>
    route.fulfill({
      json: [
        {
          id,
          platform: "webpush",
          label: "Office browser",
          createdAt: now,
          updatedAt: now,
          lastDeliveredAt: null,
          revokedAt,
        },
      ],
    }),
  );
  await page.route("**/api/v1/me/push-devices/" + id, async (route) => {
    expect(route.request().method()).toBe("DELETE");
    revokedAt = now;
    await route.fulfill({ json: { revoked: true } });
  });
  await page.goto("/?settings=notifications");
  const section = page.getByRole("region", { name: "Push installations", exact: true });
  await section.getByRole("button", { name: "Revoke notifications" }).click();
  await expect(section.getByText("Revoke push notifications for Office browser?")).toBeVisible();
  await section.getByRole("button", { name: "Revoke notifications" }).click();
  await expect(section.getByText("Revoked", { exact: true })).toBeVisible();
});

test("keeps the confirmed channel when an earlier change to the same event fails", async ({
  page,
  signIn,
}) => {
  await signIn();
  let release!: () => void;
  const wait = new Promise<void>((done) => {
    release = done;
  });
  let started!: () => void;
  const first = new Promise<void>((done) => {
    started = done;
  });
  const reply = (mail: boolean) => ({ preferences: [{ kind: "overdue", desk: true, mail }] });
  await page.route("**/api/v1/me/notification-preferences", async (route) => {
    if (route.request().method() === "GET") return route.fulfill({ json: reply(true) });
    const body: unknown = route.request().postDataJSON();
    if (JSON.stringify(body).includes('"desk"')) {
      expect(body).toEqual({ preferences: [{ kind: "overdue", desk: false }] });
      started();
      await wait;
      return route.fulfill({ status: 503 });
    }
    expect(body).toEqual({ preferences: [{ kind: "overdue", mail: false }] });
    await route.fulfill({ json: reply(false) });
  });
  await page.goto("/?settings=notifications");
  const section = page.locator("section.notification-preferences");
  const desk = section.getByRole("checkbox").nth(0);
  const mail = section.getByRole("checkbox").nth(1);
  try {
    await desk.uncheck();
    await first;
    await mail.uncheck();
    await expect(mail).toBeEnabled();
  } finally {
    release();
  }
  await expect(desk).toBeChecked();
  await expect(mail).not.toBeChecked();
  await expect(section.getByRole("status")).toContainText(/could not/i);
});
