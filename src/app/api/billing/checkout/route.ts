import { handleApi } from "@/server/http";
import { startCheckout } from "@/server/subscription-checkout";

/**
 * POST /api/billing/checkout { plan, months, currency } → { checkoutId, checkoutUrl }.
 * The amount is computed server-side; the browser then goes to checkoutUrl.
 */
export const dynamic = "force-dynamic";
export const maxDuration = 30;
export const POST = handleApi(async (req) => startCheckout(req.headers, await req.json().catch(() => ({}))));
