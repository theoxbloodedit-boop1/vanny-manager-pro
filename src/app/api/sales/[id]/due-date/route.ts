import { handleApi, readJson } from "@/server/http";
import { setReceivableDueDate } from "@/server/receivables";

type Context = { params: Promise<{ id: string }> };

/** PUT { dueOn: "YYYY-MM-DD" | null } — change the due date of a credit sale. */
export const PUT = async (req: Request, { params }: Context) => {
  const { id } = await params;
  return handleApi(async (r) => setReceivableDueDate(r.headers, id, await readJson(r)))(req);
};
