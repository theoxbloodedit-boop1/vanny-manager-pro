import { handleApi } from "@/server/http";
import { billingPage } from "@/server/subscription-checkout";

/** GET /api/billing — subscription, prices and recent online payments (owner/admin). */
export const dynamic = "force-dynamic";
export const GET = handleApi((req) => billingPage(req.headers));
