import type { FilterFinding } from "../domain/inbound-protection";
import { env } from "./env";
// The filter service of the installation (Rspamd). It judges a mail with its rules, block lists and a
// classifier that learns per project, and answers with a score that the connection weighs. Nothing here
// decides about a mail: a failure is reported as such and the inbound core carries on.

export interface FilterDeps {
  fetch?: typeof fetch;
}
// What the channel knows about the delivery, handed to the service so that it can check the sending
// server against block lists and need not guess.
export interface FilterDelivery {
  ip: string | null;
  helo: string | null;
  envelopeFrom: string | null;
  recipients: string[];
}
const checkTimeoutMs = 20_000;
const learnTimeoutMs = 30_000;
function settings(): { url: string; password: string | null } | null {
  const { RSPAMD_URL, RSPAMD_PASSWORD } = env();
  return RSPAMD_URL
    ? { url: RSPAMD_URL.replace(/\/+$/, ""), password: RSPAMD_PASSWORD ?? null }
    : null;
}
const unknownAddressSettings = "aidesk-unknown-ip";
export const filterConfigured = () => settings() !== null;
// The statistics of the classifier are kept per project: Rspamd keys them by the Deliver-To header.
function headersFor(project: string, password: string | null): Record<string, string> {
  return {
    "Deliver-To": project,
    ...(password ? { Password: password } : {}),
  };
}
const symbolList = (value: unknown): { name: string; score: number }[] =>
  value && typeof value === "object"
    ? Object.entries(value as Record<string, unknown>).flatMap(([name, entry]) => {
        const score = (entry as { score?: unknown } | null)?.score;
        return typeof score === "number" && Number.isFinite(score) ? [{ name, score }] : [];
      })
    : [];
function failureOf(error: unknown): string {
  const name = error instanceof Error ? error.name : "";
  if (name === "TimeoutError" || name === "AbortError") return "filter_timeout";
  return "filter_unreachable";
}
export async function checkWithFilter(
  raw: Buffer,
  project: string,
  delivery: FilterDelivery,
  deps: FilterDeps = {},
): Promise<FilterFinding | { failure: string }> {
  const service = settings();
  if (!service) return { failure: "filter_not_configured" };
  const call = deps.fetch ?? fetch;
  try {
    const response = await call(`${service.url}/checkv2`, {
      method: "POST",
      headers: {
        ...headersFor(project, service.password),
        // Without the delivering address Rspamd would judge aidesk's own; the settings of
        // config/rspamd/local.d/settings.conf switch off the checks of the sending host instead.
        ...(delivery.ip ? { IP: delivery.ip } : { "Settings-ID": unknownAddressSettings }),
        ...(delivery.helo ? { Helo: delivery.helo } : {}),
        ...(delivery.envelopeFrom ? { From: delivery.envelopeFrom } : {}),
        // Rspamd reads every Rcpt header; the first stands for the mailbox of the project.
        ...(delivery.recipients[0] ? { Rcpt: delivery.recipients[0] } : {}),
      },
      body: new Uint8Array(raw),
      signal: AbortSignal.timeout(checkTimeoutMs),
    });
    if (response.status === 401 || response.status === 403) return { failure: "filter_refused" };
    if (!response.ok) return { failure: "filter_error" };
    const answer = (await response.json()) as { score?: unknown; symbols?: unknown };
    if (typeof answer.score !== "number" || !Number.isFinite(answer.score))
      return { failure: "filter_error" };
    return { score: answer.score, symbols: symbolList(answer.symbols) };
  } catch (error) {
    return { failure: failureOf(error) };
  }
}
// Teaches the classifier that a mail is spam or not, for the project. A failure is thrown with a code,
// so that the job retries a service that is away and stops at one that refuses.
export async function learnFilter(
  raw: Buffer,
  project: string,
  as: "spam" | "ham",
  deps: FilterDeps = {},
): Promise<"learned" | "known" | "not_configured"> {
  const service = settings();
  if (!service) return "not_configured";
  const call = deps.fetch ?? fetch;
  let response: Response;
  try {
    response = await call(`${service.url}/learn${as}`, {
      method: "POST",
      headers: headersFor(project, service.password),
      body: new Uint8Array(raw),
      signal: AbortSignal.timeout(learnTimeoutMs),
    });
  } catch (error) {
    throw new Error(failureOf(error), { cause: error });
  }
  // Rspamd answers 208 when it learned this mail the same way before (a 2xx status, so asked first).
  if (response.status === 208) return "known";
  if (response.ok) return "learned";
  if (response.status === 401 || response.status === 403) throw new Error("filter_refused");
  // A mail with too few tokens, or a classifier that is not set up, cannot be learned; retrying changes nothing.
  if (response.status === 400 || response.status === 404) throw new Error("filter_cannot_learn");
  throw new Error("filter_error");
}
// Whether the service answers, for the test of a connection that uses it.
export async function pingFilter(deps: FilterDeps = {}): Promise<void> {
  const service = settings();
  if (!service)
    throw Object.assign(new Error("filter_not_configured"), { code: "filter_not_configured" });
  const call = deps.fetch ?? fetch;
  const response = await call(`${service.url}/ping`, { signal: AbortSignal.timeout(5_000) });
  if (!response.ok) throw Object.assign(new Error("filter_error"), { code: "filter_error" });
}
