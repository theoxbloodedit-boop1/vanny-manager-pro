import { handleApi, readJson } from "@/server/http";
import { updateActivity } from "@/server/catalog-engine";

interface RouteCtx {
  params: Promise<{ id: string }>;
}

/** POST /api/catalog/activities/[id] — rename / (de)activate / reorder (categories.manage). */
export async function POST(req: Request, ctx: RouteCtx) {
  const { id } = await ctx.params;
  return handleApi(async (r) => updateActivity(r.headers, id, await readJson(r)))(req);
}
