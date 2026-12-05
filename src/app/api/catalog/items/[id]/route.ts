import { handleApi } from "@/server/http";
import { getItem } from "@/server/catalog-engine";

interface RouteCtx {
  params: Promise<{ id: string }>;
}

/** GET /api/catalog/items/[id] — full item card (variants, lots, stock per branch, recipe, history). */
export async function GET(req: Request, ctx: RouteCtx) {
  const { id } = await ctx.params;
  return handleApi(async (r) => getItem(r.headers, id))(req);
}
