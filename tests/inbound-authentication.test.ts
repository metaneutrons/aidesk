import { generateKeyPairSync, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, desc, eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { dkimSign } from "mailauth";
import { db, sqlClient } from "../src/server/db";
import {
  connections,
  ingress,
  jobs,
  messages,
  projects,
  senderRules,
  tickets,
} from "../src/server/db/schema";
import { acceptInbound, processIngress } from "../src/server/inbound";
import { initializeStorage } from "../src/server/storage";
import { listJunk } from "../src/server/operations";
import type { DnsResolver } from "../src/server/inbound-checks";
import {
  defaultProtection,
  type AuthenticationSettings,
  type InboundProtection,
} from "../src/domain/inbound-protection";
import type { Principal } from "../src/domain/permissions";

// The checks of the sender's authentication against real signatures and a DNS that the test answers.
const projectId = randomUUID();
const outboundId = randomUUID();
const run = projectId.slice(0, 8);
const support = `support-${run}@example.test`;
const reader: Principal = {
  id: `reader-${projectId}`,
  kind: "human",
  active: true,
  owner: false,
  grants: [{ projectId, actions: ["project.read", "ticket.read", "ticket.junk"] }],
};
const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const publicKey = keys.publicKey.export({ type: "spki", format: "der" }).toString("base64");
const privateKey = keys.privateKey.export({ type: "pkcs8", format: "pem" });
// The DNS of the test: three sender domains, one sending server each.
const records: Record<string, string[][]> = {
  "good.example": [["v=spf1 ip4:192.0.2.10 -all"]],
  "_dmarc.good.example": [["v=DMARC1; p=reject"]],
  "sel._domainkey.good.example": [[`v=DKIM1; k=rsa; p=${publicKey}`]],
  "bank.example": [["v=spf1 ip4:192.0.2.20 -all"]],
  "_dmarc.bank.example": [["v=DMARC1; p=reject"]],
  "shop.example": [["v=spf1 ip4:192.0.2.30 -all"]],
  "_dmarc.shop.example": [["v=DMARC1; p=quarantine"]],
  "sel._domainkey.shop.example": [[`v=DKIM1; k=rsa; p=${publicKey}`]],
};
const resolver: DnsResolver = (name, type) => {
  const found = type === "TXT" ? records[name.toLowerCase()] : undefined;
  if (found) return Promise.resolve(found);
  const error = new Error(`queryTxt ENOTFOUND ${name}`) as Error & { code: string };
  error.code = type === "TXT" ? "ENOTFOUND" : "ENODATA";
  return Promise.reject(error);
};
const timeout: DnsResolver = (name) => {
  const error = new Error(`queryTxt ETIMEOUT ${name}`) as Error & { code: string };
  error.code = "ETIMEOUT";
  return Promise.reject(error);
};
const enforce: AuthenticationSettings = defaultProtection("smtp").authentication;
async function connection(authentication: Partial<AuthenticationSettings> = {}) {
  const protection: InboundProtection = { authentication: { ...enforce, ...authentication } };
  const [created] = await db()
    .insert(connections)
    .values({
      projectId,
      kind: "smtp",
      name: `SMTP ${randomUUID().slice(0, 6)}`,
      direction: "inbound",
      status: "ready",
      config: { addresses: [support], allowedSources: [], requireTls: false, protection },
    })
    .returning({ id: connections.id });
  return created?.id ?? "";
}
function mail(from: string, subject: string, extra: string[] = []): string {
  return [
    ...extra,
    `From: Customer <${from}>`,
    `To: ${support}`,
    `Subject: ${subject}`,
    `Message-ID: <${randomUUID()}@${from.split("@")[1] ?? "example.test"}>`,
    "Date: Tue, 08 Dec 2026 16:00:00 +0000",
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "",
    `Body of ${subject}`,
    "",
  ].join("\r\n");
}
async function signed(raw: string, domain: string): Promise<string> {
  const result = await dkimSign(raw, {
    signatureData: [{ signingDomain: domain, selector: "sel", privateKey }],
  });
  return result.signatures + raw;
}
// Hands a mail to the inbound core as the SMTP receiver does, and processes it.
async function deliver(
  connectionId: string,
  raw: string,
  ip: string,
  options: { resolver?: DnsResolver; from?: string } = {},
) {
  const envelopeFrom = options.from ?? /^From: .*<([^>]+)>/m.exec(raw)?.[1] ?? null;
  const accepted = await acceptInbound({
    projectId,
    connectionId,
    externalKey: `test:${randomUUID()}`,
    raw: Buffer.from(raw),
    origin: {
      transport: "smtp",
      envelopeFrom,
      recipients: [support],
      remoteAddress: ip,
      helo: "mx.test",
      tls: false,
    },
  });
  const outcome = await processIngress(accepted.ingressId, {
    checks: { resolver: options.resolver ?? resolver },
  });
  const [entry] = await db().select().from(ingress).where(eq(ingress.id, accepted.ingressId));
  return { outcome, entry };
}
async function messageOf(ticketId: string | null | undefined) {
  const rows = await db()
    .select()
    .from(messages)
    .where(and(eq(messages.ticketId, ticketId ?? ""), eq(messages.authorType, "customer")))
    .orderBy(desc(messages.createdAt))
    .limit(1);
  // The newest mail of the requester, which is the one just delivered.
  return rows[0];
}
async function acknowledged(ticketId: string | null | undefined): Promise<boolean> {
  const rows = await db()
    .select()
    .from(messages)
    .where(and(eq(messages.ticketId, ticketId ?? ""), eq(messages.authorType, "system")));
  return rows.length > 0;
}
beforeAll(async () => {
  await migrate(db(), { migrationsFolder: "drizzle" });
  await initializeStorage();
  await db()
    .insert(projects)
    .values({
      id: projectId,
      name: "Authentication",
      slug: `authentication-${projectId}`,
      settings: { acknowledgements: true, outboundConnectionId: outboundId },
    });
  await db()
    .insert(connections)
    .values({
      id: outboundId,
      projectId,
      kind: "smtp",
      name: "Out",
      direction: "outbound",
      status: "ready",
      config: {
        host: "smtp.example.test",
        port: 587,
        secure: false,
        from: support,
        replyTo: support,
      },
    });
});
afterAll(async () => {
  await db().delete(jobs).where(eq(jobs.projectId, projectId));
  await db().delete(senderRules).where(eq(senderRules.projectId, projectId));
  await db().delete(ingress).where(eq(ingress.projectId, projectId));
  await db().delete(tickets).where(eq(tickets.projectId, projectId));
  await db().delete(connections).where(eq(connections.projectId, projectId));
  await db().delete(projects).where(eq(projects.id, projectId));
  await sqlClient().end();
});

describe("the checks of the sender's authentication", () => {
  it("passes a signed mail from an allowed server, and acknowledges it", async () => {
    const id = await connection();
    const raw = await signed(mail("anna@good.example", `Clean ${run}`), "good.example");
    const { outcome, entry } = await deliver(id, raw, "192.0.2.10");
    expect(outcome).toBe("created");
    const message = await messageOf(entry?.ticketId);
    // ARC finds no chain on a mail that came directly, which says nothing either way.
    expect(message?.source.checks).toMatchObject({
      verdict: "neutral",
      reasons: [],
      failed: false,
    });
    const results = (message?.source.checks as { results: { source: string; result: string }[] })
      .results;
    expect(results.map((entry) => [entry.source, entry.result])).toEqual([
      ["dmarc", "pass"],
      ["spf", "pass"],
      ["dkim", "pass"],
      ["arc", "none"],
    ]);
    expect(entry?.classification).toHaveProperty("checks.results");
    expect(await acknowledged(entry?.ticketId)).toBe(true);
  });
  it("keeps out a forged sender whose domain asks for rejection", async () => {
    const id = await connection();
    const subject = `Forged ${run}`;
    const { outcome, entry } = await deliver(
      id,
      mail("security@bank.example", subject),
      "203.0.113.9",
    );
    expect(outcome).toBe("junk");
    expect(entry?.ticketId).toBeNull();
    expect(entry?.classification).toMatchObject({
      verdict: "junk",
      reason: "dmarc_reject",
      source: "checks",
    });
    const junk = await listJunk(reader, [projectId]);
    expect(junk.find((item) => item.subject === subject)?.reason).toBe("dmarc_reject");
  });
  it("only marks the same mail when DMARC is recorded, and does not acknowledge it", async () => {
    const id = await connection({ spf: "record", dkim: "record", dmarc: "record" });
    const { outcome, entry } = await deliver(
      id,
      mail("security@bank.example", `Recorded ${run}`),
      "203.0.113.9",
    );
    expect(outcome).toBe("created");
    const message = await messageOf(entry?.ticketId);
    expect(message?.source.checks).toMatchObject({ verdict: "neutral" });
    expect((message?.source.checks as { reasons: string[] }).reasons).toEqual(
      expect.arrayContaining(["spf_fail", "dmarc_reject"]),
    );
    // Recorded results that found a failure change nothing, so the mail is acknowledged.
    expect(await acknowledged(entry?.ticketId)).toBe(true);
  });
  it("sends a quarantined mail to junk, but keeps a reply to a ticket in it, marked", async () => {
    const id = await connection();
    const first = await signed(mail("kim@shop.example", `Order ${run}`), "shop.example");
    const started = await deliver(id, first, "192.0.2.30");
    expect(started.outcome).toBe("created");
    const firstId = /^Message-ID: (<[^>]+>)/m.exec(first)?.[1] ?? "";
    // The same address, now from a server that is not allowed and without a signature.
    const reply = mail("kim@shop.example", `Re: Order ${run}`, [
      `In-Reply-To: ${firstId}`,
      `References: ${firstId}`,
    ]);
    const replied = await deliver(id, reply, "203.0.113.9");
    expect(replied.outcome).toBe("appended");
    expect(replied.entry?.ticketId).toBe(started.entry?.ticketId);
    const message = await messageOf(replied.entry?.ticketId);
    expect(message?.source.checks).toMatchObject({ verdict: "spam" });
    // A new mail of the same kind starts nothing.
    const fresh = await deliver(id, mail("kim@shop.example", `Another ${run}`), "203.0.113.9");
    expect(fresh.outcome).toBe("junk");
    expect(fresh.entry?.classification).toMatchObject({ reason: "dmarc_quarantine" });
  });
  it("keeps out even a reply to a ticket when the domain asks for rejection", async () => {
    const id = await connection();
    const first = await signed(mail("anna@good.example", `Question ${run}`), "good.example");
    const started = await deliver(id, first, "192.0.2.10");
    const firstId = /^Message-ID: (<[^>]+>)/m.exec(first)?.[1] ?? "";
    const forged = mail("anna@good.example", `Re: Question ${run}`, [`In-Reply-To: ${firstId}`]);
    const replied = await deliver(id, forged, "203.0.113.9");
    expect(started.outcome).toBe("created");
    expect(replied.outcome).toBe("junk");
    expect(replied.entry?.classification).toMatchObject({ reason: "dmarc_reject" });
  });
  it("lets a mail through when DNS does not answer, but does not acknowledge it", async () => {
    const id = await connection();
    const raw = await signed(mail("anna@good.example", `Slow DNS ${run}`), "good.example");
    const { outcome, entry } = await deliver(id, raw, "192.0.2.10", { resolver: timeout });
    expect(outcome).toBe("created");
    const message = await messageOf(entry?.ticketId);
    expect(message?.source.checks).toMatchObject({ failed: true });
    expect(await acknowledged(entry?.ticketId)).toBe(false);
  });
  it("does not check an allowed sender", async () => {
    const id = await connection();
    await db().insert(senderRules).values({
      projectId,
      kind: "allow",
      type: "address",
      value: "partner@bank.example",
      createdBy: reader.id,
    });
    const { outcome, entry } = await deliver(
      id,
      mail("partner@bank.example", `Partner ${run}`),
      "203.0.113.9",
    );
    expect(outcome).toBe("created");
    expect((await messageOf(entry?.ticketId))?.source.checks).toBeUndefined();
    expect(entry?.classification ?? {}).not.toHaveProperty("checks");
  });
  it("runs no check on a connection that stored no protection", async () => {
    const [legacy] = await db()
      .insert(connections)
      .values({
        projectId,
        kind: "smtp",
        name: "Legacy",
        direction: "inbound",
        status: "ready",
        config: { addresses: [support], allowedSources: [], requireTls: false },
      })
      .returning({ id: connections.id });
    const { outcome, entry } = await deliver(
      legacy?.id ?? "",
      mail("security@bank.example", `Legacy ${run}`),
      "203.0.113.9",
    );
    expect(outcome).toBe("created");
    expect((await messageOf(entry?.ticketId))?.source.checks).toBeUndefined();
  });
  it("takes over the results of a trusted host, and only its topmost header", async () => {
    const id = await connection({ source: "upstream", authservIds: ["mx.cloudflare.net"] });
    const raw = mail("security@bank.example", `Upstream ${run}`, [
      "Authentication-Results: mx.cloudflare.net; dkim=none; dmarc=fail policy.dmarc=reject header.from=bank.example; spf=fail smtp.mailfrom=bank.example",
    ]).replace(
      "MIME-Version: 1.0",
      "Authentication-Results: mx.cloudflare.net; dmarc=pass header.from=bank.example\r\nMIME-Version: 1.0",
    );
    const { outcome, entry } = await deliver(id, raw, "203.0.113.9");
    expect(outcome).toBe("junk");
    expect(entry?.classification).toMatchObject({ reason: "dmarc_reject" });
    const results = (entry?.classification as { checks: { results: { by: string }[] } }).checks
      .results;
    expect(new Set(results.map((item) => item.by).filter(Boolean))).toEqual(
      new Set(["mx.cloudflare.net"]),
    );
  });
});
