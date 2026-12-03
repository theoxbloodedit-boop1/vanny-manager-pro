import { handleApi } from "@/server/http";
import { listOpenReceivables } from "@/server/receivables";
import { ApiError } from "@/server/errors";

export const GET = handleApi(async (req) => {
  const branchId = new URL(req.url).searchParams.get("branchId");
  if (!branchId) throw new ApiError(400, "BRANCH_REQUIRED", "Choisissez une succursale.");
  return listOpenReceivables(req.headers, branchId);
});
