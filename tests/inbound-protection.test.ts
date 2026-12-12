import { describe, expect, it } from "vitest";
import {
  acknowledgeable,
  authenticationVerdicts,
  decisiveCheck,
  defaultProtection,
  deliveringAddress,
  isAddress,
  legacyProtection,
  parseAuthenticationResults,
  protectionOf,
  upstreamFindings,
  worstVerdict,
  type AuthenticationSettings,
  type CheckResult,
} from "../src/domain/inbound-protection";

const enforce: AuthenticationSettings = {
  source: "aidesk",
  spf: "enforce",
  dkim: "enforce",
  dmarc: "enforce",
  arc: "enforce",
  trustedForwarders: [],
  authservIds: [],
  receivedBy: [],
};
const by = "aidesk";
const verdictOf = (results: CheckResult[], source: string) =>
  results.find((entry) => entry.source === source);

describe("protection settings", () => {
  it("keeps the legacy behaviour for a connection without stored protection", () => {
    expect(protectionOf({})).toEqual(legacyProtection);
    expect(protectionOf({ protection: { authentication: { spf: "maybe" } } })).toEqual(
      legacyProtection,
    );
    expect(protectionOf(null)).toEqual(legacyProtection);
  });
  it("gives every kind defaults that parse", () => {
    for (const kind of ["imap", "cloudflare", "push", "smtp"] as const) {
      const protection = defaultProtection(kind);
      expect(protectionOf({ protection })).toEqual(protection);
    }
    expect(defaultProtection("imap").authentication.spf).toBe("off");
    expect(defaultProtection("cloudflare").authentication).toMatchObject({
      source: "upstream",
      authservIds: ["mx.cloudflare.net"],
    });
    expect(defaultProtection("smtp").authentication.dmarc).toBe("enforce");
  });
});

describe("verdicts", () => {
  it("lets the worst verdict count and names the decisive check", () => {
    const results = authenticationVerdicts(enforce, {
      spf: { result: "pass", by },
      dkim: { result: "fail", by },
      dmarc: { result: "fail", by, policy: "reject" },
      arc: null,
    });
    expect(worstVerdict(results)).toBe("reject");
    expect(decisiveCheck(results)?.reasons[0]).toBe("dmarc_reject");
    expect(verdictOf(results, "dkim")?.verdict).toBe("suspect");
    expect(acknowledgeable(results)).toBe(false);
  });
  it("follows the policy of the sender's domain for a DMARC failure", () => {
    const of = (policy: string | null) =>
      verdictOf(
        authenticationVerdicts(enforce, {
          spf: null,
          dkim: null,
          dmarc: { result: "fail", by, policy },
          arc: null,
        }),
        "dmarc",
      );
    expect(of("reject")?.verdict).toBe("reject");
    expect(of("quarantine")?.verdict).toBe("spam");
    expect(of("none")?.verdict).toBe("suspect");
    expect(of(null)?.reasons).toEqual(["dmarc_fail"]);
  });
  it("changes nothing when a check is only recorded", () => {
    const results = authenticationVerdicts(
      { ...enforce, spf: "record", dkim: "record", dmarc: "record", arc: "off" },
      {
        spf: { result: "fail", by },
        dkim: { result: "fail", by },
        dmarc: { result: "fail", by, policy: "reject" },
        arc: null,
      },
    );
    expect(results.map((entry) => entry.verdict)).toEqual(["neutral", "neutral", "neutral"]);
    expect(results.map((entry) => entry.reasons[0])).toEqual([
      "dmarc_reject",
      "spf_fail",
      "dkim_fail",
    ]);
    expect(acknowledgeable(results)).toBe(true);
  });
  it("passes a clean mail and acknowledges it", () => {
    const results = authenticationVerdicts(enforce, {
      spf: { result: "pass", by },
      dkim: { result: "pass", by },
      dmarc: { result: "pass", by, policy: "reject" },
      arc: { result: "none", by, sealer: null },
    });
    expect(worstVerdict(results)).toBe("neutral");
    expect(acknowledgeable(results)).toBe(true);
  });
  it("treats a check that could not run as neutral and does not acknowledge", () => {
    const results = authenticationVerdicts(enforce, {
      spf: { result: "temperror", by },
      dkim: { result: "pass", by },
      dmarc: null,
      arc: null,
    });
    expect(verdictOf(results, "spf")).toMatchObject({ verdict: "neutral", failure: "temperror" });
    expect(verdictOf(results, "dmarc")).toMatchObject({
      verdict: "neutral",
      failure: "not_checked",
    });
    expect(acknowledgeable(results)).toBe(false);
  });
  it("excuses a failed DMARC behind a trusted forwarder's valid ARC seal", () => {
    const found = {
      spf: { result: "fail", by },
      dkim: { result: "fail", by },
      dmarc: { result: "fail", by, policy: "reject" },
      arc: { result: "pass", by, sealer: "lists.example.org" },
    };
    const trusted = authenticationVerdicts(
      { ...enforce, trustedForwarders: ["example.org"] },
      found,
    );
    expect(worstVerdict(trusted)).toBe("neutral");
    expect(verdictOf(trusted, "dmarc")?.reasons).toEqual(["dmarc_reject", "arc_trusted"]);
    // An untrusted sealer excuses nothing, and a recorded ARC check neither.
    expect(worstVerdict(authenticationVerdicts(enforce, found))).toBe("reject");
    expect(
      worstVerdict(
        authenticationVerdicts(
          { ...enforce, arc: "record", trustedForwarders: ["example.org"] },
          found,
        ),
      ),
    ).toBe("reject");
  });
  it("runs no check that is off", () => {
    expect(
      authenticationVerdicts(legacyProtection.authentication, {
        spf: { result: "fail", by },
        dkim: null,
        dmarc: null,
        arc: null,
      }),
    ).toEqual([]);
  });
});

describe("Authentication-Results", () => {
  const cloudflare =
    "mx.cloudflare.net; dkim=pass header.d=github.com header.s=pf2023 header.b=abc;" +
    " dmarc=pass header.from=github.com policy.dmarc=quarantine; spf=pass (mx.cloudflare.net: domain of" +
    " noreply@github.com designates 192.0.2.1 as permitted sender) smtp.mailfrom=noreply@github.com;" +
    " arc=none smtp.remote-ip=192.0.2.1";
  it("reads the authserv-id and the result of each method", () => {
    const parsed = parseAuthenticationResults(cloudflare);
    expect(parsed?.authservId).toBe("mx.cloudflare.net");
    expect(parsed?.methods.get("dmarc")).toEqual({
      result: "pass",
      props: { "header.from": "github.com", "policy.dmarc": "quarantine" },
    });
    expect(parsed?.methods.get("spf")?.result).toBe("pass");
    expect(parsed?.methods.get("arc")?.result).toBe("none");
  });
  it("takes only the topmost header of a trusted host", () => {
    const forged = "mx.cloudflare.net; dmarc=pass header.from=bank.example";
    const findings = upstreamFindings(
      ["mx.cloudflare.net; dmarc=fail policy.dmarc=reject header.from=bank.example", forged],
      ["mx.cloudflare.net"],
    );
    expect(findings.dmarc).toEqual({ result: "fail", by: "mx.cloudflare.net", policy: "reject" });
  });
  it("ignores headers of hosts that are not trusted", () => {
    const findings = upstreamFindings(["evil.example; dmarc=pass"], ["mx.cloudflare.net"]);
    expect(findings).toEqual({ spf: null, dkim: null, dmarc: null, arc: null });
    expect(upstreamFindings([cloudflare], [])).toEqual({
      spf: null,
      dkim: null,
      dmarc: null,
      arc: null,
    });
  });
  it("says why an upstream check found nothing", () => {
    const results = authenticationVerdicts(
      { ...enforce, source: "upstream", authservIds: ["mx.cloudflare.net"] },
      upstreamFindings([], ["mx.cloudflare.net"]),
    );
    expect(results.every((entry) => entry.failure === "no_trusted_result")).toBe(true);
  });
});

describe("delivering address", () => {
  it("reads the address from the topmost Received header of a trusted host", () => {
    const received = [
      "from out-42.smtp.github.com (192.0.2.42) by cloudflare-email.net (cloudflare) id abc for <a@example.org>; Tue, 08 Dec 2026 16:06:19 +0000",
      "from mail.forged.example ([198.51.100.7]) by cloudflare-email.net; Tue, 08 Dec 2026 16:00:00 +0000",
    ];
    expect(deliveringAddress(received, ["cloudflare-email.net"])).toEqual({
      ip: "192.0.2.42",
      helo: "out-42.smtp.github.com",
    });
  });
  it("reads bracketed and IPv6 addresses and skips untrusted hops", () => {
    const received = [
      "from inside.example (inside.example [10.0.0.5]) by internal.example.org",
      "from mx.sender.example (mx.sender.example [IPv6:2001:db8::25]) by mx.example.org (Postfix)",
    ];
    expect(deliveringAddress(received, ["example.org"])?.ip).toBe("10.0.0.5");
    expect(deliveringAddress(received, ["mx.example.org"])).toEqual({
      ip: "2001:db8::25",
      helo: "mx.sender.example",
    });
    expect(deliveringAddress(received, ["other.example"])).toBeNull();
    expect(deliveringAddress(received, [])).toBeNull();
  });
  it("tells addresses from names", () => {
    expect(isAddress("192.0.2.1")).toBe(true);
    expect(isAddress("2001:db8::1")).toBe(true);
    expect(isAddress("256.1.1.1")).toBe(false);
    expect(isAddress("mail.example")).toBe(false);
  });
});
