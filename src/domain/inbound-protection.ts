import { z } from "zod";
import { hostName } from "./portal-domains";
// The protection of an inbound connection against spam: which checks it runs on the mail it receives
// and how strictly. The channel owns the checks, because only the channel knows what can be checked
// (an SMTP session knows the delivering address, a polled mailbox does not) and whose results can be
// trusted. What a verdict leads to in the inbox is the inbound core's business.
//
// A connection without a stored protection keeps the behaviour it had before checks existed: no check
// runs. A new connection starts with the defaults of its kind.

// How a check is used:
//   off      not run
//   record   run, the result is stored and shown, it changes nothing
//   enforce  run, a failing result keeps the mail out or marks it
export const checkModes = ["off", "record", "enforce"] as const;
export type CheckMode = (typeof checkModes)[number];
// Where the results of SPF, DKIM, DMARC and ARC come from:
//   aidesk    the server checks the message itself
//   upstream  the Authentication-Results header that a trusted host wrote is taken over
export const authenticationSources = ["aidesk", "upstream"] as const;
export type AuthenticationSource = (typeof authenticationSources)[number];
const checkMode = z.enum(checkModes);
export const authenticationSettings = z
  .object({
    source: z.enum(authenticationSources),
    spf: checkMode,
    dkim: checkMode,
    dmarc: checkMode,
    arc: checkMode,
    // Forwarders (mailing lists, forwarding mailboxes) whose valid ARC seal excuses a failed DMARC.
    trustedForwarders: z.array(hostName).max(20),
    // The authserv-id of the hosts whose Authentication-Results header is taken over with source upstream.
    authservIds: z.array(hostName).max(5),
    // Hosts whose Received header names the address that delivered the mail. The topmost Received
    // header written by one of them gives the address for SPF on channels that do not see the delivery.
    receivedBy: z.array(hostName).max(5),
  })
  .strict();
export type AuthenticationSettings = z.infer<typeof authenticationSettings>;
// A filter service of the installation that judges the content and the reputation of a mail and answers
// with a score (block lists, rules, a classifier that learns). The service itself is set up for the whole
// installation; a connection chooses whether to use it and how strictly its score counts.
export const filterServices = ["rspamd"] as const;
export type FilterService = (typeof filterServices)[number];
// How strictly the score counts: the score from which a mail is suspect, spam, or refused.
//   standard  the action thresholds that Rspamd ships with (greylist 4, add header 6, reject 15)
export const filterLevels = ["lenient", "standard", "strict"] as const;
export type FilterLevel = (typeof filterLevels)[number];
export const filterThresholds: Record<
  FilterLevel,
  { suspect: number; spam: number; reject: number }
> = {
  lenient: { suspect: 6, spam: 10, reject: 20 },
  standard: { suspect: 4, spam: 6, reject: 15 },
  strict: { suspect: 3, spam: 5, reject: 10 },
};
export const filterSettings = z
  .object({
    service: z.enum(["none", ...filterServices]),
    mode: checkMode,
    level: z.enum(filterLevels),
    // Moving a ticket of this connection to junk, or restoring one, teaches the service, per project.
    learn: z.boolean(),
  })
  .strict();
export type FilterSettings = z.infer<typeof filterSettings>;
export const noFilter: FilterSettings = {
  service: "none",
  mode: "off",
  level: "standard",
  learn: true,
};
// The malware scan of the installation (ClamAV), per connection: what happens to a file that carries
// malware, and to an encrypted archive or document that the scanner cannot look into.
export const malwareSettings = z
  .object({
    scan: z.enum(["off", "on"]),
    infected: z.enum(["strip", "junk"]),
    encrypted: z.enum(["allow", "suspect", "strip"]),
  })
  .strict();
export type MalwareSettings = z.infer<typeof malwareSettings>;
export const noMalwareScan: MalwareSettings = {
  scan: "off",
  infected: "strip",
  encrypted: "suspect",
};
export const inboundProtection = z
  .object({
    authentication: authenticationSettings,
    // Absent on a connection from before filter services: no filter.
    filter: filterSettings.optional(),
    // Absent on a connection from before the malware scan: no scan.
    malware: malwareSettings.optional(),
  })
  .strict();
export type InboundProtection = z.infer<typeof inboundProtection>;
export const inboundKinds = ["imap", "cloudflare", "push", "smtp"] as const;
export type InboundKind = (typeof inboundKinds)[number];
const off: AuthenticationSettings = {
  source: "aidesk",
  spf: "off",
  dkim: "off",
  dmarc: "off",
  arc: "off",
  trustedForwarders: [],
  authservIds: [],
  receivedBy: [],
};
// What a connection does that has no stored protection: nothing, as before checks existed.
export const legacyProtection: InboundProtection = { authentication: off };
// What a new connection starts with.
//   imap        the provider has filtered and may have changed the message (link rewriting breaks DKIM),
//               and the delivering address is unknown: DKIM and DMARC are recorded, SPF is off
//   cloudflare  Cloudflare Email Routing checks the mail and writes Authentication-Results as
//               mx.cloudflare.net; its results are taken over and enforced
//   push        a program of the customer hands the mail over; nothing is known about the way it came,
//               so nothing is enforced until somebody says whom to trust
//   smtp        the server is the first hop and sees the delivery: everything is checked and enforced
export function defaultProtection(kind: InboundKind): InboundProtection {
  switch (kind) {
    case "imap":
      return { authentication: { ...off, dkim: "record", dmarc: "record" } };
    case "cloudflare":
      return {
        authentication: {
          ...off,
          source: "upstream",
          spf: "enforce",
          dkim: "enforce",
          dmarc: "enforce",
          arc: "record",
          authservIds: ["mx.cloudflare.net"],
        },
      };
    case "push":
      return { authentication: { ...off, dkim: "record", dmarc: "record" } };
    case "smtp":
      return {
        authentication: {
          ...off,
          spf: "enforce",
          dkim: "enforce",
          dmarc: "enforce",
          arc: "enforce",
        },
      };
  }
}
export function isInboundKind(kind: string): kind is InboundKind {
  return (inboundKinds as readonly string[]).includes(kind);
}
// The protection a connection runs: what it stored, or the legacy behaviour. A stored value that no
// longer parses (an older form) counts as legacy rather than failing the mail.
export function protectionOf(
  config: Record<string, unknown> | null | undefined,
): InboundProtection {
  const parsed = inboundProtection.safeParse(config?.protection);
  return parsed.success ? parsed.data : legacyProtection;
}

// The verdict of one check, in one form for every check, so that the inbound core can weigh checks
// it does not know. The worst verdict counts:
//   pass     the check found the mail in order
//   neutral  the check says nothing either way (or was only recorded, or could not run)
//   suspect  the mail stays in the inbox, marked, and is not acknowledged
//   spam     the mail goes to junk
//   reject   the mail goes to junk; a reply to a ticket too; the SMTP receiver may refuse it
export const verdicts = ["pass", "neutral", "suspect", "spam", "reject"] as const;
export type Verdict = (typeof verdicts)[number];
export const checkResult = z.object({
  // spf, dkim, dmarc, arc, or the name of a filter service.
  source: z.string().min(1).max(40),
  verdict: z.enum(verdicts),
  // What the check found, as codes: dmarc_reject, spf_fail. The first is the main reason.
  reasons: z.array(z.string().min(1).max(80)).max(20),
  // The raw result of the check as the standard names it (pass, fail, softfail, temperror).
  result: z.string().max(40).nullable(),
  // Where the result came from: aidesk, or the authserv-id of the trusted host.
  by: z.string().max(253).nullable(),
  mode: z.enum(checkModes),
  // Set when the check could not run: dns_timeout, no_address.
  failure: z.string().max(80).nullable(),
  // A filter service: its score and the rules that counted most, strongest first.
  score: z.number().nullable().optional(),
  symbols: z.array(z.string().min(1).max(80)).max(10).optional(),
});
export type CheckResult = z.infer<typeof checkResult>;
const rank = (verdict: Verdict) => verdicts.indexOf(verdict);
export function worstVerdict(results: readonly Pick<CheckResult, "verdict">[]): Verdict {
  return results.reduce<Verdict>(
    (worst, entry) => (rank(entry.verdict) > rank(worst) ? entry.verdict : worst),
    "pass",
  );
}
// The check whose verdict counts, for the reason shown with junk: the worst, the first of equals.
export function decisiveCheck<T extends Pick<CheckResult, "verdict">>(
  results: readonly T[],
): T | null {
  let found: T | null = null;
  for (const entry of results)
    if (!found || rank(entry.verdict) > rank(found.verdict)) found = entry;
  return found;
}
// A mail is acknowledged only when no check marked it and every check could run.
export function acknowledgeable(results: readonly CheckResult[]): boolean {
  return results.every((entry) => rank(entry.verdict) <= rank("neutral") && entry.failure === null);
}

// The result of one authentication method, from the server's own check or from a trusted header.
export interface MethodResult {
  result: string;
  // aidesk, or the authserv-id of the trusted host; null when there is no finding.
  by: string | null;
  // DMARC: the policy of the sender's domain (none, quarantine, reject).
  policy?: string | null;
  // ARC: the signing domain of the newest seal, for the list of trusted forwarders.
  sealer?: string | null;
  failure?: string | null;
}
export interface AuthenticationFindings {
  spf: MethodResult | null;
  dkim: MethodResult | null;
  dmarc: MethodResult | null;
  arc: MethodResult | null;
}
const failureResults = new Set(["temperror", "temperr"]);
function result(
  source: "spf" | "dkim" | "dmarc" | "arc",
  mode: CheckMode,
  found: MethodResult | null,
  verdict: Verdict,
  reasons: string[],
): CheckResult {
  const failed =
    found?.failure ?? (found && failureResults.has(found.result) ? found.result : null);
  return {
    source,
    // A recorded check, and one that could not run, changes nothing.
    verdict: mode === "enforce" && !failed ? verdict : verdict === "pass" ? "pass" : "neutral",
    reasons,
    result: found?.result ?? null,
    by: found?.by ?? null,
    mode,
    failure: failed,
  };
}
// The verdicts of the authentication methods that the settings switch on. A method without a finding
// (no header from a trusted host, no address for SPF) is neutral with the failure that says why.
export function authenticationVerdicts(
  settings: AuthenticationSettings,
  found: AuthenticationFindings,
): CheckResult[] {
  const out: CheckResult[] = [];
  const missing = settings.source === "upstream" ? "no_trusted_result" : "not_checked";
  const arcExcuses =
    settings.arc === "enforce" &&
    found.arc?.result === "pass" &&
    !!found.arc.sealer &&
    settings.trustedForwarders.some(
      (domain) => found.arc?.sealer === domain || found.arc?.sealer?.endsWith(`.${domain}`),
    );
  // DMARC first: it sums up SPF and DKIM for the sender's domain, so among equal verdicts its reason is
  // the one shown.
  if (settings.dmarc !== "off") {
    const dmarc = found.dmarc;
    if (!dmarc)
      out.push(
        result(
          "dmarc",
          settings.dmarc,
          { result: "none", by: null, failure: missing },
          "neutral",
          [],
        ),
      );
    else if (dmarc.result === "pass") out.push(result("dmarc", settings.dmarc, dmarc, "pass", []));
    else if (dmarc.result === "fail") {
      // The sender's domain says what a failure means; a setting may only lower that.
      const policy = (dmarc.policy ?? "none").toLowerCase();
      const verdict: Verdict = arcExcuses
        ? "neutral"
        : policy === "reject"
          ? "reject"
          : policy === "quarantine"
            ? "spam"
            : "suspect";
      const reason =
        policy === "reject"
          ? "dmarc_reject"
          : policy === "quarantine"
            ? "dmarc_quarantine"
            : "dmarc_fail";
      out.push(
        result(
          "dmarc",
          settings.dmarc,
          dmarc,
          verdict,
          arcExcuses ? [reason, "arc_trusted"] : [reason],
        ),
      );
    } else out.push(result("dmarc", settings.dmarc, dmarc, "neutral", []));
  }
  if (settings.spf !== "off") {
    const spf = found.spf;
    if (!spf)
      out.push(
        result("spf", settings.spf, { result: "none", by: null, failure: missing }, "neutral", []),
      );
    else if (spf.result === "fail")
      out.push(
        result(
          "spf",
          settings.spf,
          spf,
          arcExcuses ? "neutral" : "spam",
          arcExcuses ? ["spf_fail", "arc_trusted"] : ["spf_fail"],
        ),
      );
    else if (spf.result === "softfail")
      out.push(
        result(
          "spf",
          settings.spf,
          spf,
          arcExcuses ? "neutral" : "suspect",
          arcExcuses ? ["spf_softfail", "arc_trusted"] : ["spf_softfail"],
        ),
      );
    else if (spf.result === "pass") out.push(result("spf", settings.spf, spf, "pass", []));
    else
      out.push(
        result(
          "spf",
          settings.spf,
          spf,
          "neutral",
          spf.result === "permerror" ? ["spf_permerror"] : [],
        ),
      );
  }
  if (settings.dkim !== "off") {
    const dkim = found.dkim;
    if (!dkim)
      out.push(
        result(
          "dkim",
          settings.dkim,
          { result: "none", by: null, failure: missing },
          "neutral",
          [],
        ),
      );
    else if (dkim.result === "pass") out.push(result("dkim", settings.dkim, dkim, "pass", []));
    // A broken signature is suspicious; a missing one is not, DMARC decides about that.
    else if (dkim.result === "fail")
      out.push(
        result(
          "dkim",
          settings.dkim,
          dkim,
          arcExcuses ? "neutral" : "suspect",
          arcExcuses ? ["dkim_fail", "arc_trusted"] : ["dkim_fail"],
        ),
      );
    else out.push(result("dkim", settings.dkim, dkim, "neutral", []));
  }
  if (settings.arc !== "off") {
    const arc = found.arc;
    if (!arc)
      out.push(
        result("arc", settings.arc, { result: "none", by: null, failure: missing }, "neutral", []),
      );
    else
      out.push(
        result("arc", settings.arc, arc, arc.result === "pass" ? "pass" : "neutral", [
          ...(arc.result === "fail" ? ["arc_fail"] : []),
          ...(arcExcuses ? ["arc_trusted"] : []),
        ]),
      );
  }
  return out;
}

// One Authentication-Results header (RFC 8601) reduced to what the checks need: the authserv-id and
// the first result of each method with its properties.
export interface ParsedAuthenticationResults {
  authservId: string;
  methods: Map<string, { result: string; props: Record<string, string> }>;
}
function stripComments(value: string): string {
  let out = "";
  let depth = 0;
  let quoted = false;
  for (const char of value) {
    if (char === '"' && depth === 0) quoted = !quoted;
    if (!quoted && char === "(") depth += 1;
    else if (!quoted && char === ")" && depth > 0) depth -= 1;
    else if (depth === 0) out += char;
  }
  return out;
}
export function parseAuthenticationResults(header: string): ParsedAuthenticationResults | null {
  const parts = stripComments(header.replace(/\r?\n[ \t]+/g, " ")).split(";");
  const authservId = parts.shift()?.trim().split(/\s+/)[0]?.toLowerCase();
  if (!authservId) return null;
  const methods = new Map<string, { result: string; props: Record<string, string> }>();
  for (const part of parts) {
    const tokens = part.trim().split(/\s+/).filter(Boolean);
    const head = tokens.shift();
    const match = head?.match(/^([a-z0-9-]+)(?:\/\d+)?=([a-z]+)$/i);
    if (!match?.[1] || !match[2]) continue;
    const method = match[1].toLowerCase();
    if (methods.has(method)) continue;
    const props: Record<string, string> = {};
    for (const token of tokens) {
      const prop = /^([a-z0-9-]+\.[a-z0-9-]+)=(.+)$/i.exec(token);
      if (prop?.[1] && prop[2]) props[prop[1].toLowerCase()] = prop[2].replace(/^"|"$/g, "");
    }
    methods.set(method, { result: match[2].toLowerCase(), props });
  }
  return { authservId, methods };
}
// The findings from the topmost Authentication-Results header of each trusted host. Only the topmost
// counts: a sender can write a header with any authserv-id into the mail, but the trusted host adds
// its own above everything it received.
export function upstreamFindings(
  headers: readonly string[],
  authservIds: readonly string[],
): AuthenticationFindings {
  const empty: AuthenticationFindings = { spf: null, dkim: null, dmarc: null, arc: null };
  if (!authservIds.length) return empty;
  for (const header of headers) {
    const parsed = parseAuthenticationResults(header);
    if (!parsed || !authservIds.includes(parsed.authservId)) continue;
    const of = (method: string): MethodResult | null => {
      const entry = parsed.methods.get(method);
      return entry ? { result: entry.result, by: parsed.authservId } : null;
    };
    const dmarc = parsed.methods.get("dmarc");
    const arc = parsed.methods.get("arc");
    return {
      spf: of("spf"),
      dkim: of("dkim"),
      dmarc: dmarc
        ? {
            result: dmarc.result,
            by: parsed.authservId,
            policy:
              dmarc.props["policy.dmarc"] ?? dmarc.props["policy.published-domain-policy"] ?? null,
          }
        : null,
      arc: arc ? { result: arc.result, by: parsed.authservId, sealer: null } : null,
    };
  }
  return empty;
}
// An IPv4 or IPv6 address, without the network library: this module is also used in the browser.
const ipv4 = /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
export function isAddress(value: string): boolean {
  if (ipv4.test(value)) return true;
  if (!value.includes(":") || !/^[0-9a-f:.]+$/i.test(value)) return false;
  return URL.canParse(`http://[${value}]/`);
}
// The address that delivered the mail, from the topmost Received header written by one of the
// trusted hosts: "from mail.example (mail.example [192.0.2.1]) by mx.trusted", or the address in
// plain parentheses as Cloudflare writes it.
export function deliveringAddress(
  received: readonly string[],
  trusted: readonly string[],
): { ip: string; helo: string | null } | null {
  if (!trusted.length) return null;
  for (const header of received) {
    const value = header.replace(/\r?\n[ \t]+/g, " ");
    const by = /\bby\s+([^\s;()]+)/i.exec(value)?.[1]?.toLowerCase();
    if (!by || !trusted.some((host) => by === host || by.endsWith(`.${host}`))) continue;
    const from = /^\s*from\s+(.*?)\s+by\s+/i.exec(value)?.[1] ?? "";
    const candidates = [
      ...[...from.matchAll(/\[(?:IPv6:)?([0-9a-f:.]+)\]/gi)].map((match) => match[1]),
      ...[...from.matchAll(/\(([0-9a-f:.]+)\)/gi)].map((match) => match[1]),
    ].filter((entry): entry is string => !!entry);
    const ip = candidates.find((entry) => isAddress(entry));
    const helo = from.split(/\s+/)[0] ?? null;
    return ip ? { ip, helo: helo && !isAddress(helo) ? helo : null } : null;
  }
  return null;
}

// What a filter service answered: its score and the rules that matched, or why there is no answer.
export interface FilterFinding {
  score: number;
  // Rule name and score of the matched rules, as the service reports them.
  symbols: { name: string; score: number }[];
}
// The verdict of a filter service under the level of the connection. A recorded filter, and one that could
// not answer, decides nothing; a failure keeps the acknowledgement back like any check that could not run.
export function filterVerdict(
  settings: FilterSettings,
  found: FilterFinding | { failure: string },
): CheckResult | null {
  if (settings.service === "none" || settings.mode === "off") return null;
  const base = { source: settings.service, by: settings.service, mode: settings.mode };
  if ("failure" in found)
    return { ...base, verdict: "neutral", reasons: [], result: null, failure: found.failure };
  const limits = filterThresholds[settings.level];
  const level: Verdict =
    found.score >= limits.reject
      ? "reject"
      : found.score >= limits.spam
        ? "spam"
        : found.score >= limits.suspect
          ? "suspect"
          : "pass";
  const symbols = [...found.symbols]
    .filter((symbol) => symbol.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 10)
    .map((symbol) => symbol.name.slice(0, 80));
  const reasons = level === "pass" ? [] : [`spam_score_${level}`];
  return {
    ...base,
    verdict: settings.mode === "enforce" ? level : level === "pass" ? "pass" : "neutral",
    reasons,
    result: String(Math.round(found.score * 100) / 100),
    failure: null,
    score: found.score,
    symbols,
  };
}

// What the scanner found: the signature of each file that carries something (by its position in the
// mail), and a signature of the message itself that no file accounts for.
export interface MalwareFinding {
  files: { index: number; signature: string }[];
  message: string | null;
}
// ClamAV reports a file it cannot look into because it is encrypted under these names.
export const isEncryptedFinding = (signature: string) =>
  signature.startsWith("Heuristics.Encrypted.");
// The refusals that the scan gives files; `malware:` is followed by the signature.
export const malwareRefusal = (signature: string) => `malware:${signature}`.slice(0, 120);
export const scanPendingRefusal = "scan_pending";
export const encryptedRefusal = "encrypted";
// A message with a file that the scan refused or has not cleared keeps its original back: the original
// holds the file, so downloading or showing it would undo the refusal.
export const withholdsOriginal = (refusal: string | null) =>
  refusal !== null &&
  (refusal.startsWith("malware:") ||
    refusal === scanPendingRefusal ||
    refusal === encryptedRefusal);
export interface MalwareDecision {
  result: CheckResult;
  // By the position of the file in the mail.
  refusals: Map<number, string>;
}
// What the scan means for a mail. A mail that a person restored from junk is not kept out again; its
// infected files stay refused. Files that could not be scanned wait (`scan_pending`) and the mail is not
// acknowledged.
export function malwareDecision(
  settings: MalwareSettings,
  found: MalwareFinding | { failure: string },
  fileCount: number,
  restored: boolean,
): MalwareDecision | null {
  if (settings.scan === "off") return null;
  const base = { source: "clamav", by: "clamav", mode: "enforce" as const };
  const refusals = new Map<number, string>();
  if ("failure" in found) {
    for (let index = 0; index < fileCount; index += 1) refusals.set(index, scanPendingRefusal);
    return {
      result: {
        ...base,
        verdict: "neutral",
        reasons: fileCount ? [scanPendingRefusal] : [],
        result: null,
        failure: found.failure,
      },
      refusals,
    };
  }
  const infected = found.files.filter((file) => !isEncryptedFinding(file.signature));
  const encrypted = found.files.filter((file) => isEncryptedFinding(file.signature));
  for (const file of infected) refusals.set(file.index, malwareRefusal(file.signature));
  if (settings.encrypted === "strip")
    for (const file of encrypted) refusals.set(file.index, encryptedRefusal);
  // A message whose text carries a signature has nothing to strip: it is kept out like an infected one.
  const malware =
    infected.length > 0 || (found.message !== null && !isEncryptedFinding(found.message));
  const locked =
    (encrypted.length > 0 || (found.message !== null && isEncryptedFinding(found.message))) &&
    settings.encrypted !== "allow";
  const keepOut =
    malware &&
    !restored &&
    (settings.infected === "junk" || (found.message !== null && !infected.length));
  const signatures = [
    ...found.files.map((file) => file.signature),
    ...(found.message ? [found.message] : []),
  ];
  return {
    result: {
      ...base,
      verdict: keepOut ? "reject" : malware || locked ? "suspect" : "pass",
      reasons: [...(malware ? ["malware"] : []), ...(locked ? ["encrypted_attachment"] : [])],
      result: signatures[0]?.slice(0, 40) ?? "clean",
      failure: null,
      ...(signatures.length
        ? { symbols: [...new Set(signatures)].slice(0, 10).map((name) => name.slice(0, 80)) }
        : {}),
    },
    refusals,
  };
}
