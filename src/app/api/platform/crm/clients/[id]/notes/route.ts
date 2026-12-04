import { handleApi, readJson } from "@/server/http";
import { addClientNote } from "@/server/platform-crm";

interface RouteCtx {
  params: Promise<{ id: string }>;
}

/** POST /api/platform/crm/clients/[id]/notes — add a note / call / WhatsApp / visit / task. Platform-admin only. */
export async function POST(req: Request, ctx: RouteCtx) {
  const { id } = await ctx.params;
  return handleApi(async (r) => addClientNote(r.headers, id, await readJson(r)))(req);
}
