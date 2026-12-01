import { handleApi, readJson } from "@/server/http";
import { createProductVariant } from "@/server/catalog";

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  return handleApi(async (r) => createProductVariant(r.headers, id, await readJson(r)))(req);
}
