import { z } from "zod";
import { Reply } from "./reply";

export const projects = z.array(z.uuid()).optional().describe("Limit to these projects");

export const projectQuery = z.object({ project: projects });

export const list = (schema: z.ZodType) => z.array(schema);

export const validateQuery = z.object({
  validate: z.boolean().optional().describe("Report the diff and the outcome without writing"),
});

export function changeReply(
  result: { outcome: "unchanged" | "applied" | "proposed"; validated: boolean },
  applied: number,
) {
  if (result.validated || result.outcome === "unchanged") return new Reply(result, 200);
  return result.outcome === "proposed" ? new Reply(result, 202) : new Reply(result, applied);
}

export function csv(file: { filename: string; content: Buffer; cut: boolean }): Response {
  return new Response(new Uint8Array(file.content), {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Length": String(file.content.length),
      "Content-Disposition": `attachment; filename="${file.filename}"`,
      "X-Audit-Cut": String(file.cut),
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, no-store",
    },
  });
}

export function download(file: { filename: string; content: Buffer }): Response {
  const ascii = file.filename.replace(/[^\x20-\x7e]|["\\]/g, "_");
  return new Response(new Uint8Array(file.content), {
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Length": String(file.content.length),
      "Content-Disposition": `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(file.filename).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`,
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "sandbox",
      "Cache-Control": "private, no-store",
    },
  });
}
