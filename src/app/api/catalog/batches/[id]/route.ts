import { handleApi, readJson } from "@/server/http";
import { updateBatch } from "@/server/catalog-engine";

interface RouteCtx {
  params: Promise<{ id: string }>;
}

/** POST /api/catalog/batches/[id] — block / unblock a lot (mandatory reason). */
export async function POST(req: Request, ctx: RouteCtx) {
  const { id } = await ctx.params;
  return handleApi(async (r) => updateBatch(r.headers, id, await readJson(r)))(req);
}
