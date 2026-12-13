import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "./fixtures";
// Settings keep the native folder drawer and the topic navigation distinct at phone widths.
test.use({ viewport: { width: 390, height: 844 } });
const scan = (page: import("@playwright/test").Page) =>
  new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
    .exclude("[data-base-ui-focus-guard]")
    .exclude(".design-frame")
    .analyze();
test("shows the list of topics, then a topic, and goes back through the settings list", async ({
  page,
  signIn,
}) => {
  await signIn();
  await page.goto("/");
  const toggle = page.getByRole("button", { name: "Show folders" });
  const folders = page.getByRole("dialog", { name: "Folders" });
  // The header of the view is inside the window (the column of the desk must not push it out at the top).
  const header = await page.getByRole("heading", { level: 1 }).boundingBox();
  expect(header?.y ?? -1).toBeGreaterThanOrEqual(0);
  // Everything in the header lies inside it, in the overview and in the inbox: the tools wrap into a row of their own
  // and are not cut off.
  const inside = async () => {
    const topbar = await page.locator(".topbar").boundingBox();
    for (const control of await page.locator(".topbar").locator("button, select").all()) {
      const box = await control.boundingBox();
      expect((box?.y ?? 0) + (box?.height ?? 0)).toBeLessThanOrEqual(
        (topbar?.y ?? 0) + (topbar?.height ?? 0) + 1,
      );
    }
  };
  await inside();
  await toggle.click();
  await folders.getByRole("button", { name: "Inbox" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Inbox" })).toBeVisible();
  await inside();
  await toggle.click();
  await folders.getByRole("button", { name: "Settings" }).click();
  const list = page.getByRole("complementary", { name: "Topics" });
  await expect(list).toBeVisible();
  await expect(page.locator(".settings-detail")).toBeHidden();
  // Nothing is marked as open in a list that is shown alone.
  await expect(list.locator('a[aria-current="page"]')).toHaveCSS(
    "background-color",
    "rgba(0, 0, 0, 0)",
  );
  expect((await scan(page)).violations.map((violation) => violation.id)).toEqual([]);
  // The account is not in this list: it is behind the name of the person.
  await expect(list.getByRole("link", { name: "Profile", exact: true })).toHaveCount(0);
  await list.getByRole("link", { name: "People", exact: true }).click();
  await expect(page.getByRole("heading", { level: 2, name: "People" })).toBeVisible();
  await expect(list).toBeHidden();
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(1);
  expect((await scan(page)).violations.map((violation) => violation.id)).toEqual([]);
  await page.locator(".settings-back").click();
  await expect(list).toBeVisible();
});
test("the left drawer keeps folder order, closes, and restores keyboard focus", async ({
  page,
  signIn,
}) => {
  await signIn();
  await page.goto("/");
  const toggle = page.getByRole("button", { name: "Show folders" });
  const drawer = page.getByRole("dialog", { name: "Folders" });
  await expect(drawer).toBeHidden();
  await toggle.click();
  await expect(drawer.getByRole("navigation").getByRole("button")).toHaveText([
    "Inbox",
    "Reminders",
    "Drafts",
    "Resolved",
    "Spam",
    "Trash",
    "Overview",
    "Settings",
  ]);
  const box = await drawer.boundingBox();
  expect(box?.x).toBe(0);
  expect(box?.width).toBeLessThan(390);
  await expect(drawer.getByRole("button", { name: /^Account of / })).toBeVisible();
  await expect(drawer.getByRole("combobox", { name: "Language" })).toHaveCount(0);
  await expect(drawer.getByRole("button", { name: "Sign out" })).toBeVisible();
  expect((await scan(page)).violations.map((violation) => violation.id)).toEqual([]);
  await page.keyboard.press("Escape");
  await expect(drawer).toBeHidden();
  await expect(toggle).toBeFocused();
  await toggle.click();
  await drawer.getByRole("button", { name: "Spam" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Spam" })).toBeVisible();
  await expect(drawer).toBeHidden();
  await toggle.click();
  await expect(drawer.getByRole("button", { name: "Spam" })).toHaveAttribute(
    "aria-current",
    "page",
  );
});
test.describe("in German", () => {
  test.use({ locale: "de-DE" });
  test("fits the full German folder labels", async ({ page, signIn }) => {
    await signIn();
    await page.goto("/");
    await page.getByRole("button", { name: "Ordner anzeigen" }).click();
    const drawer = page.getByRole("dialog", { name: "Ordner" });
    const rows = drawer.getByRole("navigation").getByRole("button");
    await expect(rows).toHaveText([
      "Posteingang",
      "Wiedervorlagen",
      "Entwürfe",
      "Erledigt",
      "Spam",
      "Papierkorb",
      "Übersicht",
      "Einstellungen",
    ]);
    for (const row of await rows.all()) {
      expect(await row.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(
        true,
      );
    }
    await drawer.getByRole("button", { name: "Übersicht" }).click();
    await expect(page.getByRole("heading", { name: "Übersicht", level: 1 })).toBeVisible();
  });
});

test("keeps the project picker on screen and restores focus on Escape", async ({
  page,
  signIn,
  desk,
}) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await signIn();
  await page.goto(`/tickets/${desk.projects.alpha.tickets[0]}`);
  await expect(page.locator(".conversation-header h2")).toBeVisible();
  await page.getByRole("button", { name: "Back", exact: true }).click();
  const picker = page.locator(".filter-trigger");
  await picker.click();
  const popup = page.getByRole("dialog", { name: "All projects" });
  await expect(popup).toBeVisible();
  const bounds = await popup.boundingBox();
  expect(bounds?.x).toBeGreaterThanOrEqual(0);
  expect((bounds?.x ?? 0) + (bounds?.width ?? 0)).toBeLessThanOrEqual(320);
  await page.keyboard.press("Escape");
  await expect(popup).toBeHidden();
  await expect(picker).toBeFocused();
});
