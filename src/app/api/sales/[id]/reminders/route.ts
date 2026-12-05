import { handleApi, readJson } from "@/server/http";
import { listReceivableReminders, recordReceivableReminder } from "@/server/receivables";

type Context = { params: Promise<{ id: string }> };

/** GET — follow-up history of a credit sale. */
export const GET = async (req: Request, { params }: Context) => {
  const { id } = await params;
  return handleApi((r) => listReceivableReminders(r.headers, id))(req);
};

/** POST — log a follow-up (WhatsApp, call, visit…) and an optional promise date. */
export const POST = async (req: Request, { params }: Context) => {
  const { id } = await params;
  return handleApi(async (r) => recordReceivableReminder(r.headers, id, await readJson(r)))(req);
};
