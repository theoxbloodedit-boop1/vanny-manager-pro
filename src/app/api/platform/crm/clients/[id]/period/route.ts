import { handleApi, readJson } from "@/server/http";
import { adjustPeriod } from "@/server/platform-crm";

interface RouteCtx {
  params: Promise<{ id: string }>;
}

/** POST /api/platform/crm/clients/[id]/period — move the due date (± days or a date). Platform-admin only. */
export async function POST(req: Request, ctx: RouteCtx) {
  const { id } = await ctx.params;
  return handleApi(async (r) => adjustPeriod(r.headers, id, await readJson(r)))(req);
}
