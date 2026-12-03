import { z } from "zod";
// What the system holds about one requester (see `server/requester-export.ts`), for a request for information. The
// body names the address; the answer is the file itself, which is not kept anywhere.
export const requesterExportInput = z
  .object({
    email: z.string().trim().toLowerCase().pipe(z.email().max(320)),
    // Every current draft must be dispositioned using the exact version and content digest shown
    // by the separate review step. A new or changed draft invalidates the request.
    reviewedDrafts: z
      .array(
        z.object({
          id: z.uuid(),
          version: z.number().int().min(1),
          contentDigest: z.string().regex(/^[a-f0-9]{64}$/),
          include: z.boolean(),
        }),
      )
      .default([]),
  })
  .strict();
export const requesterDraftReviewInput = z
  .object({ email: z.string().trim().toLowerCase().pipe(z.email().max(320)) })
  .strict();
export const requesterDraftReviewOut = z.object({
  drafts: z.array(
    z.object({
      id: z.uuid(),
      ticketId: z.uuid().nullable(),
      kind: z.enum(["reply", "note", "firstEmail"]),
      contentMarkdown: z.string(),
      version: z.number().int().min(1),
      contentDigest: z.string().regex(/^[a-f0-9]{64}$/),
      subject: z.string().nullable(),
      createdAt: z.iso.datetime({ offset: true }),
      lastHumanEditAt: z.iso.datetime({ offset: true }),
      discardedAt: z.iso.datetime({ offset: true }).nullable(),
    }),
  ),
});
export const requesterExportFormat = "aidesk-requester-export-2";
