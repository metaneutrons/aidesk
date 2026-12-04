import { afterEach, describe, expect, it, vi } from "vitest";
import { simpleParser } from "mailparser";
import { deliver, type Delivery } from "../src/worker/transport";
import { startFakeSmtp, type FakeSmtp } from "./support/smtp";

describe("SMTP inline logo transport", () => {
  let smtp: FakeSmtp | undefined;

  afterEach(async () => {
    await smtp?.close();
    smtp = undefined;
    vi.unstubAllEnvs();
  });

  it("writes the PNG as a CID inline part in the SMTP MIME message", async () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("DEV_BOOTSTRAP", "true");
    smtp = await startFakeSmtp();
    const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]);

    await deliver({
      jobId: "job-1",
      project: { name: "Orbit" } as Delivery["project"],
      connection: {
        kind: "smtp",
        config: {
          host: "127.0.0.1",
          port: smtp.port,
          secure: false,
          from: "support@example.test",
          replyTo: "support@example.test",
          developmentOnly: true,
        },
        secretCiphertext: null,
      } as unknown as Delivery["connection"],
      localId: "message-1",
      to: "customer@example.test",
      subject: "Re: Export",
      thread: {},
      content: {
        html: '<img src="cid:brand-logo">',
        text: "Answer",
        inlineLogo: { contentId: "brand-logo", png },
      },
      ticketId: "ticket-1",
      automatic: false,
      beginHandoff: () => Promise.resolve(true),
      report: () => undefined,
    });

    expect(smtp.messages).toHaveLength(1);
    const raw = smtp.messages[0] ?? "";
    expect(raw).toContain("Content-ID: <brand-logo>");
    const parsed = await simpleParser(Buffer.from(raw));
    expect(parsed.html).toContain(`src="data:image/png;base64,${png.toString("base64")}"`);
    expect(parsed.attachments).toHaveLength(1);
    expect(parsed.attachments[0]).toMatchObject({
      filename: "logo.png",
      contentType: "image/png",
      contentDisposition: "inline",
    });
    expect(parsed.attachments[0]?.content).toEqual(png);
  });
});
