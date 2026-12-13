import { describe, expect, it } from "vitest";
import {
  actions,
  allowedProjectIds,
  isAction,
  permits,
  type Principal,
} from "../src/domain/permissions";
import { messagesFor } from "../src/i18n/catalogs";
import { locales, effectiveLocale, negotiateLocale, resolveLocale } from "../src/domain/locale";
import { responseAge, responseState } from "../src/domain/response-clock";
import { seal, unseal } from "../src/server/crypto";
import { markdownHtml } from "../src/server/markdown";
import { renderEmail } from "../src/server/email";
import {
  isMailjetReference,
  isMessageId,
  mailjetProviderId,
  normalizeSubject,
  threadHeaders,
} from "../src/domain/threading";
import { extractReply } from "../src/domain/extraction";
import { operatorRoles, roleOf, tokenRoles, within } from "../src/domain/roles";
import { DomainError } from "../src/server/errors";
import english from "../src/i18n/en.json";
import { validateCatalog } from "../src/domain/catalogs";
import {
  safeReturnTo,
  settingsFromPath,
  settingsPath,
  ticketIdFromPath,
  ticketUrl,
} from "../src/domain/navigation";
describe("login destinations", () => {
  it("preserves local ticket links and rejects external, malformed or non-string targets", () => {
    expect(safeReturnTo("/?ticket=123#reply")).toBe("/?ticket=123#reply");
    expect(safeReturnTo("/tickets/123?status=open#reply")).toBe("/tickets/123?status=open#reply");
    for (const value of [
      undefined,
      ["/"],
      "https://evil.test",
      "//evil.test",
      "/\\evil.test",
      "//[invalid",
    ])
      expect(safeReturnTo(value)).toBe("/");
  });

  it("builds canonical ticket links while retaining other query state", () => {
    expect(
      ticketUrl("123", {
        ticket: "old-selector",
        settings: "profile",
        project: "settings-project",
        filter: ["open", "waiting"],
        protocol: "v1",
      }),
    ).toBe("/tickets/123?filter=open&filter=waiting&protocol=v1");
    expect(ticketUrl("123", { project: "standalone", filter: "open" })).toBe(
      "/tickets/123?project=standalone&filter=open",
    );
  });

  it("reads one encoded ticket segment from a canonical path", () => {
    expect(ticketIdFromPath("/tickets/123")).toBe("123");
    expect(ticketIdFromPath("/tickets/a%20b/")).toBe("a b");
    for (const path of [
      "/",
      "/tickets",
      "/tickets/",
      "/tickets/a/b",
      "/tickets/%2F",
      "/tickets/%3F",
      "/tickets/%23",
      "/tickets/%5C",
    ])
      expect(ticketIdFromPath(path)).toBeNull();
  });
});
describe("settings addresses", () => {
  it("gives every place of the settings and the account a path without a query, and reads it back", () => {
    const places: [string, string | null, string][] = [
      ["", null, "/settings"],
      ["keys", null, "/settings/keys"],
      ["projects", null, "/settings/projects"],
      ["general", "p-1", "/settings/projects/p-1/general"],
      ["account", null, "/account"],
      ["security", null, "/account/security"],
      ["notifications", "p-1", "/account/notifications"],
    ];
    for (const [named, project, path] of places) {
      expect(settingsPath(named, project)).toBe(path);
      expect(settingsFromPath(path)).toEqual({
        named,
        project: path.startsWith("/settings/projects/") ? project : null,
      });
    }
    expect(settingsFromPath("/settings/")).toEqual({ named: "", project: null });
    expect(settingsPath("a b")).toBe("/settings/a%20b");
  });

  it("is not a settings place for other paths or ones that do not fit", () => {
    for (const path of [
      "/",
      "/tickets/1",
      "/settings/a/b",
      "/settings/projects/p/general/x",
      "/account/keys",
      "/account/security/x",
      "/settings/%E0%A4%A",
    ])
      expect(settingsFromPath(path)).toBeNull();
  });
});

describe("project authorization", () => {
  const owner: Principal = {
    id: "owner",
    kind: "human",
    active: true,
    owner: true,
    grants: [
      { projectId: "a", actions: ["project.read", "ticket.read"] },
      { projectId: "a", actions: ["project.read"] },
      { projectId: "b", actions: ["ticket.reply"] },
    ],
  };
  it("requires the actual project/action grant even for an owner", () => {
    expect(permits(owner, "a", "ticket.read")).toBe(true);
    expect(permits(owner, "a", "ticket.reply")).toBe(false);
    expect(permits(owner, "hidden", "project.read")).toBe(false);
    expect(allowedProjectIds(owner)).toEqual(["a"]);
    expect(allowedProjectIds(owner, "ticket.reply")).toEqual(["b"]);
  });
  it("revokes discovery and every action for inactive people and agents", () => {
    for (const kind of ["human", "agent"] as const) {
      expect(permits({ ...owner, kind, active: false }, "a", "ticket.read")).toBe(false);
      expect(allowedProjectIds({ ...owner, kind, active: false })).toEqual([]);
    }
    expect(actions.every(isAction)).toBe(true);
    expect(isAction("ticket.destroy")).toBe(false);
  });
});
describe("response obligations", () => {
  const receivedAt = new Date("2026-01-01T00:00:00Z");
  const cycle = { receivedAt, answeredAt: null };
  it("uses the trusted receipt through warning and overdue boundaries", () => {
    expect(responseState(cycle, new Date("2026-01-01T03:59:59Z"))).toBe("pending");
    expect(responseState(cycle, new Date("2026-01-01T04:00:00Z"))).toBe("warning");
    expect(responseState(cycle, new Date("2026-01-02T00:00:00Z"))).toBe("overdue");
    expect(responseState(cycle, new Date("2026-01-01T02:00:00Z"), 1, 2)).toBe("overdue");
  });
  it("clamps clock skew and finishes only with an answer", () => {
    expect(responseAge(cycle, new Date("2025-12-31"))).toBe(0);
    const answered = { ...cycle, answeredAt: new Date("2026-01-01T01:00:00Z") };
    expect(responseAge(answered, receivedAt)).toBeNull();
    expect(responseState(answered, receivedAt)).toBe("answered");
  });
});
describe("locale negotiation", () => {
  it("selects supported languages by preference and quality", () => {
    expect(negotiateLocale("fr, de-DE;q=0.8, en;q=0.4")).toBe("fr");
    expect(negotiateLocale("en;q=0.5,de;q=0.9")).toBe("de");
    expect(negotiateLocale("en,de")).toBe("en");
    expect(negotiateLocale("de;q=0,en;q=0.9")).toBe("en");
    expect(negotiateLocale("de;q=NaN,en;q=2")).toBe("en");
    expect(negotiateLocale(null)).toBe("en");
    expect(negotiateLocale("")).toBe("en");
    expect(negotiateLocale("de-DE;foo=bar;q=0.7")).toBe("de");
    expect(resolveLocale("DE_at")).toBe("de");
    expect(resolveLocale("fr")).toBe("fr");
    expect(resolveLocale(undefined)).toBe("en");
  });
  it("prefers a stored choice and otherwise follows the browser", () => {
    expect(effectiveLocale(null, "de-DE,de;q=0.9")).toBe("de");
    expect(effectiveLocale(null, "fr-FR")).toBe("fr");
    expect(effectiveLocale(null, null)).toBe("en");
    expect(effectiveLocale("en", "de-DE")).toBe("en");
    expect(effectiveLocale("de", "en-US")).toBe("de");
  });
  it.each(locales)("provides a complete UI catalogue for %s", async (locale) => {
    expect(negotiateLocale(locale)).toBe(locale);
    const messages = await messagesFor(locale);
    validateCatalog(english, messages);
    for (const key of Object.keys(english) as (keyof typeof english)[]) {
      const parameters = (message: string) =>
        [...message.matchAll(/(?<!one |other |few |many |=0 )\{([a-zA-Z0-9_]+)(?:\}|,)/g)]
          .map((match) => match[1])
          .sort();
      expect(parameters(messages[key]), key).toEqual(parameters(english[key]));
    }
  });
  it("maps regional variants to the supported language", () => {
    expect(resolveLocale("pt_PT")).toBe("pt-PT");
    expect(negotiateLocale("pt-BR,fr;q=0.8")).toBe("pt-PT");
    expect(negotiateLocale("it-IT,es-MX;q=0.8")).toBe("es");
  });
  it("rejects missing, extra, empty and malformed messages", () => {
    expect(() => {
      validateCatalog({ example: "Hello" }, {});
    }).toThrow("catalog_keys_mismatch");
    expect(() => {
      validateCatalog({}, { extra: "Hello" });
    }).toThrow("catalog_keys_mismatch");
    expect(() => {
      validateCatalog({ example: "Hello" }, { example: " " });
    }).toThrow("empty_catalog_message");
    expect(() => {
      validateCatalog({ example: "Hello" }, { example: "{count, plural, one {Hello}" });
    }).toThrow();
    expect(() => {
      validateCatalog({ example: "From {sender}" }, { example: "Von {sender} an {recipients}" });
    }).not.toThrow();
  });
});
describe("secret envelopes", () => {
  const key = "ab".repeat(32);
  it("round trips Unicode and empty secrets with unique nonces", () => {
    const first = seal("Grüße 🔐", key);
    expect(unseal(first, key)).toBe("Grüße 🔐");
    expect(seal("Grüße 🔐", key)).not.toBe(first);
    expect(unseal(seal("", key), key)).toBe("");
  });
  it("rejects invalid keys, malformed envelopes, tampering and wrong keys", () => {
    expect(() => seal("secret", "bad")).toThrow("invalid_encryption_key");
    expect(() => unseal("v1", "bad")).toThrow("invalid_encryption_key");
    for (const value of [
      "",
      "v2:a:b:c",
      "v1::",
      `v1:${"a".repeat(24)}:${"a".repeat(32)}:a`,
      `v1:${"a".repeat(24)}:${"a".repeat(32)}:00:extra`,
    ])
      expect(() => unseal(value, key)).toThrow("invalid_encrypted_value");
    const value = seal("private", key);
    expect(() => unseal(value, "cd".repeat(32))).toThrow();
    const parts = value.split(":");
    parts[3] = "00";
    expect(() => unseal(parts.join(":"), key)).toThrow();
  });
});
describe("communication rendering", () => {
  it("renders Markdown without active content or tracker images", () => {
    const html = markdownHtml(
      '**Hello** [link](https://example.test)\n\n<script>alert(1)</script><img src="https://tracker.test/x"><a href="javascript:alert(1)">bad</a>',
    );
    expect(html).toContain("<strong>Hello</strong>");
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).not.toContain("<script");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("javascript:");
  });
  it("builds project-specific HTML and text from the same source", async () => {
    const rendered = await renderEmail({
      project: "Harbor <test>",
      markdown: "**Danke** für die Nachricht.",
      language: "de",
      color: "javascript:evil",
    });
    expect(rendered.html).toContain('lang="de"');
    expect(rendered.html).toContain("Harbor &lt;test&gt;");
    expect(rendered.html).toContain("#5668e8");
    expect(rendered.text).toContain("Danke");
    expect(rendered.text).not.toContain("<strong>");
    expect(
      (await renderEmail({ project: "Orbit", markdown: "Hello", language: "en" })).html,
    ).toContain("Orbit");
    const code = (
      await renderEmail({
        project: "Orbit",
        markdown: "Use `token` here:\n\n```sh\ncurl https://example.test\n```",
        language: "en",
      })
    ).html;
    expect(code).toMatch(
      /<pre class="mail-pre" style="[^"]*white-space:pre-wrap[^"]*"><code class="language-sh">/,
    );
    expect(code).toMatch(
      /<code class="mail-code" style="[^"]*background:#f1f2f7[^"]*">token<\/code>/,
    );
  });
  it("carries stable domain error codes without customer details", () => {
    const error = new DomainError("forbidden", 403);
    expect(error.status).toBe(403);
    expect(error.code).toBe("forbidden");
  });
});
describe("subjects of replies", () => {
  it("compares a subject without the prefixes of replies and forwards, case and extra spaces", () => {
    expect(normalizeSubject("AW: Re:  Printer   broken ")).toBe("printer broken");
    expect(normalizeSubject("WG: FWD: Antw: Printer broken")).toBe("printer broken");
    expect(normalizeSubject("Reorder: parts")).toBe("reorder: parts");
    expect(normalizeSubject("  ")).toBe("");
  });
  it("tells a reference to a mail of Mailjet by its domain", () => {
    expect(isMailjetReference("<anything@mailjet.com>")).toBe(true);
    expect(isMailjetReference("<anything@example.test>")).toBe(false);
    expect(isMailjetReference("<anything@mailjet.com.example.test>")).toBe(false);
  });
});
describe("Mailjet message ids", () => {
  it("reads the numeric id of the message out of the Message-ID that Mailjet sets", () => {
    expect(
      mailjetProviderId(
        "<26380871.BAAACcW5c5UAAAAAAAAABBwxvQQAAYKK3FMAAAAAADeZWQBq8vYM@mailjet.com>",
      ),
    ).toBe("288230418123682709");
    // Mails of 10 November 2026: the part before the dot is hexadecimal, not always digits.
    expect(
      mailjetProviderId(
        "<2a14ef5c.EAAACcLmvV4AAAAAAAAABBwxvQQAAYKK3FUAAAAAADeZWQBq8zyx@mailjet.com>",
      ),
    ).toBe("1152921546531454302");
    expect(
      mailjetProviderId(
        "<c19631f3.EAAACcLmvWIAAAAAAAAABBwxvQQAAYKK3FMAAAAAADeZWQBq8zyx@mailjet.com>",
      ),
    ).toBe("1152921546531454306");
  });
  it("yields nothing for another form", () => {
    for (const value of [
      "<26380871.BAAACcW5c5UAAAAAAAAABBwxvQQAAYKK3FMAAAAAADeZWQBq8vYM@example.test>",
      "<BAAACcW5c5UAAAAAAAAABBwxvQQAAYKK3FMAAAAAADeZWQBq8vYM@mailjet.com>",
      "<26380871.short@mailjet.com>",
      "<zz380871.BAAACcW5c5UAAAAAAAAABBwxvQQAAYKK3FMAAAAAADeZWQBq8vYM@mailjet.com>",
      "<26380871.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA@mailjet.com>",
      "<26380871.gAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA@mailjet.com>",
      "26380871.BAAACcW5c5UAAAAAAAAABBwxvQQ@mailjet.com",
      null,
      42,
    ])
      expect(mailjetProviderId(value)).toBeNull();
  });
});
describe("mail threading headers", () => {
  it("replies to the latest customer message and keeps the thread root", () => {
    expect(threadHeaders([])).toEqual({});
    expect(threadHeaders([{ messageId: null, fromCustomer: true }])).toEqual({});
    expect(
      threadHeaders([
        { messageId: "<c1@example.test>", fromCustomer: true },
        { messageId: "<r1@support.test>", fromCustomer: false },
      ]),
    ).toEqual({
      inReplyTo: "<c1@example.test>",
      references: "<c1@example.test> <r1@support.test>",
    });
    expect(threadHeaders([{ messageId: "<r1@support.test>", fromCustomer: false }])).toEqual({
      inReplyTo: "<r1@support.test>",
      references: "<r1@support.test>",
    });
    const long = Array.from({ length: 30 }, (_, index) => ({
      messageId: `<m${String(index)}@example.test>`,
      fromCustomer: index % 2 === 0,
    }));
    const trimmed = threadHeaders(long, 5).references?.split(" ");
    expect(trimmed).toEqual([
      "<m0@example.test>",
      "<m26@example.test>",
      "<m27@example.test>",
      "<m28@example.test>",
      "<m29@example.test>",
    ]);
  });
  it("ignores identifiers that could inject header content", () => {
    for (const value of ["no-brackets@example.test", "<a b@example.test>", "<a@b>\r\nBcc: x", 42])
      expect(isMessageId(value)).toBe(false);
    expect(
      threadHeaders([
        { messageId: "<x@example.test>\r\nBcc: victim@example.test", fromCustomer: true },
      ]),
    ).toEqual({});
  });
});
describe("parser extraction of new inbound content", () => {
  it("removes a quoted earlier message after an attribution line", () => {
    const english = extractReply(
      "Thanks, that works.\n\nOn Mon, 12 Oct 2026 at 10:00, Orbit <orbit@support.local> wrote:\n> Hi Alex,\n> try this.\n",
    );
    expect(english).toEqual({ markdown: "Thanks, that works.", trimmed: true, uncertain: false });
    const german = extractReply(
      "Danke!\n\nAm 12.10.2026 um 10:00 schrieb Harbor <harbor@support.local>:\n> Hallo\n",
    );
    expect(german).toEqual({ markdown: "Danke!", trimmed: true, uncertain: false });
  });
  it("keeps inline replies between quoted passages", () => {
    const text =
      "On Mon, Orbit wrote:\n> Which version do you use?\nVersion 2.3.\n> Does it fail every time?\nOnly on Mondays.";
    expect(extractReply(text)).toEqual({ markdown: text, trimmed: false, uncertain: false });
    const mixed = "See below.\n\nOn Mon, Orbit wrote:\n> Which version?\n2.3\n> And the OS?\nLinux";
    expect(extractReply(mixed).markdown).toContain("Linux");
    expect(extractReply(mixed).markdown).toContain("> Which version?");
  });
  it("removes signatures and Outlook headers but keeps code", () => {
    expect(extractReply("Here is the log:\n\n```\nERR 42\n```\n-- \nAlex\nACME Ltd")).toEqual({
      markdown: "Here is the log:\n\n```\nERR 42\n```",
      trimmed: true,
      uncertain: false,
    });
    expect(
      extractReply(
        "Please check.\n\n-----Original Message-----\nFrom: Orbit\nSent: Monday\nOld text",
      ).markdown,
    ).toBe("Please check.");
    expect(
      extractReply(
        "Neue Frage.\n\nVon: Harbor <h@support.local>\nGesendet: Montag\nAn: Alex\nAlte Antwort",
      ),
    ).toEqual({ markdown: "Neue Frage.", trimmed: true, uncertain: true });
    expect(extractReply("Reply\n\n> quoted only at the end\n> more").markdown).toBe("Reply");
  });
  it("never returns empty content", () => {
    expect(extractReply("> only a forwarded quote\n> nothing else")).toEqual({
      markdown: "> only a forwarded quote\n> nothing else",
      trimmed: false,
      uncertain: false,
    });
    expect(extractReply("Plain message without history")).toEqual({
      markdown: "Plain message without history",
      trimmed: false,
      uncertain: false,
    });
  });
});
describe("role presets", () => {
  it("maps actions to presets and limits presets to held actions", () => {
    expect(roleOf(operatorRoles, ["ticket.read", "project.read"])).toBe("read");
    expect(roleOf(operatorRoles, [])).toBe("none");
    expect(roleOf(operatorRoles, ["ticket.read"])).toBe("custom");
    expect(roleOf(tokenRoles, ["project.read", "ticket.read", "ticket.note"])).toBe("notes");
    expect(roleOf(tokenRoles, ["project.read", "ticket.read", "ticket.read_files"])).toBe(
      "readFiles",
    );
    // Reading files is in exactly one preset of a token and in none of the roles of a
    // person except the one that holds every action.
    expect(
      Object.entries(tokenRoles)
        .filter(([, actions]) => (actions as readonly string[]).includes("ticket.read_files"))
        .map(([name]) => name),
    ).toEqual(["readFiles"]);
    expect(
      Object.entries(operatorRoles)
        .filter(([, actions]) => (actions as readonly string[]).includes("ticket.read_files"))
        .map(([name]) => name),
    ).toEqual(["manage"]);
    expect(within(operatorRoles.respond, ["project.read", "ticket.read", "ticket.note"])).toEqual([
      "project.read",
      "ticket.read",
      "ticket.note",
    ]);
  });
});
