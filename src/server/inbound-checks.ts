import { Resolver } from "node:dns/promises";
import { authenticate, type AuthenticateResult } from "mailauth";
import {
  authenticationVerdicts,
  deliveringAddress,
  upstreamFindings,
  type AuthenticationFindings,
  type AuthenticationSettings,
  type CheckResult,
  type MethodResult,
} from "../domain/inbound-protection";
import { env } from "./env";
import type { FilterDeps } from "./spam-filter";
// The checks of an inbound connection that run on the message itself. They need the network (DNS), so
// they run before the transaction of inbound processing, and their results are stored with the
// ingress record: a mail that is processed again is not checked again.

// A DNS lookup as mailauth asks for it.
export type DnsResolver = (name: string, type: string) => Promise<unknown>;
export interface CheckDeps {
  resolver?: DnsResolver;
  // The filter service, replaced in tests.
  filter?: FilterDeps;
}
// Lookups that hang must not hold the ingest job; mailauth reports a timeout as temperror.
let shared: DnsResolver | null = null;
function defaultResolver(): DnsResolver {
  if (shared) return shared;
  const resolver = new Resolver({ timeout: 3_000, tries: 2 });
  shared = (name, type) => resolver.resolve(name, type);
  return shared;
}
// The name of this server in the results, as an MTA names itself.
function mtaName(): string {
  try {
    return new URL(env().APP_URL).hostname || "aidesk";
  } catch {
    return "aidesk";
  }
}
export interface Delivery {
  // The address that delivered the mail and the name it gave, when the channel knows them.
  ip: string | null;
  helo: string | null;
  // The envelope sender (MAIL FROM), when the channel knows it.
  envelopeFrom: string | null;
}
// The header fields that the checks read, in the order of the message (topmost first).
export interface CheckHeaders {
  authenticationResults: string[];
  received: string[];
}
export function checkHeaders(lines: readonly { key: string; line: string }[]): CheckHeaders {
  const value = (line: string) => line.slice(line.indexOf(":") + 1).trim();
  return {
    authenticationResults: lines
      .filter((entry) => entry.key === "authentication-results")
      .map((entry) => value(entry.line)),
    received: lines.filter((entry) => entry.key === "received").map((entry) => value(entry.line)),
  };
}
function method(result: { result?: string } | undefined, by: string): MethodResult | null {
  return result?.result ? { result: result.result, by } : null;
}
// The findings of the server's own check. SPF needs the delivering address; without it SPF has no
// finding and says why, while DKIM and DMARC (through DKIM alignment) still work.
function ownFindings(result: AuthenticateResult, hasAddress: boolean): AuthenticationFindings {
  const by = "aidesk";
  const signatures = result.dkim.results;
  const dkim =
    signatures.find((entry) => entry.status.result === "pass") ??
    signatures.find((entry) => entry.status.result === "fail") ??
    signatures[0];
  const dmarc = result.dmarc || null;
  const arc = result.arc || null;
  const sealer = arc?.signature ? (arc.signature.signingDomain ?? null) : null;
  return {
    spf: hasAddress
      ? method(result.spf ? result.spf.status : undefined, by)
      : { result: "none", by, failure: "no_address" },
    dkim: dkim ? method(dkim.status, by) : null,
    dmarc: dmarc?.status.result
      ? { result: dmarc.status.result, by, policy: dmarc.policy ?? dmarc.p ?? null }
      : null,
    arc: arc?.status.result
      ? { result: arc.status.result, by, sealer: sealer?.toLowerCase() ?? null }
      : null,
  };
}
export async function checkAuthentication(
  raw: Buffer,
  settings: AuthenticationSettings,
  delivery: Delivery,
  headers: CheckHeaders,
  deps: CheckDeps = {},
): Promise<CheckResult[]> {
  const wanted = [settings.spf, settings.dkim, settings.dmarc, settings.arc].some(
    (mode) => mode !== "off",
  );
  if (!wanted) return [];
  if (settings.source === "upstream")
    return authenticationVerdicts(
      settings,
      upstreamFindings(headers.authenticationResults, settings.authservIds),
    );
  const hop = delivery.ip ? null : deliveringAddress(headers.received, settings.receivedBy);
  const ip = delivery.ip ?? hop?.ip ?? null;
  const helo = delivery.helo ?? hop?.helo ?? null;
  const mta = mtaName();
  let result: AuthenticateResult;
  try {
    result = await authenticate(raw, {
      ...(ip ? { ip } : {}),
      ...(helo ? { helo } : {}),
      ...(delivery.envelopeFrom ? { sender: delivery.envelopeFrom } : {}),
      mta,
      resolver: (deps.resolver ?? defaultResolver()) as never,
      disableBimi: true,
      disableArc: settings.arc === "off" && settings.trustedForwarders.length === 0,
      disableDmarc: settings.dmarc === "off",
    });
  } catch {
    // A message the library cannot read at all: every switched-on method is neutral and says so.
    const failed: MethodResult = { result: "none", by: "aidesk", failure: "check_error" };
    return authenticationVerdicts(settings, {
      spf: failed,
      dkim: failed,
      dmarc: failed,
      arc: failed,
    });
  }
  return authenticationVerdicts(settings, ownFindings(result, ip !== null));
}
