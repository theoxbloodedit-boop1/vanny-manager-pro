import { handleApi, readJson } from "@/server/http";
import { closeCashSession } from "@/server/cash";
export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  return handleApi(async (r) => closeCashSession(r.headers, id, await readJson(r)))(req);
}
