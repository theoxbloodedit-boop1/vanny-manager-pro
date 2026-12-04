import { handleApi, readJson } from "@/server/http";
import { recordPayment } from "@/server/platform-crm";

interface RouteCtx {
  params: Promise<{ id: string }>;
}

/** POST /api/platform/crm/clients/[id]/payments — record a payment received (renews the subscription). Platform-admin only. */
export async function POST(req: Request, ctx: RouteCtx) {
  const { id } = await ctx.params;
  return handleApi(async (r) => recordPayment(r.headers, id, await readJson(r)))(req);
}
