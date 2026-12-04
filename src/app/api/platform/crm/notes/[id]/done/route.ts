import { handleApi } from "@/server/http";
import { completeTask } from "@/server/platform-crm";

interface RouteCtx {
  params: Promise<{ id: string }>;
}

/** POST /api/platform/crm/notes/[id]/done — mark a follow-up task as done. */
export async function POST(req: Request, ctx: RouteCtx) {
  const { id } = await ctx.params;
  return handleApi(async (r) => completeTask(r.headers, id))(req);
}
