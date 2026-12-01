import { handleApi } from "@/server/http";
import { removeProductVariant } from "@/server/catalog";

export async function DELETE(req: Request, ctx: { params: Promise<{ variantId: string }> }) {
  const { variantId } = await ctx.params;
  return handleApi(async (r) => removeProductVariant(r.headers, variantId))(req);
}
