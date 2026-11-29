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
        view: params.get("view"),
        projects: params.getAll("project"),
        tag: params.get("tag") ?? undefined,
        priority: params.get("priority") ?? undefined,
        category: params.get("category") ?? undefined,
        text: params.get("q") ?? undefined,
        cursor: cursor ? (JSON.parse(cursor) as unknown) : undefined,
      }),
    );
    return Response.json(result, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    return failure(error);
  }
}
