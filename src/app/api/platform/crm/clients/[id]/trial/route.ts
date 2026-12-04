import { handleApi, readJson } from "@/server/http";
import { extendTrial } from "@/server/platform-crm";

interface RouteCtx {
  params: Promise<{ id: string }>;
}

/** POST /api/platform/crm/clients/[id]/trial — extend the free trial. Platform-admin only. */
export async function POST(req: Request, ctx: RouteCtx) {
  const { id } = await ctx.params;
  return handleApi(async (r) => extendTrial(r.headers, id, await readJson(r)))(req);
}
