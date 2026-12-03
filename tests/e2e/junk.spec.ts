import { randomUUID } from "node:crypto";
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

test.describe("junk actions on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("restores mail, gates old-server erasure, and confirms mail and ticket erasure", async ({
    page,
    desk,
    signIn,
  }) => {
    const rawMailId = randomUUID();
    const legacyMailId = randomUUID();
    const ticketId = randomUUID();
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
        kind: "ticket",
        id: ticketId,
        subject: "Ticket moved to spam",
        canErase: true,
      },
    ];
    let rawEraseCalls = 0;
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
      await new Promise((resolve) => setTimeout(resolve, 250));
      rows = rows.filter((entry) => entry.id !== rawMailId);
      await route.fulfill({
        json: { erased: true, objects: { removed: 2, shared: 1, failed: 0 } },
      });
    });
    await page.route(`**/api/v1/junk/${legacyMailId}/restore`, async (route) => {
      mailRestoreCalls += 1;
      rows = rows.filter((entry) => entry.id !== legacyMailId);
      await route.fulfill({ json: { restored: true } });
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
    await navigation.getByRole("button", { name: "Junk", exact: true }).click();
    const junk = page.getByRole("region", { name: "Junk" });

    await junk.getByRole("button", { name: /Confirmed raw spam/ }).click();
    const preview = junk.getByRole("article", { name: "Junk preview" });
    await expect(preview.getByText("Raw spam body.")).toBeVisible();
    const rawErase = preview.getByRole("button", { name: "Erase this mail…" });
    const rawButtonBox = await rawErase.boundingBox();
    expect(rawButtonBox?.height ?? 0).toBeGreaterThanOrEqual(44);
    await rawErase.click();
    const rawDialog = page.getByRole("alertdialog", { name: "Erase quarantined mail" });
    await expect(rawDialog.getByText("Confirmed raw spam", { exact: false })).toBeVisible();
    const rawConfirm = rawDialog.getByRole("button", { name: "Erase for good" });
    await rawConfirm.click();
    await expect(rawConfirm).toBeDisabled();
    // A second touch while the first request is pending must not issue another erasure.
    await rawConfirm.dispatchEvent("click");
    await expect(rawDialog).toBeHidden();
    expect(rawEraseCalls).toBe(1);
    await expect(junk.getByText(/Storage objects removed: 2/)).toBeVisible();
    await expect(junk.getByRole("button", { name: /Confirmed raw spam/ })).toHaveCount(0);

    await junk.getByRole("button", { name: /Legacy spam/ }).click();
    await expect(preview.getByText("Legacy body.")).toBeVisible();
    await expect(preview.getByRole("button", { name: "Erase this mail…" })).toHaveCount(0);
    await preview.getByRole("button", { name: "Not junk" }).click();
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
  });
});
