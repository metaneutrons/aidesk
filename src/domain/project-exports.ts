import { z } from "zod";

export const deletionEligibility = z.object({
  eligible: z.boolean(),
  reason: z
    .enum([
      "not_archived",
      "fresh_export_required",
      "incomplete_export",
      "archive_changed",
      "export_file_missing",
      "storage_unavailable",
    ])
    .nullable(),
  exportId: z.uuid().nullable(),
});
export type DeletionEligibility = z.infer<typeof deletionEligibility>;

export function isCompleteArchiveExport(
  exported: { complete: boolean; archiveGeneration: number | null },
  archiveGeneration: number,
): boolean {
  return exported.complete && exported.archiveGeneration === archiveGeneration;
}
