import { z } from "zod";
import { browserRequest, createDevicePairing } from "../../../../server/device-pairing";
import { DomainError } from "../../../../server/errors";
import { identify, requireMutationOrigin } from "../../../../server/principal";

const approval = z.object({ request: browserRequest, account: z.string().min(1) }).strict();

export async function POST(request: Request) {
  try {
    if (request.headers.has("authorization")) throw new DomainError("forbidden", 403);
    requireMutationOrigin(request);
    const principal = await identify(request.headers);
    const input = approval.parse(await request.json());
    if (principal.id !== input.account) throw new DomainError("forbidden", 403);
    const { code } = await createDevicePairing(principal, input.request);
    return Response.json({ code }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    const status =
      error instanceof DomainError
        ? error.status
        : error instanceof z.ZodError || error instanceof SyntaxError
          ? 400
          : 503;
    return new Response(null, { status });
  }
}
