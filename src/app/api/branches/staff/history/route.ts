import { handleApi } from "@/server/http";
import { assignmentHistory } from "@/server/branch-staff";

/** GET /api/branches/staff/history?userId=&branchId= — immutable assignment history. */
export const GET = handleApi(async (req) => assignmentHistory(req.headers, new URL(req.url).searchParams));
