import { afterEach, describe, expect, it, vi } from "vitest";
import { sendViaCloudflare } from "../src/server/cloudflare";

const accountId = "0123456789abcdef0123456789abcdef";
const config = {
  accountId,
  from: "support@example.test",
  replyTo: "support@example.test",
};
const mail = {
  fromName: "Orbit",
  to: "customer@example.test",
  subject: "Re: Export",
  html: '<img src="cid:brand-logo">',
  text: "Answer",
  ticketId: "ticket-1",
  inlineLogo: { contentId: "brand-logo", png: Buffer.from("png bytes") },
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Cloudflare inline logo", () => {
  it("sends the PNG with REST API attachment fields and the matching content ID", async () => {
    const fetch = vi.fn(() =>
      Promise.resolve(
        Response.json({
          success: true,
          errors: [],
          messages: [],
          result: { delivered: [mail.to], queued: [], permanent_bounces: [] },
        }),
      ),
    );
    vi.stubGlobal("fetch", fetch);

    expect(await sendViaCloudflare(config, { apiToken: "token-value" }, mail)).toEqual({
      messageId: null,
    });
    const [, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toMatchObject({
      html: '<img src="cid:brand-logo">',
      attachments: [
        {
          content: mail.inlineLogo.png.toString("base64"),
          disposition: "inline",
          filename: "logo.png",
          type: "image/png",
          content_id: "brand-logo",
        },
      ],
    });
  });
});
