import { handleApi, readJson } from "@/server/http";
import { setBranchSettings } from "@/server/catalog-engine";

interface RouteCtx {
  params: Promise<{ id: string }>;
}

/** POST /api/catalog/items/[id]/branch-settings — per-branch price / threshold. */
export async function POST(req: Request, ctx: RouteCtx) {
  const { id } = await ctx.params;
  return handleApi(async (r) => setBranchSettings(r.headers, id, await readJson(r)))(req);
}
