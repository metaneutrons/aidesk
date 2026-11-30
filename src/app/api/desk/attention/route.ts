import { z } from "zod";
import { failure } from "../../../../server/api/router";
import { ticketAttention } from "../../../../server/desk-attention";
import { operatorWorkspaceEnabled } from "../../../../server/env";
import { identify } from "../../../../server/principal";

export async function GET(request: Request) {
  try {
    const principal = await identify(request.headers);
    const id = z.uuid().parse(new URL(request.url).searchParams.get("ticket"));
    const attention = operatorWorkspaceEnabled()
      ? ((await ticketAttention(principal, [id])).get(id) ?? null)
      : null;
    return Response.json(attention, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    return failure(error);
  }
}
