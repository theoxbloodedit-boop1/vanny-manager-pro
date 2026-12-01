import { handleApi } from "@/server/http";
import { deletePromotion } from "@/server/promotions";
export async function DELETE(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  return handleApi(async (r) => deletePromotion(r.headers, id))(req);
}
