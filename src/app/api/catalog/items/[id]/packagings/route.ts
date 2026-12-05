import { handleApi, readJson } from "@/server/http";
import { addPackaging } from "@/server/catalog-engine";

interface RouteCtx {
  params: Promise<{ id: string }>;
}

/** POST /api/catalog/items/[id]/packagings — add a packaging (1 casier = 20). */
export async function POST(req: Request, ctx: RouteCtx) {
  const { id } = await ctx.params;
  return handleApi(async (r) => addPackaging(r.headers, id, await readJson(r)))(req);
}
