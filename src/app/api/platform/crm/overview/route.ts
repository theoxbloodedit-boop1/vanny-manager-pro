import { handleApi } from "@/server/http";
import { crmOverview } from "@/server/platform-crm";

/**
 * GET /api/platform/crm/overview?days=7|30|90 — SaaS CRM dashboard: KPIs vs
 * previous period, revenue, distributions, watchlist, client roster,
 * payments and open tasks. Platform-admin only; cross-tenant read → audited.
 */
export const GET = handleApi(async (req) =>
  crmOverview(req.headers, new URL(req.url).searchParams.get("days")),
);
