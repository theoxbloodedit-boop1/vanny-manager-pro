import { handleApi } from "@/server/http";
import { crmClientDetail } from "@/server/platform-crm";

interface RouteCtx {
  params: Promise<{ id: string }>;
}

/** GET /api/platform/crm/clients/[id] — client file (audited `org_detail`). */
export async function GET(req: Request, ctx: RouteCtx) {
  const { id } = await ctx.params;
  return handleApi(async (r) => crmClientDetail(r.headers, id))(req);
}
