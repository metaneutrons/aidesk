# AI provider audit

Reviewed 2026-12-02. Scope: model call sites, provider connection configuration, SDK adapters and the recorded provider evidence. This code review made no provider request. Separately, a synthetic German-to-English probe through the AIdesk runner succeeded against production Claude Sonnet 5.5 on 2026-12-02; tenant and connection details are omitted.

## Feature inventory

All product inference goes through `runAiTask` in `src/server/ai-run.ts`. It resolves an enabled, per-task profile; checks that the provider connection belongs to the project, is ready and still passes the host guard; reserves and settles a per-task daily token budget; and records usage and outcome without storing prompt or answer text. The adapter in `src/server/ai-provider.ts` makes one `generateText` request with a timeout and SDK retries disabled.

| Work                                                         | Entry point                                                | Task profile                              | Data sent                                                                                                     |
| ------------------------------------------------------------ | ---------------------------------------------------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Incoming mail extraction and junk classification             | `src/server/intake-ai.ts`                                  | `intake.extract`, `intake.junk`           | Parsed mail text and metadata; extraction and classification use product-validated tools.                     |
| Reply and internal-note drafts, including first-email drafts | `src/server/assist.ts`, `src/server/first-email-assist.ts` | `reply.draft`, `note.draft`               | Ticket conversation and optional operator instructions; reply prompts omit private notes.                     |
| On-demand and queued translation                             | `src/server/translate-text.ts`, `src/worker/translate.ts`  | `message.translate`, `template.translate` | The selected draft, message or project text; outputs are checked for length and protected content before use. |
| Attachment reading                                           | `src/worker/read-images.ts`                                | `image.read`                              | Image or PDF bytes inline with the prompt.                                                                    |
| Managed agent runs                                           | `src/worker/agent-runs.ts`                                 | `agent.respond`                           | Ticket context and tool results; the application validates and executes tools between model calls.            |

Profiles are off by default. A task is selected per project and can have a fallback model; the runner uses a fallback only for eligible refusals, never after a timeout or an outcome that may have been accepted.

## Provider protocols

| Kind          | Model discovery      | Generation adapter                            | Authentication                                                                   |
| ------------- | -------------------- | --------------------------------------------- | -------------------------------------------------------------------------------- |
| Anthropic     | `GET /v1/models`     | Anthropic Messages, `POST /v1/messages`       | `x-api-key`, `anthropic-version: 2023-06-01`; optional `anthropic-workspace-id`. |
| OpenAI        | `GET /v1/models`     | Chat Completions, `POST /v1/chat/completions` | `Authorization: Bearer`.                                                         |
| Google Gemini | `GET /v1beta/models` | `POST /v1beta/models/{model}:generateContent` | `x-goog-api-key`.                                                                |

The provider API key is stored sealed. A custom endpoint is an HTTP(S) host and optional path prefix. The adapter and discovery request share one normalizer: it adds `v1` for Anthropic/OpenAI or `v1beta` for Gemini unless that version is already the last path segment. Thus `/openai` becomes `/openai/v1`, while `/api/v1` stays unchanged. Endpoints reject userinfo, query strings and fragments; credentials go in the sealed key field.

OpenAI deliberately uses the AI SDK's Chat Completions model factory, not its default Responses model. A compatible endpoint must speak the matching API for its configured kind; a gateway that exposes only a different protocol is not supported by this configuration.

## Findings

1. **Versioned custom paths were doubled.** The previous adapter always appended the protocol version, so an endpoint already ending in `/v1`, `/api/v1` or `/v1beta` reached an invalid nested path. Shared normalization now covers discovery and generation, with local-server tests for unversioned prefixes and already-versioned paths.
2. **Endpoint URL components were too permissive.** Credentials, a query or a fragment were accepted even though the adapter appends API paths to the endpoint and sends a separate API key. Configuration now rejects these forms and rejects non-HTTP(S) URLs.
3. **Anthropic API version has drifted.** The pinned `@ai-sdk/anthropic` 4.0.111 sets `anthropic-version: 2023-06-01`. Anthropic's current documentation recommends `2026-10-21`; the older version was used in the recorded October provider run and remains the value in this code. No breaking incompatibility is established here, so changing the version should follow a provider qualification run. See [Anthropic API versioning](https://platform.claude.com/docs/en/api/versioning) and the [migration guide](https://platform.claude.com/docs/en/api/migration-2026-10-21).
4. **Connection status is reachability only.** Testing a connection calls the model-list endpoint and treats a successful HTTP status as ready. It does not validate the list response or prove that a selected model supports text, images, PDFs, tools or the application's request shape. A task run is the first model-specific generation check.
5. **Gemini has no successful recorded task qualification.** The recorded run ended with `ai_quota_exhausted` on every fixture (0/20), so it verifies failure handling but not successful model behavior. See [AI qualification results](qualification/m4-ai-fixtures.md).
6. **Translation protection ignored recognized dates.** The prior numeric check removed date-shaped text from both sides, so a dropped or changed deadline passed. It now compares valid ISO, German dotted, slash and English/German month-name dates by calendar identity. Slash dates with two valid interpretations keep their component order in an opaque token, with leading zeroes normalized; invalid dates remain subject to the ordinary conservative digit check.

## Customer language and form of address

On 2026-12-03, seven synthetic cases ran through AIdesk’s drafting and translation functions against Anthropic's `claude-haiku-4-5-20251001`. The built-in reply and agent prompts had explicitly required informal German. The corrected defaults follow the latest original customer message.

| Case | Observed result |
| --- | --- |
| Formal German request addressed to a male operator | Neutral greeting and consistent Sie in the reply |
| Informal German request | du in the reply |
| English request on a German-language ticket | English reply |
| French request using vous, stored as German | French reply using vous |
| Informal German operator draft answering a formal request | Rewrite kept the proposed meeting days and changed the address to Sie |
| English draft translated for a formally addressing customer | “wann wir Sie erreichen können” |
| Same English draft translated for an informally addressing customer | “wann wir dich erreichen können” |

These cases qualify the observed model responses. The regression suite checks that the backend supplies the corresponding language and address instructions across providers. For outgoing German translations, the backend sends the detected form of address alongside the draft. It does not need to send the original incoming email to the translator.

## Verification limits

Local adapter tests use fake HTTP servers. They check provider-specific paths, authentication headers, image payloads, tool-call parsing and that a refused request is not retried. Connection tests use a fake provider. These checks do not substitute for current live API qualification.

The historical live fixtures date from 2026-10-15/16. They covered intake classification and extraction, message and template translation, reply drafting and a managed agent. They did not qualify `note.draft` or `image.read`; they exercised one run per fixture and model, not repeated quality measurements. Anthropic and OpenAI had successful fixture runs; two OpenAI-compatible gateways were also tried. Gemini had no successful fixture. Current model availability, provider SDK behavior and gateway compatibility can change after those runs.

The current successful Claude probe adds one successful live generation check, but it does not requalify the fixture suite or establish support for Azure-specific authentication, Vertex AI service-account credentials, Anthropic on Bedrock, or arbitrary OpenAI-compatible endpoints. Separate synthetic first-contact drafting probes retained a supplied reference number in two cases, incorporated a second reference from a custom instruction in one, and missed a requested exact final word in another. These few probes do not establish drafting reliability. A compatible gateway needs to match the selected provider protocol, model-list endpoint, authentication and request/response shapes.
