import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { aiConfig } from "../src/domain/connections";
import { generate, type Call } from "../src/server/ai-provider";
import { startFakeModels, type FakeModels, type Kind } from "./support/models";

const apiKey = "local-test-key-do-not-send";
const providers: { kind: Kind; path: string }[] = [
  { kind: "anthropic", path: "/v1/messages" },
  { kind: "openai", path: "/v1/chat/completions" },
  { kind: "google", path: "/v1beta/models/fixture-model:generateContent" },
];
let models: FakeModels | undefined;

describe("AI endpoint configuration", () => {
  it.each([
    "https://user:password@gateway.example.test",
    "https://gateway.example.test?api_key=secret",
    "https://gateway.example.test#fragment",
    "https://gateway.example.test?",
    "ftp://gateway.example.test",
    "not a URL",
  ])("rejects endpoint components that do not belong in a base URL: %s", (endpoint) => {
    expect(aiConfig.safeParse({ endpoint }).success).toBe(false);
  });

  it("allows an endpoint path prefix", () => {
    expect(aiConfig.safeParse({ endpoint: "https://gateway.example.test/openai" }).success).toBe(
      true,
    );
  });
});

afterEach(async () => {
  await models?.close();
  models = undefined;
});

function request(kind: Kind, endpoint: string): Call {
  return {
    kind,
    endpoint,
    apiKey,
    ...(kind === "anthropic" ? { workspaceId: "wrkspc_01VbRKx84B4vA6YW45KH2BkQ" } : {}),
    model: "fixture-model",
    system: "You read support mail.",
    prompt: "Describe this image.",
    files: [{ mediaType: "image/png", data: Uint8Array.from([1, 2, 3]) }],
    maxOutputTokens: 64,
    timeoutMs: 3_000,
  };
}

describe("model provider adapter", () => {
  it.each(providers)(
    "uses the $kind protocol and keeps the key out of the URL",
    async (testCase) => {
      models = await startFakeModels(testCase.kind);
      const result = await generate(request(testCase.kind, models.url));

      expect(result.text).toBe("A drafted answer");
      expect(result.usage).toMatchObject({ inputTokens: 11, outputTokens: 7 });
      expect(models.requests).toHaveLength(1);
      const call = models.requests[0];
      expect(call?.url).toBe(testCase.path);
      expect(call?.url).not.toContain(apiKey);
      expect(JSON.stringify(call?.body)).toContain("Describe this image.");
      expect(JSON.stringify(call?.body)).toContain("AQID");

      if (testCase.kind === "anthropic") {
        expect(call?.headers["x-api-key"]).toBe(apiKey);
        expect(call?.headers["anthropic-version"]).toBe("2023-06-01");
        expect(call?.headers["anthropic-workspace-id"]).toBe("wrkspc_01VbRKx84B4vA6YW45KH2BkQ");
      } else if (testCase.kind === "openai") {
        expect(call?.headers.authorization).toBe(`Bearer ${apiKey}`);
      } else {
        expect(call?.headers["x-goog-api-key"]).toBe(apiKey);
      }
    },
  );

  it.each(providers)("preserves a versioned path prefix for $kind", async ({ kind, path }) => {
    models = await startFakeModels(kind);
    const version = kind === "google" ? "v1beta" : "v1";
    await generate(request(kind, `${models.url}/api/${version}`));

    const suffix = path.replace(/^\/v1(?:beta)?/, "");
    expect(models.requests[0]?.url).toBe(`/api/${version}${suffix}`);
  });

  it.each(providers)("returns model tool calls as data for $kind", async ({ kind }) => {
    models = await startFakeModels(kind);
    models.behaviour = { toolCall: { name: "select", input: { value: "kept" } } };
    const call = request(kind, models.url);
    call.files = undefined;
    call.tools = {
      select: {
        description: "Choose the text to keep.",
        schema: z.strictObject({ value: z.string() }),
      },
    };

    const result = await generate(call);

    expect(result.toolCalls).toHaveLength(1);
    expect(result.toolCalls?.[0]).toMatchObject({ name: "select", input: { value: "kept" } });
    expect(models.requests).toHaveLength(1);
  });

  it.each(providers)("does not retry a refused $kind request", async ({ kind }) => {
    models = await startFakeModels(kind);
    models.behaviour = { status: 503 };

    await expect(generate(request(kind, models.url))).rejects.toBeDefined();
    expect(models.requests).toHaveLength(1);
  });
});
