import { handleApi } from "@/server/http";
import { checkoutState } from "@/server/subscription-checkout";

/** GET /api/billing/checkout/:id — state of one attempt (re-verified with SasPay while open). */
export const dynamic = "force-dynamic";
export const maxDuration = 30;

export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  return handleApi(() => checkoutState(req.headers, id))(req);
}
