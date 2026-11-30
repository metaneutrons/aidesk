import { z } from "zod";

export const draftVersion = z.number().int().min(0).max(2_147_483_647);
const index = z.number().int().min(0).max(100_000);
export const rewriteSelection = z
  .object({ start: index, end: index })
  .strict()
  .refine(({ start, end }) => start < end, { message: "Select at least one character" });
export const rewriteOptions = z.strictObject({
  selection: rewriteSelection.optional().describe("Half-open UTF-16 range in the original draft"),
});

export const assistMetadata = {
  ticketRevision: z.number().int().positive().nullable().optional(),
  promptVersion: z.number().int().positive().optional(),
  draftVersion: draftVersion.optional(),
  selection: rewriteSelection.optional(),
};

function splitsSurrogate(text: string, offset: number) {
  const preceding = text.charCodeAt(offset - 1);
  const following = text.charCodeAt(offset);
  return preceding >= 0xd800 && preceding <= 0xdbff && following >= 0xdc00 && following <= 0xdfff;
}

export function rewriteSource(
  draft: string | undefined,
  rewrite: z.infer<typeof rewriteOptions> | undefined,
  limit: number,
) {
  if (!rewrite) return draft;
  const { selection } = rewrite;
  if (
    !draft ||
    (selection &&
      (selection.end > draft.length ||
        splitsSurrogate(draft, selection.start) ||
        splitsSurrogate(draft, selection.end)))
  )
    return undefined;
  const source = selection ? draft.slice(selection.start, selection.end) : draft;
  return source.trim() && source.length <= limit ? source : undefined;
}
