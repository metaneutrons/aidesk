import { locales } from "../src/domain/locale";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { Principal } from "../src/domain/permissions";
import type { Call } from "../src/server/ai-provider";
import { handle } from "../src/server/api/router";
import { seal } from "../src/server/crypto";
import { db, sqlClient } from "../src/server/db";
import {
  aiProfiles,
  audit,
  connections,
  emailDesignLogos,
  jobs,
  projects,
  user,
} from "../src/server/db/schema";
import { generateEmailDesign, splitEmailDesignPrompt } from "../src/server/email-design-assist";
import {
  createEmailDesign,
  listEmailDesigns,
  previewEmail,
  selectEmailDesign,
  sendTestMail,
} from "../src/server/email-design";
import {
  getEmailDesignLogo,
  renderEmailDesignLogoSvg,
  saveRenderedEmailDesignLogo,
} from "../src/server/email-design-logo";
import { env } from "../src/server/env";
import { renderProjectEmail } from "../src/server/render-project-email";

const projectId = randomUUID();
const providerId = randomUUID();
const manager: Principal = {
  id: randomUUID(),
  kind: "human",
  active: true,
  owner: false,
  grants: [{ projectId, actions: ["project.read", "project.manage"] }],
};
const reader: Principal = { ...manager, grants: [{ projectId, actions: ["project.read"] }] };
const logo =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16" fill="#3344aa"/></svg>';
const translated = (prefix: string) =>
  Object.fromEntries(locales.map((language) => [language, prefix ? prefix + " " + language : ""]));
const draft = {
  accent: "#3344aa",
  fontFamily: "sans",
  headerTexts: { ...translated("Support"), de: "Kundendienst", en: "Support" },
  signature: { ...translated("Team"), de: "Mit freundlichen Grüßen", en: "Kind regards" },
  footer: translated(""),
};

beforeAll(async () => {
  await db()
    .insert(projects)
    .values({ id: projectId, name: "Design", slug: `design-${projectId}` });
  await db()
    .insert(user)
    .values({
      id: manager.id,
      name: "Design manager",
      email: `${manager.id}@example.test`,
      emailVerified: true,
    });
  await db()
    .insert(connections)
    .values({
      id: providerId,
      projectId,
      name: "Design model",
      kind: "anthropic",
      direction: "ai",
      status: "ready",
      secretCiphertext: seal(JSON.stringify({ apiKey: "test-model-key" }), env().ENCRYPTION_KEY),
    });
});
afterAll(async () => {
  await db().delete(jobs).where(eq(jobs.projectId, projectId));
  await db().delete(audit).where(eq(audit.projectId, projectId));
  await db().delete(projects).where(eq(projects.id, projectId));
  await db().delete(user).where(eq(user.id, manager.id));
  await sqlClient().end();
});

it("extracts a single inline or fenced SVG and rejects stray XML", () => {
  expect(
    splitEmailDesignPrompt(
      `Clean\n\n\`\`\`xml\n<?xml version="1.0"?>\n${logo}\n\`\`\`\nUse formal German`,
    ),
  ).toMatchObject({ svg: logo, instruction: "Clean\n\nUse formal German" });
  for (const prompt of [
    logo + logo,
    "Style <svg",
    "<svg width='10'>",
    "<!DOCTYPE svg>" + logo,
    "`".repeat(3) + "svg\n" + logo,
  ]) {
    expect(() => splitEmailDesignPrompt(prompt)).toThrow();
  }
});

it("checks permissions and project profile before asking the provider", async () => {
  const generate = vi.fn();
  await expect(
    generateEmailDesign(reader, projectId, { prompt: "Clean" }, { generate }),
  ).rejects.toMatchObject({ code: "forbidden" });
  await expect(
    generateEmailDesign(manager, projectId, { prompt: "Clean" }, { generate }),
  ).rejects.toMatchObject({ code: "ai_not_configured" });
  await expect(
    generateEmailDesign(
      manager,
      projectId,
      { prompt: "Clean", current: { footer: { en: logo } } },
      { generate },
    ),
  ).rejects.toMatchObject({ code: "invalid_input" });
  await db().update(projects).set({ archivedAt: new Date() }).where(eq(projects.id, projectId));
  try {
    await expect(
      generateEmailDesign(manager, projectId, { prompt: "Clean" }, { generate }),
    ).rejects.toMatchObject({ code: "project_archived" });
  } finally {
    await db().update(projects).set({ archivedAt: null }).where(eq(projects.id, projectId));
  }
  const missing = randomUUID();
  await expect(
    generateEmailDesign(
      { ...manager, grants: [{ projectId: missing, actions: ["project.manage"] }] },
      missing,
      { prompt: "Clean" },
      { generate },
    ),
  ).rejects.toMatchObject({ code: "not_found" });
  expect(generate).not.toHaveBeenCalled();
});

it("validates the proposal, isolates raw SVG, and queues an unsaved design snapshot", async () => {
  const [outbound] = await db()
    .insert(connections)
    .values({
      projectId,
      name: "Test transport",
      kind: "smtp",
      direction: "outbound",
      status: "ready",
    })
    .returning({ id: connections.id });
  await db()
    .update(projects)
    .set({ settings: { outboundConnectionId: outbound?.id } })
    .where(eq(projects.id, projectId));
  await db().insert(aiProfiles).values({
    projectId,
    task: "email.design",
    connectionId: providerId,
    model: "draft-model",
    timeoutSeconds: 20,
    maxOutputTokens: 4000,
    dailyTokenBudget: 10_000_000,
    enabled: true,
  });
  const generate = vi.fn((_call: Call) =>
    Promise.resolve({
      text: JSON.stringify(draft),
      finishReason: "stop",
      usage: { totalTokens: 60 },
    }),
  );
  const prompt = `Design a formal brand. ${logo}`;
  for (const answerText of [
    "I cannot create a design",
    ...[
      { ...draft, logoUrl: "https://example.test/other.png" },
      {
        ...draft,
        signature: {
          ...draft.signature,
          nl: "Besuchen Sie https://example.test/neuer-link",
          en: "",
        },
      },
      { ...draft, headerTexts: { en: "Missing German" } },
      {
        ...draft,
        headerTexts: { ...draft.headerTexts, pl: "Heading\nwith a second line", de: "Überschrift" },
      },
      { ...draft, footer: { ...draft.footer, da: "<script>alert(1)</script>", de: "" } },
    ].map((answer) => JSON.stringify(answer)),
  ]) {
    generate.mockResolvedValueOnce({
      text: answerText,
      finishReason: "stop",
      usage: { totalTokens: 60 },
    });
    await expect(
      generateEmailDesign(manager, projectId, { prompt }, { generate }),
    ).rejects.toMatchObject({ code: "ai_provider_error" });
  }
  generate.mockResolvedValueOnce({
    text: JSON.stringify(draft),
    finishReason: "length",
    usage: { totalTokens: 60 },
  });
  await expect(
    generateEmailDesign(manager, projectId, { prompt }, { generate }),
  ).rejects.toMatchObject({
    code: "ai_provider_error",
  });
  expect(
    await db().select().from(emailDesignLogos).where(eq(emailDesignLogos.projectId, projectId)),
  ).toEqual([]);
  const result = await generateEmailDesign(
    manager,
    projectId,
    { prompt, current: { headerText: "Previous" } },
    { generate },
  );
  expect(generate.mock.lastCall?.[0].prompt).toContain("Previous");
  expect(generate.mock.lastCall?.[0].prompt).toContain("Design a formal brand.");
  expect(generate.mock.lastCall?.[0].prompt).not.toContain("<svg");
  expect(generate.mock.lastCall?.[0].system).toContain(locales.join(", "));
  for (const language of locales) {
    const preview = await previewEmail(manager, projectId, { language, config: result.config });
    expect(preview.text).toContain(result.config.headerTexts?.[language]);
    expect(preview.text).toContain(result.config.signature[language]);
  }
  expect(result.config).toMatchObject({ ...draft, logoAssetId: expect.any(String) });
  expect(await listEmailDesigns(reader, projectId)).toEqual([]);
  const entries = await db().select().from(audit).where(eq(audit.projectId, projectId));
  expect(
    entries.filter((entry) => entry.action === "design.generate").map((entry) => entry.detail),
  ).toEqual([{ runId: result.runId }]);

  const shown = await previewEmail(manager, projectId, { language: "de", config: result.config });
  expect(shown.html).toContain("data:image/png;base64,");
  expect(shown.text).toContain("Kundendienst");
  expect(shown.text).toContain("Vorschau Ihrer Mailvorlage");
  const outgoing = await renderProjectEmail({
    projectId,
    project: "Design",
    design: result.config,
    language: "en",
    markdown: "Example",
  });
  expect(outgoing.inlineLogo?.png.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
  expect(outgoing.html).toContain(`cid:${outgoing.inlineLogo?.contentId ?? "missing"}`);
  expect(outgoing.text).toContain("Support");

  const test = await sendTestMail(manager, projectId, { language: "de", config: result.config });
  const [job] = await db().select().from(jobs).where(eq(jobs.id, test.id));
  expect(job?.payload).toMatchObject({ to: `${manager.id}@example.test`, config: result.config });
  expect(await listEmailDesigns(reader, projectId)).toEqual([]);
  await expect(sendTestMail(reader, projectId, { config: result.config })).rejects.toMatchObject({
    code: "forbidden",
  });
  await expect(
    sendTestMail(manager, projectId, { version: 0, config: result.config }),
  ).rejects.toThrow();

  const saved = await createEmailDesign(manager, projectId, result.config);
  await selectEmailDesign(manager, projectId, saved.version);
  const branded = await generateEmailDesign(
    manager,
    projectId,
    { prompt: "Use the existing logo" },
    { generate },
  );
  expect(generate.mock.lastCall?.[0].prompt).toContain('"logoColors":["#3344aa"]');
  expect(branded.config.logoAssetId).toBe(result.config.logoAssetId);

  const allowedLink = "https://example.test/support";
  generate.mockResolvedValueOnce({
    text: `\`\`\`json\n${JSON.stringify({
      ...draft,
      signature: {
        ...draft.signature,
        de: `[Kundendienst](${allowedLink})`,
        en: `[Support](${allowedLink})`,
      },
    })}\n\`\`\``,
    finishReason: "stop",
    usage: { totalTokens: 60 },
  });
  const linked = await generateEmailDesign(
    manager,
    projectId,
    { prompt: `Use this URL: ${allowedLink}` },
    { generate },
  );
  expect(linked.config.signature.en).toContain(allowedLink);
});

it("preserves the original task response and advertises the design profile in the catalog", async () => {
  const principal: Principal = {
    ...manager,
    grants: [{ projectId, actions: ["config.read"] }],
  };
  const getProfiles = async (suffix: string): Promise<unknown> => {
    const response = await handle(
      new Request(`http://localhost/api/v1/projects/${projectId}/ai-profiles${suffix}`),
      principal,
    );
    expect(response.status).toBe(200);
    return response.json();
  };
  expect(await getProfiles("")).not.toContainEqual(
    expect.objectContaining({ task: "email.design" }),
  );
  expect(await getProfiles("/catalog")).toContainEqual(
    expect.objectContaining({ task: "email.design" }),
  );
});

it("stores only the rasterizer's bytes for a renderer-issued logo", async () => {
  const rendered = renderEmailDesignLogoSvg(logo.replace("#3344aa", "#ff1199"));
  const original = Buffer.from(rendered.png);
  rendered.png.fill(0);
  await expect(
    saveRenderedEmailDesignLogo(manager, projectId, { ...rendered }),
  ).rejects.toMatchObject({ code: "invalid_input" });
  const saved = await saveRenderedEmailDesignLogo(manager, projectId, rendered);
  expect(saved.preview).toBe(rendered.preview);
  expect(await getEmailDesignLogo(projectId, saved.id)).toEqual({
    png: original,
    colors: ["#ff1199"],
  });
});
