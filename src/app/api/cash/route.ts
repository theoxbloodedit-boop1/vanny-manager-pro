import { handleApi } from "@/server/http";
import { listCashState } from "@/server/cash";
export const GET = handleApi(async (req) => listCashState(req.headers, new URL(req.url).searchParams.get("branchId")));
