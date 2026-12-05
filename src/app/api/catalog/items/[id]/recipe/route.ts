import { handleApi, readJson } from "@/server/http";
import { setRecipe } from "@/server/catalog-engine";

interface RouteCtx {
  params: Promise<{ id: string }>;
}

/** POST /api/catalog/items/[id]/recipe — replace the recipe components + consumption switch. */
export async function POST(req: Request, ctx: RouteCtx) {
  const { id } = await ctx.params;
  return handleApi(async (r) => setRecipe(r.headers, id, await readJson(r)))(req);
}
