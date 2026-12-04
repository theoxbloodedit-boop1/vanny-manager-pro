import { handleApi, readJson } from "@/server/http";
import { reversePayment } from "@/server/platform-crm";

interface RouteCtx {
  params: Promise<{ id: string }>;
}

/** POST /api/platform/crm/payments/[id]/reverse — cancel a payment (append-only reversal). Platform-admin only. */
export async function POST(req: Request, ctx: RouteCtx) {
  const { id } = await ctx.params;
  return handleApi(async (r) => reversePayment(r.headers, id, await readJson(r)))(req);
}
