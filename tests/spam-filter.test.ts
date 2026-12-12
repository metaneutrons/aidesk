import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { db, sqlClient } from "../src/server/db";
import {
  audit,
  connections,
  ingress,
  jobs,
  messages,
  projects,
  tickets,
} from "../src/server/db/schema";
import { acceptInbound, processIngress } from "../src/server/inbound";
import { initializeStorage } from "../src/server/storage";
import { resetEnv } from "../src/server/env";
import {
  listJunk,
  moveTicketToJunk,
  restoreJunkMail,
  restoreTicket,
} from "../src/server/operations";
import { checkWithFilter, learnFilter, pingFilter } from "../src/server/spam-filter";
import { filterLearnJobType, runFilterLearning } from "../src/server/filter-learning";
import {
  defaultProtection,
  filterVerdict,
  noFilter,
  type FilterSettings,
} from "../src/domain/inbound-protection";
import type { Principal } from "../src/domain/permissions";

// The filter service (Rspamd) through a fetch that the test answers: what aidesk sends, how it weighs the
// score, what a failure does, and what the decisions in the desk teach it.
const projectId = randomUUID();
const outboundId = randomUUID();
const run = projectId.slice(0, 8);
const support = `filter-${run}@example.test`;
const url = "http://rspamd.test:11334";
const person: Principal = {
  id: `person-${projectId}`,
  kind: "human",
  active: true,
  owner: false,
  grants: [{ projectId, actions: ["project.read", "ticket.read", "ticket.junk"] }],
};
const enforced: FilterSettings = {
  service: "rspamd",
  mode: "enforce",
  level: "standard",
  learn: true,
};
interface Call {
  url: string;
  headers: Record<string, string>;
  body: string;
}
// A service that answers every check with the given score (or status), and records what it was sent.
function service(answer: { score?: number; status?: number; error?: Error } = {}) {
  const calls: Call[] = [];
  const fetch = ((target: string | URL | Request, init?: RequestInit) => {
    const address =
      typeof target === "string" ? target : target instanceof URL ? target.href : target.url;
    const headers = Object.fromEntries(
      Object.entries((init?.headers ?? {}) as Record<string, string>).map(([key, value]) => [
        key.toLowerCase(),
        value,
      ]),
    );
    const body = init?.body ? Buffer.from(init.body as Uint8Array).toString("utf8") : "";
    calls.push({ url: address, headers, body });
    if (answer.error) return Promise.reject(answer.error);
    const status = answer.status ?? 200;
    const json = address.endsWith("/checkv2")
      ? {
          score: answer.score ?? 0,
          required_score: 15,
          action: "no action",
          symbols: {
            BAYES_SPAM: { score: 5.1, description: "" },
            R_DKIM_NA: { score: 0, description: "" },
            ONCE_RECEIVED: { score: 0.1, description: "" },
            DMARC_POLICY_ALLOW: { score: -0.5, description: "" },
          },
        }
      : { success: true };
    return Promise.resolve(new Response(status === 200 ? JSON.stringify(json) : "{}", { status }));
  }) as typeof globalThis.fetch;
  return { calls, fetch };
}
function mail(from: string, subject: string): string {
  return [
    `From: Customer <${from}>`,
    `To: ${support}`,
    `Subject: ${subject}`,
    `Message-ID: <${randomUUID()}@example.org>`,
    "Date: Sat, 12 Dec 2026 16:00:00 +0000",
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "",
    `Body of ${subject}`,
    "",
  ].join("\r\n");
}
async function connection(filter: FilterSettings | null = enforced) {
  const authentication = { ...defaultProtection("smtp").authentication };
  for (const method of ["spf", "dkim", "dmarc", "arc"] as const) authentication[method] = "off";
  const [created] = await db()
    .insert(connections)
    .values({
      projectId,
      kind: "smtp",
      name: `SMTP ${randomUUID().slice(0, 6)}`,
      direction: "inbound",
      status: "ready",
      config: {
        addresses: [support],
        allowedSources: [],
        requireTls: false,
        protection: { authentication, ...(filter ? { filter } : {}) },
      },
    })
    .returning({ id: connections.id });
  return created?.id ?? "";
}
async function deliver(connectionId: string, raw: string, fetch: typeof globalThis.fetch) {
  const accepted = await acceptInbound({
    projectId,
    connectionId,
    externalKey: `test:${randomUUID()}`,
    raw: Buffer.from(raw),
    origin: {
      transport: "smtp",
      envelopeFrom: "kim@example.org",
      recipients: [support],
      remoteAddress: "198.51.100.7",
      helo: "mx.example.org",
      tls: true,
    },
  });
  const outcome = await processIngress(accepted.ingressId, { checks: { filter: { fetch } } });
  const [entry] = await db().select().from(ingress).where(eq(ingress.id, accepted.ingressId));
  return { outcome, entry };
}
async function learnJobs(ingressId: string) {
  return (
    await db()
      .select()
      .from(jobs)
      .where(and(eq(jobs.projectId, projectId), eq(jobs.type, filterLearnJobType)))
  ).filter((job) => (job.payload as { ingressId?: string }).ingressId === ingressId);
}
beforeAll(async () => {
  await migrate(db(), { migrationsFolder: "drizzle" });
  await initializeStorage();
  await db()
    .insert(projects)
    .values({
      id: projectId,
      name: "Filter",
      slug: `filter-${projectId}`,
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
beforeEach(() => {
  vi.stubEnv("RSPAMD_URL", `${url}/`);
  vi.stubEnv("RSPAMD_PASSWORD", "filter-password");
  resetEnv();
});
afterEach(() => {
  vi.unstubAllEnvs();
  resetEnv();
});
afterAll(async () => {
  await db().delete(jobs).where(eq(jobs.projectId, projectId));
  await db().delete(audit).where(eq(audit.projectId, projectId));
  await db().delete(ingress).where(eq(ingress.projectId, projectId));
  await db().delete(tickets).where(eq(tickets.projectId, projectId));
  await db().delete(connections).where(eq(connections.projectId, projectId));
  await db().delete(projects).where(eq(projects.id, projectId));
  await sqlClient().end();
});

describe("the verdict of a filter service", () => {
  const found = (score: number) => ({
    score,
    symbols: [
      { name: "ONCE_RECEIVED", score: 0.1 },
      { name: "BAYES_SPAM", score: 5.1 },
      { name: "DMARC_POLICY_ALLOW", score: -0.5 },
    ],
  });
  it("weighs the score by the level of the connection", () => {
    const at = (score: number, level: FilterSettings["level"] = "standard") =>
      filterVerdict({ ...enforced, level }, found(score))?.verdict;
    expect([at(3.9), at(4), at(6), at(15)]).toEqual(["pass", "suspect", "spam", "reject"]);
    expect([at(5.9, "lenient"), at(6, "lenient"), at(10, "lenient"), at(20, "lenient")]).toEqual([
      "pass",
      "suspect",
      "spam",
      "reject",
    ]);
    expect([at(2.9, "strict"), at(3, "strict"), at(5, "strict"), at(10, "strict")]).toEqual([
      "pass",
      "suspect",
      "spam",
      "reject",
    ]);
  });
  it("names the strongest rules that counted for spam, and the score", () => {
    expect(filterVerdict(enforced, found(7.25))).toEqual({
      source: "rspamd",
      by: "rspamd",
      mode: "enforce",
      verdict: "spam",
      reasons: ["spam_score_spam"],
      result: "7.25",
      failure: null,
      score: 7.25,
      symbols: ["BAYES_SPAM", "ONCE_RECEIVED"],
    });
  });
  it("only records when recording, decides nothing when off, and keeps a failure neutral", () => {
    expect(filterVerdict({ ...enforced, mode: "record" }, found(30))).toMatchObject({
      verdict: "neutral",
      reasons: ["spam_score_reject"],
    });
    expect(filterVerdict({ ...enforced, mode: "record" }, found(1))?.verdict).toBe("pass");
    expect(filterVerdict({ ...enforced, mode: "off" }, found(30))).toBeNull();
    expect(filterVerdict(noFilter, found(30))).toBeNull();
    expect(filterVerdict(enforced, { failure: "filter_timeout" })).toMatchObject({
      verdict: "neutral",
      failure: "filter_timeout",
      result: null,
    });
  });
});

describe("the client of the filter service", () => {
  it("hands over the delivery and the project, with the password, and reads the answer", async () => {
    const { calls, fetch } = service({ score: 7 });
    const found = await checkWithFilter(
      Buffer.from("Subject: x\r\n\r\nbody\r\n"),
      projectId,
      {
        ip: "198.51.100.7",
        helo: "mx.example.org",
        envelopeFrom: "kim@example.org",
        recipients: [support, "other@example.test"],
      },
      { fetch },
    );
    expect(found).toEqual({
      score: 7,
      symbols: [
        { name: "BAYES_SPAM", score: 5.1 },
        { name: "R_DKIM_NA", score: 0 },
        { name: "ONCE_RECEIVED", score: 0.1 },
        { name: "DMARC_POLICY_ALLOW", score: -0.5 },
      ],
    });
    expect(calls[0]?.url).toBe(`${url}/checkv2`);
    expect(calls[0]?.headers).toEqual({
      "deliver-to": projectId,
      password: "filter-password",
      ip: "198.51.100.7",
      helo: "mx.example.org",
      from: "kim@example.org",
      rcpt: support,
    });
    expect(calls[0]?.body).toContain("body");
  });
  it("names why there is no answer", async () => {
    const raw = Buffer.from("x");
    const delivery = { ip: null, helo: null, envelopeFrom: null, recipients: [] };
    const timeout = Object.assign(new Error("timed out"), { name: "TimeoutError" });
    expect(await checkWithFilter(raw, projectId, delivery, service({ error: timeout }))).toEqual({
      failure: "filter_timeout",
    });
    expect(
      await checkWithFilter(
        raw,
        projectId,
        delivery,
        service({ error: new TypeError("fetch failed") }),
      ),
    ).toEqual({ failure: "filter_unreachable" });
    expect(await checkWithFilter(raw, projectId, delivery, service({ status: 401 }))).toEqual({
      failure: "filter_refused",
    });
    expect(await checkWithFilter(raw, projectId, delivery, service({ status: 500 }))).toEqual({
      failure: "filter_error",
    });
    // No HELO or sender is sent that the channel does not know.
    const { calls, fetch } = service();
    await checkWithFilter(raw, projectId, delivery, { fetch });
    // Without the address, Rspamd is told to leave out the checks of the sending host.
    expect(calls[0]?.headers).toEqual({
      "deliver-to": projectId,
      password: "filter-password",
      "settings-id": "aidesk-unknown-ip",
    });
    vi.stubEnv("RSPAMD_URL", "");
    resetEnv();
    expect(await checkWithFilter(raw, projectId, delivery, { fetch })).toEqual({
      failure: "filter_not_configured",
    });
    await expect(pingFilter({ fetch })).rejects.toMatchObject({ code: "filter_not_configured" });
  });
  it("learns per project, takes a repeated lesson, and stops at a refusal", async () => {
    const raw = Buffer.from("x");
    const learned = service();
    expect(await learnFilter(raw, projectId, "spam", learned)).toBe("learned");
    expect(learned.calls[0]).toMatchObject({
      url: `${url}/learnspam`,
      headers: { "deliver-to": projectId, password: "filter-password" },
    });
    expect(await learnFilter(raw, projectId, "ham", service({ status: 208 }))).toBe("known");
    await expect(learnFilter(raw, projectId, "ham", service({ status: 403 }))).rejects.toThrow(
      "filter_refused",
    );
    await expect(learnFilter(raw, projectId, "ham", service({ status: 503 }))).rejects.toThrow(
      "filter_error",
    );
    await expect(
      learnFilter(raw, projectId, "ham", service({ error: new TypeError("fetch failed") })),
    ).rejects.toThrow("filter_unreachable");
  });
});

describe("a connection that uses the filter service", () => {
  it("keeps clear spam out, names the reason, and never asks for a connection without it", async () => {
    const id = await connection();
    const spam = service({ score: 16 });
    const { outcome, entry } = await deliver(
      id,
      mail("kim@example.org", `Prize ${run}`),
      spam.fetch,
    );
    expect(outcome).toBe("junk");
    expect(entry?.classification).toMatchObject({ reason: "spam_score_reject", source: "checks" });
    const listed = (await listJunk(person)).find((item) => item.id === entry?.id);
    expect(listed?.reason).toBe("spam_score_reject");
    const none = service({ score: 16 });
    const plain = await connection(null);
    expect(
      (await deliver(plain, mail("kim@example.org", `Plain ${run}`), none.fetch)).outcome,
    ).toBe("created");
    expect(none.calls).toHaveLength(0);
  });
  it("marks a suspicious mail, keeps it from the acknowledgement, and shows the rules", async () => {
    const id = await connection();
    const { outcome, entry } = await deliver(
      id,
      mail("kim@example.org", `Maybe ${run}`),
      service({ score: 4.5 }).fetch,
    );
    expect(outcome).toBe("created");
    const [message] = await db()
      .select()
      .from(messages)
      .where(eq(messages.ticketId, entry?.ticketId ?? ""));
    expect(message?.source.checks).toMatchObject({
      verdict: "suspect",
      reasons: ["spam_score_suspect"],
      results: [{ source: "rspamd", score: 4.5, symbols: ["BAYES_SPAM", "ONCE_RECEIVED"] }],
    });
    const system = await db()
      .select()
      .from(messages)
      .where(and(eq(messages.ticketId, entry?.ticketId ?? ""), eq(messages.authorType, "system")));
    expect(system).toHaveLength(0);
  });
  it("lets a mail through when the service is away, but does not acknowledge it", async () => {
    const id = await connection();
    const { outcome, entry } = await deliver(
      id,
      mail("kim@example.org", `Away ${run}`),
      service({ error: new TypeError("fetch failed") }).fetch,
    );
    expect(outcome).toBe("created");
    expect(entry?.classification).toMatchObject({
      checks: {
        results: [{ source: "rspamd", verdict: "neutral", failure: "filter_unreachable" }],
      },
    });
    const system = await db()
      .select()
      .from(messages)
      .where(and(eq(messages.ticketId, entry?.ticketId ?? ""), eq(messages.authorType, "system")));
    expect(system).toHaveLength(0);
  });
});

describe("learning from the decisions in the desk", () => {
  it("reports a restored mail as not spam, and a ticket moved to junk as spam and back", async () => {
    const id = await connection();
    const kept = await deliver(
      id,
      mail("kim@example.org", `Kept ${run}`),
      service({ score: 16 }).fetch,
    );
    expect(kept.outcome).toBe("junk");
    await restoreJunkMail(person, kept.entry?.id ?? "");
    const [restored] = await learnJobs(kept.entry?.id ?? "");
    expect(restored?.payload).toEqual({ ingressId: kept.entry?.id, verdict: "ham" });
    const ham = service();
    expect(await runFilterLearning(restored?.payload, { fetch: ham.fetch })).toBe("learned");
    expect(ham.calls[0]?.url).toBe(`${url}/learnham`);
    expect(ham.calls[0]?.headers["deliver-to"]).toBe(projectId);

    const ticket = await deliver(
      id,
      mail("kim@example.org", `Ticket ${run}`),
      service({ score: 1 }).fetch,
    );
    expect(ticket.outcome).toBe("created");
    await moveTicketToJunk(person, ticket.entry?.ticketId ?? "");
    await restoreTicket(person, ticket.entry?.ticketId ?? "");
    const lessons = await learnJobs(ticket.entry?.id ?? "");
    expect(lessons.map((job) => (job.payload as { verdict: string }).verdict).sort()).toEqual([
      "ham",
      "spam",
    ]);
  });
  it("teaches nothing about a mail that no filter judged, or when learning is off", async () => {
    const plain = await connection(null);
    const unchecked = await deliver(
      plain,
      mail("kim@example.org", `Unchecked ${run}`),
      service().fetch,
    );
    await moveTicketToJunk(person, unchecked.entry?.ticketId ?? "");
    expect(await learnJobs(unchecked.entry?.id ?? "")).toHaveLength(0);
    // A filter that could not answer judged nothing either.
    const id = await connection();
    const away = await deliver(
      id,
      mail("kim@example.org", `Not judged ${run}`),
      service({ error: new TypeError("fetch failed") }).fetch,
    );
    await moveTicketToJunk(person, away.entry?.ticketId ?? "");
    expect(await learnJobs(away.entry?.id ?? "")).toHaveLength(0);
    // Learning switched off after the mail came in: the job runs and teaches nothing.
    const quiet = await connection({ ...enforced, learn: false });
    const judged = await deliver(
      quiet,
      mail("kim@example.org", `Quiet ${run}`),
      service({ score: 1 }).fetch,
    );
    await moveTicketToJunk(person, judged.entry?.ticketId ?? "");
    const [job] = await learnJobs(judged.entry?.id ?? "");
    const none = service();
    expect(await runFilterLearning(job?.payload, { fetch: none.fetch })).toBe("skipped");
    expect(none.calls).toHaveLength(0);
  });
});
