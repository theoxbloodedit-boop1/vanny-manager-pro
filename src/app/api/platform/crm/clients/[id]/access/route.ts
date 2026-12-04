import { handleApi, readJson } from "@/server/http";
import { setClientAccess } from "@/server/platform-crm";

interface RouteCtx {
  params: Promise<{ id: string }>;
}

/** POST /api/platform/crm/clients/[id]/access — sanction (read-only / suspended) or restore. Platform-admin only. */
export async function POST(req: Request, ctx: RouteCtx) {
  const { id } = await ctx.params;
  return handleApi(async (r) => setClientAccess(r.headers, id, await readJson(r)))(req);
}
