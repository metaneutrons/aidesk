import { z } from "zod";
import { createHash, randomBytes } from "node:crypto";
import { expect, test } from "./fixtures";

test("requires explicit browser approval before device redemption", async ({
  page,
  request,
  signIn,
  desk,
}) => {
  const state = randomBytes(32).toString("base64url");
  const codeVerifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(codeVerifier).digest("base64url");
  const deviceName = "Browser approval Mac";
  const path = "/app/connect?" + new URLSearchParams({ state, challenge, deviceName }).toString();
  await page.goto(path);
  await expect(page.getByRole("heading", { name: "Sign in to PostAIngang" })).toBeVisible();
  await signIn();
  await page.goto(path);
  await expect(page.getByText(desk.email, { exact: true })).toBeVisible();
  await expect(page.getByText(deviceName, { exact: true })).toBeVisible();
  const approval = page.waitForResponse((response) =>
    response.url().endsWith("/app/connect/approve"),
  );
  await page.getByRole("button", { name: "Connect device" }).click();
  const response = await approval;
  expect(response.ok()).toBe(true);
  const data = z
    .object({ code: z.string() })
    .strict()
    .parse(await response.json());
  expect(Object.keys(data)).toEqual(["code"]);
  const result = await request.post("/api/v1/pairings/redeem", {
    data: { code: data.code, deviceName, codeVerifier },
  });
  expect(result.status()).toBe(201);
});
