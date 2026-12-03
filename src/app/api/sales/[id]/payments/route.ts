import { handleApi, readJson } from "@/server/http";
import { listReceivablePayments, settleReceivable } from "@/server/receivables";

type Context = { params: Promise<{ id: string }> };

export const GET = async (req: Request, { params }: Context) => {
  const { id } = await params;
  return handleApi((r) => listReceivablePayments(r.headers, id))(req);
};

export const POST = async (req: Request, { params }: Context) => {
  const { id } = await params;
  return handleApi(async (r) => settleReceivable(r.headers, id, await readJson(r)))(req);
};
