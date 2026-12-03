import { randomUUID } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import type { Locator, Page } from "@playwright/test";
import { z } from "zod";
import { expect, test } from "./fixtures";

interface JunkEntry {
  kind: "mail" | "ticket";
  id: string;
  projectId: string;
  subject: string;
  from: string;
  at: string;
  reason: string;
  canRestore: boolean;
  canErase?: boolean;
  mailbox: string | null;
}

async function swipeLeft(page: Page, target: Locator, browserName: string) {
  const box = await target.boundingBox();
  expect(box).not.toBeNull();
  const x = (box?.x ?? 0) + (box?.width ?? 0) - 36;
  const y = (box?.y ?? 0) + (box?.height ?? 0) / 2;
  if (browserName === "chromium") {
    const session = await page.context().newCDPSession(page);
    await session.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
    await session.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x, y }],
    });
    await session.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ x: x - 112, y }],
    });
    await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await session.detach();
    return;
  }
  // Firefox and WebKit do not expose CDP touch injection. Dispatch matching touch pointers to the row handler.
  await target.dispatchEvent("pointerdown", {
    pointerType: "touch",
    pointerId: 1,
    clientX: x,
    clientY: y,
    isPrimary: true,
    button: 0,
    buttons: 1,
  });
  await target.dispatchEvent("pointerup", {
    pointerType: "touch",
    pointerId: 1,
    clientX: x - 112,
    clientY: y,
    isPrimary: true,
    button: 0,
    buttons: 0,
  });
}

test.describe("junk actions on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("restores mail, gates old-server erasure, and confirms mail and ticket erasure", async ({
    page,
    desk,
    signIn,
    browserName,
  }) => {
    const rawMailId = randomUUID();
    const legacyMailId = randomUUID();
    const ticketId = randomUUID();
    const concurrentId = randomUUID();
    const at = new Date().toISOString();
    const base = {
      projectId: desk.projects.alpha.id,
      from: "spam@example.test",
      at,
      reason: "spam_flag",
      canRestore: true,
      mailbox: null,
    };
    let rows: JunkEntry[] = [
      {
        ...base,
        kind: "mail",
        id: rawMailId,
        subject: "Confirmed raw spam",
        canErase: true,
      },
      // Older servers omit canErase; the web UI must keep permanent deletion hidden.
      { ...base, kind: "mail", id: legacyMailId, subject: "Legacy spam" },
      {
        ...base,
        kind: "mail",
        id: concurrentId,
        subject: "Restored elsewhere",
        canErase: true,
      },
      {
        ...base,
        kind: "ticket",
        id: ticketId,
        subject: "Ticket moved to spam",
        canErase: true,
      },
    ];
    let rawEraseCalls = 0;
    let concurrentEraseCalls = 0;
    let mailRestoreCalls = 0;
    let ticketRequiresJunk = false;

    await signIn();
    await page.route("**/api/v1/junk", async (route) => {
      if (route.request().method() === "GET") await route.fulfill({ json: rows });
      else await route.continue();
    });
    await page.route(`**/api/v1/junk/${rawMailId}`, (route) =>
      route.fulfill({
        json: {
          subject: "Confirmed raw spam",
          from: "spam@example.test",
          receivedAt: at,
          reason: "spam_flag",
          attachments: 0,
          html: "<p>Raw spam body.</p>",
        },
      }),
    );
    await page.route(`**/api/v1/junk/${legacyMailId}`, (route) =>
      route.fulfill({
        json: {
          subject: "Legacy spam",
          from: "spam@example.test",
          receivedAt: at,
          reason: "spam_flag",
          attachments: 0,
          html: "<p>Legacy body.</p>",
        },
      }),
    );
    await page.route(`**/api/v1/junk/${rawMailId}/erase`, async (route) => {
      rawEraseCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      rows = rows.filter((entry) => entry.id !== rawMailId);
      await route.fulfill({
        json: { erased: true, objects: { removed: 2, shared: 1, failed: 0 } },
      });
    });
    await page.route(`**/api/v1/junk/${legacyMailId}/restore`, async (route) => {
      mailRestoreCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, 300));
      rows = rows.filter((entry) => entry.id !== legacyMailId);
      await route.fulfill({ json: { restored: true } });
    });
    await page.route(`**/api/v1/junk/${concurrentId}/erase`, async (route) => {
      concurrentEraseCalls += 1;
      rows = rows.filter((entry) => entry.id !== concurrentId);
      await route.fulfill({ status: 409, json: { error: "conflict" } });
    });
    await page.route(`**/api/v1/tickets/${ticketId}`, (route) =>
      route.fulfill({
        json: {
          ticket: { subject: "Ticket moved to spam", requesterEmail: "customer@example.test" },
          messages: [{ id: randomUUID(), authorName: "Customer", html: "<p>Ticket body.</p>" }],
        },
      }),
    );
    await page.route(`**/api/v1/tickets/${ticketId}/erasure`, (route) =>
      route.fulfill({
        json: {
          counts: {
            tickets: 1,
            messages: 1,
            attachments: 0,
            originals: 0,
            translations: 0,
            issueLinks: 0,
            portalRecords: 0,
            runs: 0,
            jobs: 0,
            ingress: 0,
          },
          outOfReach: { webhookEvents: 0, issuesCreated: 0, exports: 0 },
          tickets: [{ id: ticketId, number: 12, subject: "Ticket moved to spam" }],
        },
      }),
    );
    await page.route(`**/api/v1/tickets/${ticketId}/erase`, async (route) => {
      const body: unknown = route.request().postDataJSON();
      ticketRequiresJunk = z.object({ requireJunk: z.literal(true) }).safeParse(body).success;
      rows = rows.filter((entry) => entry.id !== ticketId);
      await route.fulfill({
        json: {
          counts: {
            tickets: 1,
            messages: 1,
            attachments: 0,
            originals: 0,
            translations: 0,
            issueLinks: 0,
            portalRecords: 0,
            runs: 0,
            jobs: 0,
            ingress: 0,
          },
          objects: { removed: 0, shared: 0, failed: 0 },
          outOfReach: { webhookEvents: 0, issuesCreated: 0, exports: 0 },
        },
      });
    });

    await page.goto("/");
    const navigation = page.getByRole("navigation");
    const more = navigation.getByRole("button", { name: "More" });
    if (await more.isVisible()) await more.click();
    await page.getByRole("button", { name: "Junk", exact: true }).click();
    const junk = page.getByRole("region", { name: "Junk" });

    await junk.getByRole("button", { name: /Confirmed raw spam/ }).click();
    const preview = junk.getByRole("article", { name: "Junk preview" });
    await expect(preview.getByText("Raw spam body.")).toBeVisible();
    const previewErase = preview.getByRole("button", { name: "Erase this mail…" });
    const previewButtonBox = await previewErase.boundingBox();
    expect(previewButtonBox?.height ?? 0).toBeGreaterThanOrEqual(44);
    await swipeLeft(page, junk.getByRole("button", { name: /Confirmed raw spam/ }), browserName);
    const rawErase = junk.getByRole("button", {
      name: "Erase quarantined mail: Confirmed raw spam",
    });
    const rawButtonBox = await rawErase.boundingBox();
    expect(rawButtonBox?.height ?? 0).toBeGreaterThanOrEqual(44);
    expect(
      (await new AxeBuilder({ page }).analyze()).violations.map((item) => item.id),
    ).not.toContain("target-size");
    await rawErase.click();
    const rawDialog = page.getByRole("alertdialog", { name: "Erase quarantined mail" });
    await expect(rawDialog.getByText("Confirmed raw spam", { exact: false })).toBeVisible();
    const rawConfirm = rawDialog.getByRole("button", { name: "Erase for good" });
    // Two immediate activations of the real confirmation handler must issue only one request.
    // The delay in the mocked response keeps the first request pending during both activations.
    await rawConfirm.evaluate((button: HTMLButtonElement) => {
      button.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      button.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });
    await expect(rawDialog).toBeHidden();
    expect(rawEraseCalls).toBe(1);
    await expect(junk.getByText(/Storage objects removed: 2/)).toBeVisible();
    await expect(junk.getByRole("button", { name: /Confirmed raw spam/ })).toHaveCount(0);

    await junk.getByRole("button", { name: /Legacy spam/ }).click();
    await expect(preview.getByText("Legacy body.")).toBeVisible();
    await expect(preview.getByRole("button", { name: "Erase this mail…" })).toHaveCount(0);
    await swipeLeft(page, junk.getByRole("button", { name: /Legacy spam/ }), browserName);
    const restoreFromList = junk
      .getByRole("group", { name: "Junk item actions" })
      .getByRole("button", { name: "Not junk" });
    await expect(
      junk.getByRole("button", { name: "Erase quarantined mail: Legacy spam" }),
    ).toHaveCount(0);
    const restoreBox = await restoreFromList.boundingBox();
    expect(restoreBox?.height ?? 0).toBeGreaterThanOrEqual(44);
    await restoreFromList.evaluate((button: HTMLButtonElement) => {
      button.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      button.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });
    await expect(junk.getByRole("button", { name: /Legacy spam/ })).toHaveCount(0);
    expect(mailRestoreCalls).toBe(1);

    await junk.getByRole("button", { name: /Ticket moved to spam/ }).click();
    await expect(preview.getByText("Ticket body.")).toBeVisible();
    const ticketErase = preview.getByRole("button", { name: "Erase this ticket…" });
    const ticketButtonBox = await ticketErase.boundingBox();
    expect(ticketButtonBox?.height ?? 0).toBeGreaterThanOrEqual(44);
    await ticketErase.click();
    const ticketDialog = page.getByRole("alertdialog", { name: "Erase this ticket" });
    await expect(ticketDialog.getByText("1 ticket", { exact: true })).toBeVisible();
    await ticketDialog.getByRole("button", { name: "Erase for good" }).click();
    await expect(ticketDialog).toBeHidden();
    expect(ticketRequiresJunk).toBe(true);
    await expect(junk.getByRole("button", { name: /Ticket moved to spam/ })).toHaveCount(0);

    await swipeLeft(page, junk.getByRole("button", { name: /Restored elsewhere/ }), browserName);
    await junk.getByRole("button", { name: "Erase quarantined mail: Restored elsewhere" }).click();
    const staleDialog = page.getByRole("alertdialog", { name: "Erase quarantined mail" });
    await staleDialog.getByRole("button", { name: "Erase for good" }).click();
    await expect(staleDialog).toBeHidden();
    await expect(junk.getByRole("alert")).toContainText(
      "This mail is no longer in the quarantine.",
    );
    await expect(junk.getByRole("button", { name: /Restored elsewhere/ })).toHaveCount(0);
    expect(concurrentEraseCalls).toBe(1);
  });
});
