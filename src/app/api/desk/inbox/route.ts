import { operatorWorkspaceEnabled } from "../../../../server/env";
import { ticketAttention } from "../../../../server/desk-attention";
import { inboxQuery } from "../../../../domain/inbox";
import { failure } from "../../../../server/api/router";
import { identify } from "../../../../server/principal";
import { readInbox } from "../../../../server/ticket-queries";

export async function GET(request: Request) {
  try {
    const principal = await identify(request.headers);
    const params = new URL(request.url).searchParams;
    const cursor = params.get("cursor");
    const result = await readInbox(
      principal,
      inboxQuery.parse({
        assignment: params.get("assignment") ?? undefined,
        view: params.get("view"),
        sort: params.get("sort") ?? undefined,
        projects: params.getAll("project"),
        tag: params.get("tag") ?? undefined,
        priority: params.get("priority") ?? undefined,
        category: params.get("category") ?? undefined,
        text: params.get("q") ?? undefined,
        cursor: cursor ? (JSON.parse(cursor) as unknown) : undefined,
      }),
    );
    if (!operatorWorkspaceEnabled())
      return Response.json(result, { headers: { "Cache-Control": "private, no-store" } });
    const attention = await ticketAttention(
      principal,
      result.rows.map((row) => row.id),
      new Date(),
    );
    const rows = result.rows.map((row) => ({ ...row, attention: attention.get(row.id) ?? null }));
    return Response.json(
      { ...result, rows },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  } catch (error) {
    return failure(error);
  }
}
